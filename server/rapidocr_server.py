#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""QuestionBan RapidOCR service: bounded HTTP and serialized inference.

Compatible with the original POST JSON {"base64": "..."} contract.
Listens only on loopback; keep the existing 1Panel reverse proxy.
"""
import base64
import binascii
import json
import logging
import os
import re
import threading
import time
from dataclasses import dataclass
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

LOG = logging.getLogger("questionban.ocr")


def env_int(name, default, minimum, maximum):
    value = int(os.environ.get(name, str(default)))
    if not minimum <= value <= maximum:
        raise ValueError(f"{name} must be between {minimum} and {maximum}")
    return value


def env_float(name, default, minimum, maximum):
    value = float(os.environ.get(name, str(default)))
    if not minimum <= value <= maximum:
        raise ValueError(f"{name} must be between {minimum} and {maximum}")
    return value


HOST = "127.0.0.1"
PORT = env_int("PORT", 1224, 1, 65535)
CPU_THREADS = env_int("OCR_CPU_THREADS", min(4, max(1, os.cpu_count() or 1)), 1, 128)
MAX_PIXELS = env_int("OCR_MAX_PIXELS", 16_000_000, 1, 40_000_000)
MAX_SIDE = env_int("OCR_MAX_SIDE", 4096, 1, 8192)
# OpenCV must see these limits before it loads imgcodecs. Its own dimension
# checks prevent oversized output allocations; check decoded shape too.
os.environ["OPENCV_IO_MAX_IMAGE_PIXELS"] = str(MAX_PIXELS)
os.environ["OPENCV_IO_MAX_IMAGE_WIDTH"] = str(MAX_SIDE)
os.environ["OPENCV_IO_MAX_IMAGE_HEIGHT"] = str(MAX_SIDE)
os.environ["OMP_NUM_THREADS"] = str(CPU_THREADS)
os.environ["OPENBLAS_NUM_THREADS"] = str(CPU_THREADS)

import cv2
import numpy as np

cv2.setNumThreads(1)


@dataclass(frozen=True)
class Limits:
    body_bytes: int = 5 * 1024 * 1024
    image_bytes: int = 3 * 1024 * 1024
    connections: int = 12
    queue: int = 8
    queue_timeout: float = 2.0
    read_timeout: float = 5.0

    @classmethod
    def from_env(cls):
        return cls(
            body_bytes=env_int("OCR_MAX_BODY_BYTES", 5 * 1024 * 1024, 1024, 20 * 1024 * 1024),
            image_bytes=env_int("OCR_MAX_IMAGE_BYTES", 3 * 1024 * 1024, 1024, 15 * 1024 * 1024),
            connections=env_int("OCR_MAX_CONNECTIONS", 12, 2, 64),
            queue=env_int("OCR_MAX_QUEUE", 8, 0, 32),
            queue_timeout=env_float("OCR_QUEUE_TIMEOUT", 2, 0.05, 10),
            read_timeout=env_float("OCR_READ_TIMEOUT", 5, 0.1, 30),
        )


class RequestError(Exception):
    def __init__(self, status, message):
        super().__init__(message)
        self.status = status
        self.message = message


def extract_image(body, max_bytes):
    """Reject malformed JSON/base64 before allocating decoded image buffers."""
    try:
        request = json.loads(body)
    except (ValueError, UnicodeError, RecursionError):
        raise RequestError(400, "Invalid JSON") from None
    if not isinstance(request, dict) or not isinstance(request.get("base64"), str):
        raise RequestError(400, "Expected a base64 image string")
    encoded = request["base64"]
    if encoded.startswith("data:"):
        prefix, separator, encoded = encoded.partition(",")
        if not separator or not prefix.lower().endswith(";base64"):
            raise RequestError(400, "Invalid image data URL")
    if not encoded:
        raise RequestError(400, "Empty image")
    if len(encoded) > 4 * ((max_bytes + 2) // 3):
        raise RequestError(413, "Encoded image exceeds size limit")
    try:
        raw = base64.b64decode(encoded, validate=True)
    except (ValueError, binascii.Error):
        raise RequestError(400, "Invalid base64 image") from None
    if not raw:
        raise RequestError(400, "Empty image")
    if len(raw) > max_bytes:
        raise RequestError(413, "Image exceeds size limit")
    # The browser already uploads JPEG. Also accept PNG and WebP screenshots.
    if not (raw.startswith(b"\xff\xd8\xff") or
            raw.startswith(b"\x89PNG\r\n\x1a\n") or
            (raw.startswith(b"RIFF") and raw[8:12] == b"WEBP")):
        raise RequestError(400, "Supported image formats: JPEG, PNG, WebP")
    return raw


def decode_image(raw):
    try:
        image = cv2.imdecode(np.frombuffer(raw, dtype=np.uint8), cv2.IMREAD_COLOR)
    except cv2.error as exc:
        if any(marker in str(exc) for marker in (
                "CV_IO_MAX_IMAGE_PIXELS", "CV_IO_MAX_IMAGE_WIDTH", "CV_IO_MAX_IMAGE_HEIGHT")):
            raise RequestError(413, "Image dimensions exceed limit") from None
        raise RequestError(400, "Unable to decode image") from None
    if image is None or image.size == 0:
        raise RequestError(400, "Unable to decode image")
    height, width = image.shape[:2]
    if max(height, width) > MAX_SIDE or height * width > MAX_PIXELS:
        raise RequestError(413, "Image dimensions exceed limit")
    return image


def reading_order(result):
    """Group recognition boxes by vertical center, then sort left to right."""
    boxes = []
    for polygon, text, *_ in result:
        xs, ys = zip(*polygon)
        boxes.append((sum(ys) / len(ys), min(xs), max(ys) - min(ys), str(text)))
    if not boxes:
        return []
    tolerance = 0.6 * (sum(b[2] for b in boxes) / len(boxes) or 1.0)
    rows = []
    for box in sorted(boxes, key=lambda b: b[0]):
        if rows and abs(box[0] - sum(b[0] for b in rows[-1]) / len(rows[-1])) <= tolerance:
            rows[-1].append(box)
        else:
            rows.append([box])
    return [" ".join(b[3] for b in sorted(row, key=lambda b: b[1])) for row in rows]


class OCRGate:
    """One engine call at a time; only a bounded number can wait for it."""
    def __init__(self, engine, limits):
        self.engine = engine
        self.limits = limits
        self.admission = threading.BoundedSemaphore(1 + limits.queue)
        self.inference = threading.Lock()

    def recognize(self, raw):
        if not self.admission.acquire(blocking=False):
            raise RequestError(503, "OCR busy; retry later")
        queued = time.monotonic()
        try:
            if not self.inference.acquire(timeout=self.limits.queue_timeout):
                raise RequestError(503, "OCR queue wait exceeded; retry later")
            started = time.monotonic()
            try:
                result, _ = self.engine(decode_image(raw), use_cls=False)
                return "\n".join(reading_order(result)) if result is not None and len(result) else ""
            finally:
                self.inference.release()
                LOG.info("queue_ms=%.0f work_ms=%.0f", (started - queued) * 1000,
                         (time.monotonic() - started) * 1000)
        finally:
            self.admission.release()


class OCRServer(ThreadingHTTPServer):
    """Bound worker creation as well as the inference queue."""
    daemon_threads = True
    request_queue_size = 16

    def __init__(self, address, engine, limits=None):
        self.limits = limits or Limits.from_env()
        self.connections = threading.BoundedSemaphore(self.limits.connections)
        self.ocr = OCRGate(engine, self.limits)
        super().__init__(address, Handler)

    def process_request(self, request, client_address):
        if not self.connections.acquire(blocking=False):
            # No new thread on overload. The reverse proxy may surface a
            # connection error if the peer still has unread request bytes.
            body = b'{"code":901,"data":"OCR busy; retry later"}'
            response = (b"HTTP/1.0 503 Service Unavailable\r\n"
                        b"Content-Type: application/json; charset=utf-8\r\n"
                        b"Retry-After: 2\r\nConnection: close\r\n"
                        b"Cache-Control: no-store\r\nAccess-Control-Allow-Origin: *\r\n"
                        + f"Content-Length: {len(body)}\r\n\r\n".encode("ascii") + body)
            try:
                request.settimeout(0.25)
                request.sendall(response)
            except OSError:
                pass
            finally:
                self.shutdown_request(request)
            return
        try:
            super().process_request(request, client_address)
        except BaseException:
            self.connections.release()
            raise

    def process_request_thread(self, request, client_address):
        try:
            super().process_request_thread(request, client_address)
        finally:
            self.connections.release()


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.0"
    server_version = "QuestionBanOCR"
    sys_version = ""

    def setup(self):
        self.request.settimeout(self.server.limits.read_timeout)
        super().setup()

    def _json(self, status, payload):
        body = json.dumps(payload, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
        self.close_connection = True
        try:
            self.send_response(status)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Cache-Control", "no-store")
            self.send_header("Connection", "close")
            # Preserve the original public API's CORS behavior. Browser use is
            # normally same-origin through the proxy; CORS is not auth.
            self.send_header("Access-Control-Allow-Origin", "*")
            self.send_header("Access-Control-Allow-Headers", "Content-Type")
            self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
            if status == 503:
                self.send_header("Retry-After", "2")
            self.end_headers()
            self.wfile.write(body)
        except OSError:
            LOG.debug("Client disconnected before response")

    def _read_body(self):
        if self.headers.get_all("Transfer-Encoding"):
            raise RequestError(400, "Transfer-Encoding is not supported")
        lengths = self.headers.get_all("Content-Length") or []
        if not lengths:
            raise RequestError(411, "Content-Length required")
        if len(lengths) != 1 or not re.fullmatch(r"[0-9]+", lengths[0]):
            raise RequestError(400, "Invalid Content-Length")
        # Bound conversion too (Python versions differ on integer digit limits).
        if len(lengths[0]) > 12:
            raise RequestError(413, "Request exceeds size limit")
        length = int(lengths[0])
        if length > self.server.limits.body_bytes:
            raise RequestError(413, "Request exceeds size limit")
        if not length:
            raise RequestError(400, "Empty request")
        if self.headers.get("Content-Type") and self.headers.get_content_type() != "application/json":
            raise RequestError(415, "Expected application/json")
        if self.headers.get("Content-Encoding", "identity").lower() != "identity":
            raise RequestError(415, "Content-Encoding is not supported")
        deadline = time.monotonic() + self.server.limits.read_timeout
        body = bytearray()
        try:
            while len(body) < length:
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    raise RequestError(408, "Request body timeout")
                self.request.settimeout(remaining)
                chunk = self.rfile.read1(min(65536, length - len(body)))
                if not chunk:
                    raise RequestError(400, "Incomplete request body")
                body.extend(chunk)
        except TimeoutError:
            raise RequestError(408, "Request body timeout") from None
        finally:
            self.request.settimeout(self.server.limits.read_timeout)
        return body

    def do_OPTIONS(self):
        self._json(200, {"code": 100, "data": ""})

    def do_GET(self):
        # Keep the deployment script's existing GET / readiness probe working.
        self._json(200, {"code": 100, "data": "ok"})

    def do_POST(self):
        try:
            body = self._read_body()
            raw = extract_image(body, self.server.limits.image_bytes)
            del body
            text = self.server.ocr.recognize(raw)
            self._json(200, {"code": 100 if text else 101, "data": text})
        except RequestError as exc:
            LOG.info("request_rejected status=%d", exc.status)
            self._json(exc.status, {"code": 901, "data": exc.message})
        except Exception:
            # Never disclose internal exception details or uploaded text.
            LOG.exception("OCR processing failed")
            self._json(500, {"code": 901, "data": "OCR processing failed"})

    def log_message(self, *args):
        pass


def main():
    from rapidocr_onnxruntime import RapidOCR
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
    limits = Limits.from_env()
    LOG.info("Loading RapidOCR engine, CPU threads=%d", CPU_THREADS)
    try:
        engine = RapidOCR(intra_op_num_threads=CPU_THREADS)
    except TypeError:
        LOG.warning("RapidOCR version does not accept thread option; using default engine settings")
        engine = RapidOCR()
    try:
        warm = np.full((60, 320, 3), 255, dtype=np.uint8)
        warm[22:40, 24:296] = 0
        engine(warm, use_cls=False)
    except Exception:
        LOG.warning("OCR warm-up did not complete", exc_info=True)
    with OCRServer((HOST, PORT), engine, limits) as server:
        LOG.info("Ready at %s:%d; connections=%d, queue=%d", HOST, PORT,
                 limits.connections, limits.queue)
        try:
            server.serve_forever()
        except KeyboardInterrupt:
            pass


if __name__ == "__main__":
    main()

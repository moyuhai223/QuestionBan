"""HTTP and concurrency regression tests with a deterministic fake engine.

Run at repo root: python -m unittest discover -s server/tests -v
Requires numpy and OpenCV, not RapidOCR or its model weights.
"""
import base64
import http.client
import json
import socket
import struct
import sys
import threading
import time
import unittest
import zlib
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import rapidocr_server as ocr

# Import server first so OpenCV sees its allocation limits before import.
import cv2
import numpy as np


def encode_image(raw=None):
    if raw is None:
        ok, encoded = cv2.imencode(".jpg", np.full((32, 64, 3), 255, np.uint8))
        assert ok
        raw = encoded.tobytes()
    return json.dumps({"base64": base64.b64encode(raw).decode("ascii")}).encode()


def png_with_dimensions(width, height):
    def chunk(kind, data):
        return struct.pack(">I", len(data)) + kind + data + struct.pack(">I", zlib.crc32(kind + data) & 0xffffffff)
    header = struct.pack(">IIBBBBB", width, height, 8, 2, 0, 0, 0)
    return (b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", header) +
            chunk(b"IDAT", zlib.compress(b"\x00\x00\x00\x00")) + chunk(b"IEND", b""))


class FakeEngine:
    def __init__(self, text="hello", block=False, fail_once=False):
        self.text = text
        self.block = block
        self.fail_once = fail_once
        self.entered = threading.Event()
        self.release = threading.Event()
        self.guard = threading.Lock()
        self.active = 0
        self.maximum = 0
        self.calls = 0

    def __call__(self, image, use_cls=False):
        with self.guard:
            self.active += 1
            self.maximum = max(self.maximum, self.active)
            self.calls += 1
            call = self.calls
        self.entered.set()
        try:
            if self.block and not self.release.wait(5):
                raise RuntimeError("Test did not release the engine")
            if self.fail_once and call == 1:
                raise RuntimeError("internal-test-secret")
            if not self.text:
                return None, None
            # Deliberately reverse the recognition boxes to test reading order.
            return [([[30, 0], [40, 0], [40, 10], [30, 10]], "world", 0.99),
                    ([[0, 0], [20, 0], [20, 10], [0, 10]], self.text, 0.99)], None
        finally:
            with self.guard:
                self.active -= 1


class HTTPTests(unittest.TestCase):
    def start(self, engine=None, **kwargs):
        self.engine = engine or FakeEngine()
        self.server = ocr.OCRServer(("127.0.0.1", 0), self.engine, ocr.Limits(**kwargs))
        self.thread = threading.Thread(target=self.server.serve_forever, kwargs={"poll_interval": 0.01}, daemon=True)
        self.thread.start()
        self.addCleanup(self.stop)

    def stop(self):
        self.engine.release.set()
        self.server.shutdown()
        self.server.server_close()
        self.thread.join(2)

    def request(self, body=None, method="POST", path="/umi-ocr", headers=None):
        connection = http.client.HTTPConnection(*self.server.server_address, timeout=5)
        try:
            connection.request(method, path, body=body, headers=headers or {"Content-Type": "application/json"})
            response = connection.getresponse()
            return response.status, json.loads(response.read()), dict(response.getheaders())
        finally:
            connection.close()

    def raw_request(self, data, half_close=False):
        with socket.create_connection(self.server.server_address, timeout=3) as client:
            client.sendall(data)
            if half_close:
                client.shutdown(socket.SHUT_WR)
            response = http.client.HTTPResponse(client)
            response.begin()
            return response.status, json.loads(response.read())

    def test_success_and_reading_order(self):
        self.start()
        status, payload, headers = self.request(encode_image())
        self.assertEqual((status, payload), (200, {"code": 100, "data": "hello world"}))
        self.assertEqual(headers["Cache-Control"], "no-store")

    def test_data_url_and_proxy_rewrite_root(self):
        self.start()
        payload = json.loads(encode_image())
        payload["base64"] = "data:image/jpeg;base64," + payload["base64"]
        self.assertEqual(self.request(json.dumps(payload), path="/")[0], 200)

    def test_png(self):
        self.start()
        ok, image = cv2.imencode(".png", np.full((12, 12, 3), 255, np.uint8))
        self.assertTrue(ok)
        self.assertEqual(self.request(encode_image(image.tobytes()))[0], 200)

    def test_no_text(self):
        self.start(FakeEngine(text=""))
        self.assertEqual(self.request(encode_image())[:2], (200, {"code": 101, "data": ""}))

    def test_get_and_options(self):
        self.start()
        self.assertEqual(self.request(method="GET", path="/")[:2], (200, {"code": 100, "data": "ok"}))
        self.assertEqual(self.request(method="OPTIONS")[0], 200)

    def test_invalid_json_and_base64(self):
        self.start()
        for body in (b"{", b"[]", b"{}", b'{"base64":null}', b'{"base64":"!@#$"}', b'{"base64":""}', b'{"base64":"data:image/jpeg,abc"}'):
            with self.subTest(body=body):
                self.assertEqual(self.request(body)[0], 400)
        self.assertEqual(self.engine.calls, 0)

    def test_wrong_format_and_broken_jpeg(self):
        self.start()
        for raw in (b"not an image", b"\xff\xd8\xff\xd9"):
            self.assertEqual(self.request(encode_image(raw))[0], 400)
        self.assertEqual(self.engine.calls, 0)

    def test_oversized_content_length_without_sending_body(self):
        self.start(body_bytes=1024)
        status, _ = self.raw_request(b"POST /umi-ocr HTTP/1.0\r\nContent-Length: 1025\r\n\r\n")
        self.assertEqual(status, 413)
        self.assertEqual(self.engine.calls, 0)

    def test_decoded_file_size(self):
        self.start(image_bytes=16)
        self.assertEqual(self.request(encode_image())[0], 413)
        self.assertEqual(self.engine.calls, 0)

    def test_oversized_image_side(self):
        self.start()
        self.assertEqual(self.request(encode_image(png_with_dimensions(ocr.MAX_SIDE + 1, 1)))[0], 413)
        self.assertEqual(self.engine.calls, 0)

    def test_oversized_pixel_count(self):
        self.start()
        if ocr.MAX_SIDE ** 2 <= ocr.MAX_PIXELS:
            self.skipTest("Current environment has no separate pixel-count limit")
        self.assertEqual(self.request(encode_image(png_with_dimensions(ocr.MAX_SIDE, ocr.MAX_SIDE)))[0], 413)
        self.assertEqual(self.engine.calls, 0)

    def test_missing_conflicting_and_invalid_length(self):
        self.start()
        for header, expected in [(b"", 411), (b"Content-Length: -1\r\n", 400),
                                 (b"Content-Length: 5\r\nContent-Length: 6\r\n", 400),
                                 (b"Transfer-Encoding: chunked\r\n", 400)]:
            self.assertEqual(self.raw_request(b"POST / HTTP/1.0\r\n" + header + b"\r\n")[0], expected)

    def test_wrong_content_type_and_encoding(self):
        self.start()
        self.assertEqual(self.request(encode_image(), headers={"Content-Type": "text/plain"})[0], 415)
        self.assertEqual(self.request(encode_image(), headers={"Content-Type": "application/json", "Content-Encoding": "gzip"})[0], 415)

    def test_incomplete_body(self):
        self.start()
        self.assertEqual(self.raw_request(b"POST / HTTP/1.0\r\nContent-Length: 10\r\n\r\n{}", half_close=True)[0], 400)

    def test_read_timeout(self):
        self.start(read_timeout=0.15)
        self.assertEqual(self.raw_request(b"POST / HTTP/1.0\r\nContent-Length: 10\r\n\r\n{")[0], 408)

    def test_inference_error_does_not_leak_or_hold_slot(self):
        self.start(FakeEngine(fail_once=True))
        with self.assertLogs("questionban.ocr", level="ERROR"):
            status, payload, _ = self.request(encode_image())
        self.assertEqual(status, 500)
        self.assertNotIn("internal-test-secret", payload["data"])
        self.assertEqual(self.request(encode_image())[0], 200)

    def test_no_queue_rejects_second_request(self):
        self.start(FakeEngine(block=True), queue=0)
        first = []
        worker = threading.Thread(target=lambda: first.append(self.request(encode_image())), daemon=True)
        worker.start()
        self.assertTrue(self.engine.entered.wait(2))
        try:
            status, _, headers = self.request(encode_image())
            self.assertEqual(status, 503)
            self.assertEqual(headers["Retry-After"], "2")
        finally:
            self.engine.release.set()
            worker.join(3)
        self.assertEqual(first[0][0], 200)
        self.assertEqual(self.engine.maximum, 1)
        self.assertEqual(self.request(encode_image())[0], 200)

    def test_queue_wait_timeout_and_recovery(self):
        self.start(FakeEngine(block=True), queue=1, queue_timeout=0.15)
        first = []
        worker = threading.Thread(target=lambda: first.append(self.request(encode_image())), daemon=True)
        worker.start()
        self.assertTrue(self.engine.entered.wait(2))
        try:
            status, payload, _ = self.request(encode_image())
            self.assertEqual(status, 503)
            self.assertIn("queue wait", payload["data"])
        finally:
            self.engine.release.set()
            worker.join(3)
        self.assertEqual(first[0][0], 200)
        self.assertEqual(self.request(encode_image())[0], 200)
        self.assertEqual(self.engine.maximum, 1)

    def test_nonzero_queue_overflow(self):
        self.start(FakeEngine(block=True), queue=1, queue_timeout=2)
        outcomes = []
        first = threading.Thread(target=lambda: outcomes.append(self.request(encode_image())[0]), daemon=True)
        second = threading.Thread(target=lambda: outcomes.append(self.request(encode_image())[0]), daemon=True)
        first.start()
        self.assertTrue(self.engine.entered.wait(2))
        second.start()
        try:
            deadline = time.monotonic() + 1
            while self.server.ocr.admission._value != 0 and time.monotonic() < deadline:
                time.sleep(0.005)
            self.assertEqual(self.server.ocr.admission._value, 0)
            self.assertEqual(self.request(encode_image())[0], 503)
        finally:
            self.engine.release.set()
            first.join(3)
            second.join(3)
        self.assertEqual(outcomes, [200, 200])
        self.assertEqual(self.engine.maximum, 1)

    def test_body_deadline_despite_progress(self):
        self.start(read_timeout=0.25)
        with socket.create_connection(self.server.server_address, timeout=2) as client:
            client.sendall(b"POST / HTTP/1.0\r\nContent-Length: 100\r\n\r\n{")
            # Each byte arrives before the idle timeout, but the overall
            # deadline must still expire before the entire body is read.
            for _ in range(3):
                time.sleep(0.06)
                client.sendall(b" ")
            response = http.client.HTTPResponse(client)
            response.begin()
            self.assertEqual(response.status, 408)
            self.assertEqual(json.loads(response.read())["code"], 901)

    def test_parallel_requests_are_serialized(self):
        self.start(FakeEngine(block=True), queue=4, queue_timeout=2)
        outcomes = []
        workers = [threading.Thread(target=lambda: outcomes.append(self.request(encode_image())[0]), daemon=True) for _ in range(4)]
        for worker in workers:
            worker.start()
        self.assertTrue(self.engine.entered.wait(2))
        try:
            time.sleep(0.08)
            self.assertEqual(self.engine.maximum, 1)
        finally:
            self.engine.release.set()
            for worker in workers:
                worker.join(3)
        self.assertEqual(outcomes, [200] * 4)
        self.assertEqual(self.engine.maximum, 1)

    def test_connection_limit_and_recovery(self):
        self.start(FakeEngine(block=True), connections=2, queue=1)
        first = []
        worker = threading.Thread(target=lambda: first.append(self.request(encode_image())), daemon=True)
        worker.start()
        self.assertTrue(self.engine.entered.wait(2))
        # The second connection holds a worker before sending its request.
        with socket.create_connection(self.server.server_address, timeout=2) as slow:
            deadline = time.monotonic() + 2
            while self.server.connections._value != 0 and time.monotonic() < deadline:
                time.sleep(0.005)
            self.assertEqual(self.server.connections._value, 0)
            try:
                self.assertEqual(self.request(method="GET", path="/")[0], 503)
            finally:
                slow.shutdown(socket.SHUT_WR)
                self.engine.release.set()
                worker.join(3)
        self.assertEqual(first[0][0], 200)
        deadline = time.monotonic() + 2
        while self.server.connections._value != 2 and time.monotonic() < deadline:
            time.sleep(0.005)
        self.assertEqual(self.request(method="GET", path="/")[0], 200)


if __name__ == "__main__":
    unittest.main()

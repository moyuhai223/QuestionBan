# OCR 后端资源保护（P0）

保留现有 POST /umi-ocr（JSON base64）、成功码 100 / 101、错误码 901、GET / 健康检查、阅读顺序与预热逻辑。服务仍监听 127.0.0.1:1224，1Panel 原反向代理无需更改。

## 默认限制

| 环境变量 | 默认值 | 说明 |
|---|---:|---|
| OCR_CPU_THREADS | min(4, CPU 核数) | 模型 CPU 线程；旧版引擎不支持参数时使用其默认值 |
| OCR_MAX_BODY_BYTES | 5242880 | 请求体上限（5 MiB） |
| OCR_MAX_IMAGE_BYTES | 3145728 | 图片压缩文件上限（3 MiB） |
| OCR_MAX_PIXELS | 16000000 | 解码像素上限 |
| OCR_MAX_SIDE | 4096 | 最大边长 |
| OCR_MAX_CONNECTIONS | 12 | 活动 HTTP 连接数 |
| OCR_MAX_QUEUE | 8 | 等待推理的请求数 |
| OCR_QUEUE_TIMEOUT | 2 | 排队超时（秒） |
| OCR_READ_TIMEOUT | 5 | 读取请求体总时限及 socket 空闲超时（秒） |

单个共享引擎串行执行解码和推理；队列不保证严格 FIFO。超限返回 413，排队满载或超时返回 503 + Retry-After，非法请求返回 400/411/415，读取超时返回 408，内部异常返回 500；不向客户端返回内部异常详情。连接饱和时 503 为尽力响应，反向代理可能报告连接错误。允许 JPEG、PNG、WebP；当前前端 JPEG 上传兼容。

## 1Panel / Nginx（可选，未自动部署）

在 http 上下文定义一次：

```nginx
limit_req_zone $binary_remote_addr zone=questionban_ocr:10m rate=30r/m;
```

在已有 /umi-ocr location 中添加以下配置，不覆盖现有 proxy_pass 或 rewrite：

```nginx
limit_req zone=questionban_ocr burst=8 nodelay;
limit_req_status 429;
client_max_body_size 5m;
client_body_timeout 5s;
proxy_connect_timeout 3s;
proxy_send_timeout 10s;
proxy_read_timeout 20s;
proxy_request_buffering on;
```

如果 Nginx 前面有可信 CDN/代理，需要正确配置真实 IP，不能直接信任任意 X-Forwarded-For。使用 nginx -t 验证后再重载。CORS 兼容原接口，不是身份认证。Nginx 按 IP 限流需要实际部署；代码没有内置 IP 限流。慢速请求头仍可能占用有限的连接槽；建议保留反代保护。

可通过 systemctl edit questionban-ocr 添加 [Service] 和 Environment=OCR_CPU_THREADS=2 等环境变量覆盖默认值，重启服务后生效。根据实际服务器 CPU、内存、图片和并发测试调整，不应仅增大等待队列。

## 测试与部署

在仓库根目录执行：

```sh
python -m pip install numpy opencv-python-headless
python -m py_compile server/rapidocr_server.py
python -m unittest discover -s server/tests -v
```

测试通过真实本地 HTTP 请求与 OpenCV 解码，使用模拟 OCR 引擎，不需要模型权重。覆盖成功/无文字结果、阅读顺序、非法 JSON/Base64、图片大小与像素限制、连接与等待队列饱和、超时及异常恢复。

真实 RapidOCR 模型的兼容性、识别准确率和生产吞吐量仍需在实际服务器验证。Python socket/排队超时不能终止已经进入 ONNX 的原生推理；若需硬推理超时，使用进程隔离和监督。

合并 main 之前先在测试服务器验证，部署前备份 /opt/questionban-ocr/rapidocr_server.py 并记录原提交。现有 server/update.sh 会拉取并重置 main，不要用它部署未合并的分支或保留本地修改。

合并后可用现有更新流程。部署检查：

```sh
curl -fsS http://127.0.0.1:1224/
systemctl status questionban-ocr --no-pager
journalctl -u questionban-ocr -n 50 --no-pager
```

再通过实际网页上传截图，检查真实识别与超限提示。未修改服务权限、前端、题库、现有部署脚本或生产配置。

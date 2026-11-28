#!/usr/bin/env python3
"""带 Range 支持的静态文件服务器，仅用于 T4 前端自测。

`python3 -m http.server` 会忽略 Range 请求头并总是返回 200+全量内容，
导致 Gopeed 判定 res.range=false，暂停后再恢复只能从 0 重下——这是测试
服务器能力缺失，不是产品缺陷。用这个脚本可以复现真实世界（CDN/对象存储
都支持 Range）的行为。

用法: python3 tools/rangeserver.py <port> <root>
"""
import os
import re
import sys
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

RANGE_RE = re.compile(r'^bytes=(\d*)-(\d*)$')


class Handler(BaseHTTPRequestHandler):
    protocol_version = 'HTTP/1.1'
    root = '.'

    def translate(self, path):
        rel = path.split('?', 1)[0].lstrip('/')
        return os.path.join(self.root, rel)

    def do_HEAD(self):
        self.handle_get(head_only=True)

    def do_GET(self):
        self.handle_get(head_only=False)

    def handle_get(self, head_only):
        full = self.translate(self.path)
        if not os.path.isfile(full):
            self.send_error(404, 'not found')
            return
        size = os.path.getsize(full)
        rng = self.headers.get('Range', '')
        m = RANGE_RE.match(rng.strip())
        if m:
            start_s, end_s = m.group(1), m.group(2)
            if start_s == '' and end_s == '':
                m = None
            else:
                start = int(start_s) if start_s else max(0, size - int(end_s))
                end = int(end_s) if (end_s and start_s) else size - 1
                end = min(end, size - 1)
                if start > end or start >= size:
                    self.send_response(416)
                    self.send_header('Content-Range', f'bytes */{size}')
                    self.send_header('Content-Length', '0')
                    self.end_headers()
                    return
                length = end - start + 1
                self.send_response(206)
                self.send_header('Content-Type', 'application/octet-stream')
                self.send_header('Accept-Ranges', 'bytes')
                self.send_header('Content-Range', f'bytes {start}-{end}/{size}')
                self.send_header('Content-Length', str(length))
                self.end_headers()
                if head_only:
                    return
                with open(full, 'rb') as f:
                    f.seek(start)
                    remaining = length
                    while remaining > 0:
                        chunk = f.read(min(65536, remaining))
                        if not chunk:
                            break
                        self.wfile.write(chunk)
                        remaining -= len(chunk)
                return

        self.send_response(200)
        self.send_header('Content-Type', 'application/octet-stream')
        self.send_header('Accept-Ranges', 'bytes')
        self.send_header('Content-Length', str(size))
        self.end_headers()
        if head_only:
            return
        with open(full, 'rb') as f:
            while True:
                chunk = f.read(65536)
                if not chunk:
                    break
                self.wfile.write(chunk)

    def log_message(self, fmt, *args):
        sys.stderr.write('[rangeserver] %s\n' % (fmt % args))


def main():
    port = int(sys.argv[1]) if len(sys.argv) > 1 else 8902
    root = sys.argv[2] if len(sys.argv) > 2 else '.'
    Handler.root = os.path.abspath(root)
    srv = ThreadingHTTPServer(('127.0.0.1', port), Handler)
    print(f'[rangeserver] http://127.0.0.1:{port} root={Handler.root}', flush=True)
    srv.serve_forever()


if __name__ == '__main__':
    main()

#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
本地转发 —— 只在你自己的电脑上跑，不联网对外提供服务。

为什么需要它：
  浏览器出于安全限制，很多模型接口不允许网页直接调用（会报 Failed to fetch）。
  这个脚本做两件事：
    1) 把游戏文件夹当成网站服务出来（打开 http://127.0.0.1:8787 就是游戏本身）
    2) 把发往 /v1/... 的请求原样转发给真正的接口，再原样送回来
  这样网页和转发脚本是同一个地址，不存在跨域问题，密钥也不经过任何第三方。

怎么用：
  1. 电脑上装有 Python 3（Windows 装的时候勾选 Add Python to PATH）
  2. 双击 start-proxy.bat（Mac/Linux 在终端里执行 python3 proxy.py）
  3. 浏览器打开 http://127.0.0.1:8787
  4. 游戏右上角「设置」→ 真实接口 → 接口地址填 http://127.0.0.1:8787/v1

想换接口，只改下面 UPSTREAM 这一行。例如：
  https://api.deepseek.com
  https://api.moonshot.cn
  https://open.bigmodel.cn/api/paas
  https://dashscope.aliyuncs.com/compatible-mode
"""

import json
import os
import sys
import urllib.error
import urllib.request
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer

UPSTREAM = "https://api.deepseek.com"   # ← 只改这一行：你的接口域名（不要带 /v1）
PORT = 8787
ROOT = os.path.dirname(os.path.abspath(__file__))


class Handler(SimpleHTTPRequestHandler):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=ROOT, **kwargs)

    # 只转发 /v1/ 开头的 POST，其余照常当静态文件
    def do_POST(self):
        if not self.path.startswith("/v1/"):
            self.send_error(404, "only /v1/* is proxied")
            return

        length = int(self.headers.get("Content-Length") or 0)
        body = self.rfile.read(length) if length else b""
        target = UPSTREAM.rstrip("/") + self.path

        req = urllib.request.Request(target, data=body, method="POST")
        for h in ("Content-Type", "Authorization", "Accept"):
            if self.headers.get(h):
                req.add_header(h, self.headers.get(h))

        try:
            with urllib.request.urlopen(req, timeout=180) as r:
                ctype = r.headers.get("Content-Type") or "application/json"
                # 流式响应（SSE）：上游来一块就立刻转一块并 flush，浏览器才能边想边看
                if "text/event-stream" in ctype.lower():
                    self._send_stream(r.status, r, ctype)
                else:
                    data = r.read()
                    self._send(r.status, data, ctype)
        except urllib.error.HTTPError as e:
            data = e.read()
            self._send(e.code, data, e.headers.get("Content-Type"))
        except Exception as e:
            self._send(502, json.dumps({
                "error": {"message": "本地转发失败：" + str(e)}
            }, ensure_ascii=False).encode("utf-8"), "application/json")

    # GET /v1/...（例如拉取模型列表 /v1/models）也转发给上游
    def _proxy_get(self):
        target = UPSTREAM.rstrip("/") + self.path
        req = urllib.request.Request(target, method="GET")
        for h in ("Authorization", "Accept", "Content-Type"):
            if self.headers.get(h):
                req.add_header(h, self.headers.get(h))
        try:
            with urllib.request.urlopen(req, timeout=60) as r:
                data = r.read()
                self._send(r.status, data, r.headers.get("Content-Type"))
        except urllib.error.HTTPError as e:
            data = e.read()
            self._send(e.code, data, e.headers.get("Content-Type"))
        except Exception as e:
            self._send(502, json.dumps({
                "error": {"message": "本地转发失败：" + str(e)}
            }, ensure_ascii=False).encode("utf-8"), "application/json")

    def do_OPTIONS(self):
        self.send_response(204)
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Headers", "*")
        self.send_header("Access-Control-Allow-Methods", "POST, GET, OPTIONS")
        self.end_headers()

    def _send(self, status, data, ctype):
        self.send_response(status)
        self.send_header("Content-Type", ctype or "application/json")
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(data)

    def _send_stream(self, status, r, ctype):
        self.send_response(status)
        self.send_header("Content-Type", ctype or "text/event-stream")
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Cache-Control", "no-cache, no-store")
        self.send_header("X-Accel-Buffering", "no")
        self.end_headers()
        try:
            while True:
                reader = getattr(r, "read1", None)
                chunk = reader(4096) if reader else r.read(1)
                if not chunk:
                    break
                self.wfile.write(chunk)
                self.wfile.flush()
        except (BrokenPipeError, ConnectionResetError):
            # 浏览器那边关了连接（例如用户停止生成），不用报错
            pass

    # 不让浏览器把脚本本身当文件下走
    def do_GET(self):
        if self.path.startswith("/v1/"):
            self._proxy_get()
            return
        if self.path.lower().endswith((".py", ".bat", ".sh")):
            self.send_error(404)
            return
        super().do_GET()

    # 顺手关掉缓存，改了代码刷新就能看到
    def end_headers(self):
        self.send_header("Cache-Control", "no-store")
        super().end_headers()

    def log_message(self, fmt, *args):
        sys.stdout.write("  %s\n" % (fmt % args))


def main():
    ThreadingHTTPServer.allow_reuse_address = True
    try:
        httpd = ThreadingHTTPServer(("127.0.0.1", PORT), Handler)
    except OSError as e:
        print("端口 %d 被占用了（可能已经开着一个）。换个端口就改上面的 PORT。" % PORT)
        print(e)
        input("按回车退出")
        return

    print("=" * 52)
    print(" 本地转发已启动")
    print(" 游戏地址： http://127.0.0.1:%d/" % PORT)
    print(" 接口地址： http://127.0.0.1:%d/v1" % PORT)
    print(" 上游接口： %s" % UPSTREAM)
    print(" 关掉这个窗口就停止。")
    print("=" * 52)
    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        print("\n已停止。")


if __name__ == "__main__":
    main()

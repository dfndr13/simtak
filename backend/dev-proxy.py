#!/usr/bin/env python3
"""Dev-only proxy: serves web/ statically and forwards /sim-*, /healthz to
the simtak-dev backend on :8090. Listens on 127.0.0.1:8092.
"""
import http.server
import urllib.request
import urllib.error
from pathlib import Path

WEB_DIR = Path(__file__).resolve().parent.parent / "web"
BACKEND = "http://127.0.0.1:8090"
API_PREFIXES = ("/sim-", "/healthz")


class Handler(http.server.SimpleHTTPRequestHandler):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=str(WEB_DIR), **kwargs)

    def _is_api(self):
        return self.path.startswith(API_PREFIXES)

    def _proxy(self):
        body_len = int(self.headers.get("Content-Length", 0) or 0)
        body = self.rfile.read(body_len) if body_len else None
        req = urllib.request.Request(
            BACKEND + self.path,
            data=body,
            method=self.command,
            headers={
                k: v
                for k, v in self.headers.items()
                if k.lower() not in ("host", "content-length")
            },
        )
        if body:
            req.add_header("Content-Length", str(len(body)))
        try:
            with urllib.request.urlopen(req) as resp:
                self.send_response(resp.status)
                for k, v in resp.getheaders():
                    if k.lower() not in ("transfer-encoding", "connection"):
                        self.send_header(k, v)
                self.end_headers()
                self.wfile.write(resp.read())
        except urllib.error.HTTPError as e:
            self.send_response(e.code)
            for k, v in e.headers.items():
                if k.lower() not in ("transfer-encoding", "connection"):
                    self.send_header(k, v)
            self.end_headers()
            self.wfile.write(e.read())

    def do_GET(self):
        self._proxy() if self._is_api() else super().do_GET()

    def do_POST(self):
        self._proxy() if self._is_api() else self.send_error(405)

    def log_message(self, fmt, *args):
        pass


if __name__ == "__main__":
    addr = ("127.0.0.1", 8092)
    httpd = http.server.ThreadingHTTPServer(addr, Handler)
    print(f"[simtak-proxy] serving {WEB_DIR} on http://{addr[0]}:{addr[1]} (API -> {BACKEND})")
    httpd.serve_forever()

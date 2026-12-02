#!/usr/bin/env python3
"""Serve SciDigitizer locally and print the browser URL clearly."""

from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from io import BytesIO
import json
import os
from pathlib import Path
import subprocess
import sys
from urllib.parse import unquote, urlsplit


ROOT = Path(__file__).resolve().parents[1]
HOST = os.environ.get("SCIDIGITIZER_HOST", "127.0.0.1")
PORT = int(os.environ.get("SCIDIGITIZER_PORT", "8000"))
PDF_DIR = ROOT / "experiments" / "pdf-vector"
PDF_CSP = ("default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; worker-src 'self'; "
           "connect-src 'self'; img-src 'self' blob: data:; font-src 'self' blob: data:; "
           "frame-ancestors 'self'; object-src 'none'; base-uri 'none'; form-action 'none'")


def pdf_runtime_ready():
    runtime = PDF_DIR / "node_modules" / "pdfjs-dist"
    try:
        locked = json.loads((PDF_DIR / "package-lock.json").read_text())["packages"]["node_modules/pdfjs-dist"]["version"]
        installed = json.loads((runtime / "package.json").read_text())["version"]
        return installed == locked and all((runtime / "legacy" / "build" / name).is_file()
                                           for name in ("pdf.mjs", "pdf.worker.mjs"))
    except (OSError, ValueError, KeyError):
        return False


def prepare_pdf_runtime():
    if pdf_runtime_ready():
        return True
    # npm supplies its CLI and Node paths on Windows as well as Unix. Only
    # bootstrap the isolated, lockfile-pinned package on a cold npm start.
    npm_cli = os.environ.get("npm_execpath")
    if npm_cli and os.environ.get("npm_lifecycle_event") == "serve":
        print("正在准备 PDF.js（首次启动或依赖更新，优先使用 npm 缓存）…", flush=True)
        try:
            result = subprocess.run([os.environ.get("npm_node_execpath") or "node", npm_cli, "ci",
                                     "--ignore-scripts", "--prefer-offline", "--no-audit", "--no-fund"],
                                    cwd=PDF_DIR, check=False)
            if result.returncode == 0 and pdf_runtime_ready():
                return True
        except OSError as error:
            print(error, file=sys.stderr)
    print("PDF.js 未就绪，本次仅启用图片导入。请在项目根目录运行 "
          "npm ci --prefix experiments/pdf-vector --ignore-scripts，然后重启服务。", file=sys.stderr)
    return False


class DevelopmentHandler(SimpleHTTPRequestHandler):
    """Serve current local assets instead of silently reusing stale JS/CSS."""

    extensions_map = {**SimpleHTTPRequestHandler.extensions_map,
                      ".mjs": "text/javascript", ".wasm": "application/wasm"}

    def send_head(self):
        if self.server.pdf_enabled and urlsplit(self.path).path in ("/", "/index.html"):
            page = (ROOT / "index.html").read_bytes().replace(
                b"<script data-scidigitizer-loader>", b"<script data-scidigitizer-loader data-local-pdf>", 1)
            self.send_response(200)
            self.send_header("Content-Type", "text/html; charset=utf-8")
            self.send_header("Content-Length", str(len(page)))
            self.end_headers()
            return BytesIO(page)
        return super().send_head()

    def _contains_hidden_segment(self) -> bool:
        path = unquote(urlsplit(self.path).path)
        return any(part.startswith(".") for part in Path(path).parts if part not in {".", ".."})

    def _serve_visible_path(self, method: str) -> None:
        if self._contains_hidden_segment():
            self.send_error(404)
            return
        getattr(super(), method)()

    def do_GET(self) -> None:
        self._serve_visible_path("do_GET")

    def do_HEAD(self) -> None:
        self._serve_visible_path("do_HEAD")

    def end_headers(self) -> None:
        self.send_header("Cache-Control", "no-store")
        if urlsplit(self.path).path.startswith("/experiments/pdf-vector/"):
            self.send_header("Content-Security-Policy", PDF_CSP)
            self.send_header("X-Content-Type-Options", "nosniff")
        super().end_headers()


def main() -> int:
    handler = partial(DevelopmentHandler, directory=str(ROOT))
    try:
        server = ThreadingHTTPServer((HOST, PORT), handler)
    except OSError as error:
        print(f"无法启动 SciDigitizer：{error}", file=sys.stderr)
        return 1

    actual_port = server.server_address[1]
    server.pdf_enabled = prepare_pdf_runtime()
    display_host = "localhost" if HOST in {"127.0.0.1", "::1"} else HOST
    print("\nSciDigitizer 已启动（图片 + PDF）" if server.pdf_enabled else "\nSciDigitizer 已启动（图片）", flush=True)
    print(f"界面地址: http://{display_host}:{actual_port}/", flush=True)
    print("按 Ctrl+C 停止服务\n", flush=True)

    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\nSciDigitizer 服务已停止", flush=True)
    finally:
        server.server_close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

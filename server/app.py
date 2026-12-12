"""HTTP server: static frontend plus a small JSON API. Standard library only.

Run with `python3 -m server` from the project root.

Environment:
    PORT      port to listen on (default 8080)
    HOST      address to bind (default 127.0.0.1; the Docker image sets 0.0.0.0)
    DATA_DIR  where presets and layouts are stored (default ./data)
    LOG_REQUESTS=1  log every request instead of only errors
"""
import gzip
import json
import os
import signal
import sys
import traceback
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, unquote, urlsplit

from .models import MAX_UPLOAD_BYTES, ModelLibrary
from .schema import ApiError
from .store import Store

ROOT = Path(__file__).resolve().parent.parent
PUBLIC_DIR = ROOT / "public"
MAX_BODY_BYTES = 2 * 1024 * 1024

# Explicit on purpose: the system mime database is not reliable for .js,
# and module scripts refuse to load with the wrong type.
CONTENT_TYPES = {
    ".html": "text/html; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".mjs": "text/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".json": "application/json; charset=utf-8",
    ".svg": "image/svg+xml",
    ".png": "image/png",
    ".ico": "image/x-icon",
    ".txt": "text/plain; charset=utf-8",
    ".webmanifest": "application/manifest+json",
}
COMPRESSIBLE = {".html", ".js", ".mjs", ".css", ".json", ".svg", ".txt"}


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    server_version = "GridfinityEditor"
    sys_version = ""
    timeout = 60  # drop idle keep-alive connections

    def do_GET(self):
        self._handle("GET")

    def do_HEAD(self):
        self._handle("HEAD")

    def do_POST(self):
        self._handle("POST")

    def do_PUT(self):
        self._handle("PUT")

    def do_DELETE(self):
        self._handle("DELETE")

    def _handle(self, method):
        path = urlsplit(self.path).path
        try:
            if path == "/api" or path.startswith("/api/"):
                self._api(method, path[4:].strip("/"))
            elif method in ("GET", "HEAD"):
                self._static(path, head=(method == "HEAD"))
            else:
                self._drain_body()
                raise ApiError(405, "Method not allowed")
        except ApiError as err:
            self._send_json(err.status, dict(err.extra, error=err.message))
        except (BrokenPipeError, ConnectionResetError):
            self.close_connection = True
        except Exception:  # pylint: disable=broad-except
            traceback.print_exc()
            self.close_connection = True
            self._send_json(500, {"error": "Something went wrong on the server"})

    # ---- API -----------------------------------------------------------

    def _api(self, method, route):
        store = self.server.store
        models = self.server.models
        if route == "models" and method == "POST":
            # A 3MF upload: raw bytes, with the file name in the query string.
            length = self._content_length(MAX_UPLOAD_BYTES)
            name = (parse_qs(urlsplit(self.path).query).get("name") or [""])[0]
            return self._send_json(201, models.add(name, self.rfile.read(length)))
        body = self._read_json() if method in ("POST", "PUT") else None
        if route == "plates" and method == "POST":
            file_name, content_type, data, skipped = models.build_plates(body)
            return self._send_bytes(content_type, data, file_name, {"X-Skipped-Parts": str(skipped)})
        parts = route.split("/") if route else []
        count = len(parts)
        head = parts[0] if parts else ""
        item = parts[1] if count > 1 else None

        result = None
        status = 200
        if head == "health" and count == 1 and method == "GET":
            result = {"ok": True}
        elif head == "presets" and count == 1:
            if method == "GET":
                result = store.list_presets()
            elif method == "POST":
                result, status = store.create_preset(body), 201
        elif head == "presets" and count == 2:
            if method == "PUT":
                result = store.update_preset(item, body)
            elif method == "DELETE":
                result = store.delete_preset(item)
        elif head == "presets" and count == 3 and parts[2] == "transform" and method == "POST":
            result = store.transform_preset(item, body)
        elif head == "layouts" and count == 1:
            if method == "GET":
                result = store.list_layouts()
            elif method == "POST":
                result, status = store.create_layout(body), 201
        elif head == "layouts" and count == 2:
            if method == "GET":
                result = store.get_layout(item)
            elif method == "PUT":
                result = store.update_layout(item, body)
            elif method == "DELETE":
                result = store.delete_layout(item)
        elif head == "layouts" and count == 3 and parts[2] == "duplicate" and method == "POST":
            result, status = store.duplicate_layout(item, body if isinstance(body, dict) else None), 201
        elif head == "layouts" and count == 3 and parts[2] == "export" and method == "GET":
            result = store.export_layout(item)
        elif head == "import" and count == 1 and method == "POST":
            result, status = store.import_layout(body), 201
        elif head == "models" and count == 1 and method == "GET":
            result = models.listing()
        elif head == "settings" and count == 1:
            if method == "GET":
                result = store.get_settings()
            elif method == "PUT":
                result = store.save_settings(body)

        if result is None:
            raise ApiError(404, "Not found")
        self._send_json(status, result)

    def _content_length(self, limit=MAX_BODY_BYTES):
        try:
            length = int(self.headers.get("Content-Length") or 0)
        except ValueError:
            length = -1
        if length < 0 or length > limit:
            self.close_connection = True
            raise ApiError(413, "Request is too large")
        return length

    def _drain_body(self):
        length = self._content_length()
        if length:
            self.rfile.read(length)

    def _read_json(self):
        length = self._content_length()
        raw = self.rfile.read(length) if length else b""
        if not raw:
            return {}
        try:
            return json.loads(raw.decode("utf-8"))
        except (ValueError, UnicodeDecodeError):
            raise ApiError(400, "Request body is not valid JSON")

    def _send_json(self, status, payload):
        body = json.dumps(payload, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(body)

    def _send_bytes(self, content_type, data, file_name, headers=None):
        self.send_response(200)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Content-Disposition", 'attachment; filename="%s"' % file_name)
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        for key, value in (headers or {}).items():
            self.send_header(key, value)
        self.end_headers()
        self.wfile.write(data)

    # ---- static files --------------------------------------------------

    def _static(self, path, head=False):
        relative = unquote(path).lstrip("/")
        root = self.server.public_dir
        if "\x00" in relative:
            raise ApiError(404, "Not found")
        target = (root / relative).resolve()
        if target != root and root not in target.parents:
            raise ApiError(404, "Not found")
        if target.is_dir():
            if relative and not path.endswith("/"):
                # Relative redirect, so it also works behind a path prefix.
                self.send_response(301)
                self.send_header("Location", path.rsplit("/", 1)[-1] + "/")
                self.send_header("Content-Length", "0")
                self.end_headers()
                return
            target = target / "index.html"
        if not target.is_file():
            raise ApiError(404, "Not found")

        stat = target.stat()
        suffix = target.suffix.lower()
        use_gzip = (
            suffix in COMPRESSIBLE
            and stat.st_size > 1024
            and "gzip" in (self.headers.get("Accept-Encoding") or "")
        )
        etag = '"%x-%x%s"' % (stat.st_mtime_ns, stat.st_size, "-gz" if use_gzip else "")

        if self.headers.get("If-None-Match") == etag:
            self.send_response(304)
            self.send_header("ETag", etag)
            self.send_header("Cache-Control", "no-cache")
            self.end_headers()
            return

        if use_gzip:
            cached = self.server.gzip_cache.get(target)
            if not cached or cached[0] != etag:
                cached = (etag, gzip.compress(target.read_bytes(), 6))
                self.server.gzip_cache[target] = cached
            body = cached[1]
        else:
            body = target.read_bytes()

        self.send_response(200)
        self.send_header("Content-Type", CONTENT_TYPES.get(suffix, "application/octet-stream"))
        self.send_header("Content-Length", str(len(body)))
        # Always revalidate: updates show up on the next load, unchanged files cost a 304.
        self.send_header("Cache-Control", "no-cache")
        self.send_header("ETag", etag)
        self.send_header("X-Content-Type-Options", "nosniff")
        if suffix in COMPRESSIBLE:
            self.send_header("Vary", "Accept-Encoding")
        if use_gzip:
            self.send_header("Content-Encoding", "gzip")
        self.end_headers()
        if not head:
            self.wfile.write(body)

    # ---- logging -------------------------------------------------------

    def log_request(self, code="-", size="-"):
        failed = isinstance(code, int) and code >= 400
        if self.server.verbose or failed:
            super().log_request(code, size)


def create_server(host, port, data_dir, public_dir=PUBLIC_DIR, verbose=False):
    httpd = ThreadingHTTPServer((host, port), Handler)
    httpd.store = Store(data_dir)
    httpd.models = ModelLibrary(Path(data_dir) / "models")
    httpd.public_dir = Path(public_dir).resolve()
    httpd.gzip_cache = {}
    httpd.verbose = verbose
    return httpd


def main():
    host = os.environ.get("HOST", "127.0.0.1")
    port = int(os.environ.get("PORT", "8080"))
    data_dir = os.environ.get("DATA_DIR") or str(ROOT / "data")
    verbose = os.environ.get("LOG_REQUESTS") == "1"

    httpd = create_server(host, port, data_dir, verbose=verbose)

    def stop(_signum, _frame):
        raise KeyboardInterrupt

    signal.signal(signal.SIGTERM, stop)
    print("Gridfinity layout editor: http://%s:%d  (data in %s)" % (host, port, data_dir), flush=True)
    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        httpd.server_close()
        print("Stopped.", file=sys.stderr)


if __name__ == "__main__":
    main()

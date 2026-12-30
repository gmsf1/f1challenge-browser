#!/usr/bin/env python3
"""Local server for the browser build (this machine only).

Threads in WebAssembly need SharedArrayBuffer, which browsers only enable on cross-origin isolated
pages, so every response carries COOP/COEP headers.

  /            web/ (the page)
  /build/      build_web/www (recomp.js / .wasm from build_web.sh)

The page never downloads game files: the player picks their own game folder, which the browser copies
into its private storage.

Usage: python3 web/serve.py [--port 8007]
"""
import argparse
import http.server
import json
import os
import re
import urllib.parse
import webbrowser

HERE = os.path.dirname(os.path.abspath(__file__))
BUILD = os.path.join(os.path.dirname(HERE), "build_web", "www")
ROOT = os.path.dirname(HERE)
GRID = os.environ.get("GRID_PATCHES") or os.path.join(ROOT, "cloud/site/public/grid")
GAME = None   # set by --game: a local copy of the game, served at /game/ (this machine only)


class Handler(http.server.SimpleHTTPRequestHandler):
    extensions_map = {**http.server.SimpleHTTPRequestHandler.extensions_map, ".wasm": "application/wasm",
                      ".js": "text/javascript"}

    def end_headers(self):
        self.send_header("Cross-Origin-Opener-Policy", "same-origin")
        self.send_header("Cross-Origin-Embedder-Policy", "require-corp")
        self.send_header("Cross-Origin-Resource-Policy", "same-origin")
        self.send_header("Cache-Control", "no-store")
        super().end_headers()

    def do_GET(self):
        path = urllib.parse.urlparse(self.path).path
        if path == "/grid/index.json" and not os.path.isfile(os.path.join(GRID, "index.json")):
            body = b"{}"
        elif GAME and path == "/game/manifest.json":
            files = [{"path": os.path.relpath(os.path.join(d, f), GAME), "size": os.path.getsize(os.path.join(d, f))}
                     for d, _, fs in os.walk(GAME) for f in fs]
            body = json.dumps(files).encode()
        else:
            return super().do_GET()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def translate_path(self, path):
        p = urllib.parse.unquote(urllib.parse.urlparse(path).path)
        if re.fullmatch(r"/grid/(index\.json|[0-9a-f]{64}\.bin)", p):
            return os.path.join(GRID, os.path.basename(p))
        if p == "/zip.min.js":
            return os.path.join(ROOT, "cloud/site/node_modules/@zip.js/zip.js/dist/zip.min.js")
        if p in ("/7zz.es6.js", "/7zz.wasm"):
            return os.path.join(ROOT, "cloud/site/node_modules/7z-wasm", p[1:])
        if GAME and p.startswith("/game/"):
            return os.path.join(GAME, p[len("/game/"):])
        if p.startswith("/build/"):
            return os.path.join(BUILD, p[len("/build/"):])
        return os.path.join(HERE, p.lstrip("/"))


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--port", type=int, default=8007)
    ap.add_argument("--game", default=os.path.join(ROOT, "work", "run_web"),
                    help="game folder to serve at /game/ so the page loads it without a picker (default: work/run_web if present)")
    ap.add_argument("--open", action="store_true", help="open the launcher in the default browser")
    a = ap.parse_args()
    global GAME
    GAME = a.game if os.path.isdir(a.game) else None
    srv = http.server.ThreadingHTTPServer(("127.0.0.1", a.port), Handler)
    url = f"http://localhost:{srv.server_port}/"
    print(url, flush=True)
    if a.open:
        webbrowser.open(url)
    srv.serve_forever()


if __name__ == "__main__":
    main()

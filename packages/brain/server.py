"""The brain worker's HTTP interface, which only control calls (docs/spec/09-memory.md#search).

    python packages/brain/server.py --repo <bare repository> --index <local directory> [--port 0] [--host 127.0.0.1]

POST /sync {commit}, POST /search {scopes, query, limit, current_at}, POST /rebuild {}, GET /health. On start it deletes
the index directory and rebuilds every scope, then prints "listening <port>".
"""

from __future__ import annotations

import argparse
import json
import sys
from dataclasses import asdict
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

from brain import HashEmbedder, Worker

MAX_BODY = 100_000


def handler(worker: Worker) -> type[BaseHTTPRequestHandler]:
    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *args) -> None:  # requests hold claim text: no access log
            pass

        def send(self, status: int, body: object) -> None:
            data = json.dumps(body).encode()
            self.send_response(status)
            self.send_header("content-type", "application/json")
            self.send_header("content-length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)

        def do_GET(self) -> None:
            self.send(200, {"commit": worker.commit}) if self.path == "/health" else self.send(404, {"error": "not found"})

        def do_POST(self) -> None:
            size = int(self.headers.get("content-length") or 0)
            if size > MAX_BODY:
                return self.send(400, {"error": "bad request"})
            try:
                body = json.loads(self.rfile.read(size) or b"{}")
                if self.path == "/sync":
                    worker.sync(str(body["commit"]))
                    return self.send(200, {"commit": worker.commit})
                if self.path == "/search":
                    limit = int(body["limit"])
                    if not 0 < limit <= 100 or not isinstance(body["query"], str) or not isinstance(body["scopes"], list):
                        return self.send(400, {"error": "bad request"})
                    hits = worker.search(body["scopes"], body["query"], limit, body.get("current_at"))
                    return self.send(200, {"commit": worker.commit, "hits": [asdict(h) for h in hits]})
                if self.path == "/rebuild":
                    return self.send(200, worker.rebuild())
                self.send(404, {"error": "not found"})
            except (KeyError, ValueError, TypeError):
                self.send(400, {"error": "bad request"})

    return Handler


def main(argv: list[str]) -> None:
    p = argparse.ArgumentParser()
    p.add_argument("--repo", required=True)
    p.add_argument("--index", required=True)
    p.add_argument("--host", default="127.0.0.1")
    p.add_argument("--port", type=int, default=0)
    p.add_argument("--dim", type=int, default=256)
    a = p.parse_args(argv)
    worker = Worker(a.repo, a.index, HashEmbedder(a.dim))
    worker.start()
    server = ThreadingHTTPServer((a.host, a.port), handler(worker))
    print(f"listening {server.server_address[1]}", flush=True)
    server.serve_forever()


if __name__ == "__main__":
    main(sys.argv[1:])

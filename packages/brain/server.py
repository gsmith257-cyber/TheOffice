"""The brain worker's HTTP interface, which only control calls (docs/spec/09-memory.md#search).

    python packages/brain/server.py --repo <bare repository> --index <local directory> [--port 0] [--host 127.0.0.1]
        (--auth-tenant <tenant id> --auth-audience <worker's client id> --auth-caller <control's principal id> | --no-auth)

POST /sync {commit}, POST /search {scopes, query, limit, current_at}, POST /rebuild {}, GET /health. Each request needs
an Entra token from control's managed identity (auth.py), else it is answered 401. --no-auth is for tests and binds only
to loopback. On start it deletes the index directory and rebuilds every scope, then prints "listening <port>".
"""

from __future__ import annotations

import argparse
import json
import sys
from collections.abc import Callable
from dataclasses import asdict
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

from auth import Policy, authorizer
from brain import HashEmbedder, Worker

MAX_BODY = 100_000
LOOPBACK = ("127.0.0.1", "::1", "localhost")


def handler(worker: Worker, authorize: Callable[[str | None], bool]) -> type[BaseHTTPRequestHandler]:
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

        def allowed(self) -> bool:
            if authorize(self.headers.get("authorization")):
                return True
            self.send(401, {"error": "unauthorized"})
            return False

        def do_GET(self) -> None:
            if not self.allowed():
                return
            self.send(200, {"commit": worker.commit}) if self.path == "/health" else self.send(404, {"error": "not found"})

        def do_POST(self) -> None:
            if not self.allowed():
                return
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
    p.add_argument("--auth-tenant")
    p.add_argument("--auth-audience")
    p.add_argument("--auth-caller")
    p.add_argument("--no-auth", action="store_true")
    a = p.parse_args(argv)
    if a.no_auth:
        if a.host not in LOOPBACK:
            p.error("--no-auth binds only to loopback")
        authorize: Callable[[str | None], bool] = lambda _: True  # noqa: E731
    elif a.auth_tenant and a.auth_audience and a.auth_caller:
        try:
            authorize = authorizer(Policy(a.auth_tenant, a.auth_audience, a.auth_caller))
        except ValueError as e:
            p.error(str(e))
    else:
        p.error("give --auth-tenant, --auth-audience and --auth-caller, or --no-auth on loopback")
    worker = Worker(a.repo, a.index, HashEmbedder(a.dim))
    worker.start()
    server = ThreadingHTTPServer((a.host, a.port), handler(worker, authorize))
    print(f"listening {server.server_address[1]}", flush=True)
    server.serve_forever()


if __name__ == "__main__":
    main(sys.argv[1:])

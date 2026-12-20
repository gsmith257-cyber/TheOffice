"""The brain worker's HTTP interface, which only control calls (docs/spec/09-memory.md#search).

    python packages/brain/server.py --repo <bare repository> --index <local directory> [--port 0] [--host 127.0.0.1]
        (--auth-tenant <tenant id> --auth-audience <worker's client id> --auth-caller <control's principal id> | --no-auth)
        (--model-dir <read-only model directory> --model-sha256 <its manifest.json's SHA-256> | --hash-embedder <dim>)

POST /sync {commit}, POST /search {scopes, query, limit, current_at, proposed, author}, POST /rebuild {}, GET /health.
A body with a field missing or one more is answered 400. Each request needs an Entra token from control's managed
identity (auth.py), else it is answered 401. --no-auth is for tests and binds only
to loopback. --model-dir names the bound model's directory, and --model-sha256 its manifest.json's SHA-256 from the
deploy-time registry's binding; model.py checks the manifest, then its files, by SHA-256 before the worker starts.
--hash-embedder is for tests and the night only. On start it deletes the index directory and rebuilds every
scope, then prints "listening <port>".
"""

from __future__ import annotations

import argparse
import json
import re
import sys
from collections.abc import Callable
from dataclasses import asdict
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

from auth import Policy, authorizer
from brain import ULID, Embedder, HashEmbedder, Worker
from model import ModelDirError, ModelEmbedder

MAX_BODY = 100_000
LOOPBACK = ("127.0.0.1", "::1", "localhost")
ROLE = re.compile(rf"^role_{ULID}$")


def fields(body: object, *names: str) -> list:
    """The values of a JSON object that holds exactly these keys. A missing or an unknown key is a ValueError, so a caller
    built for another version of the request is answered 400 rather than half understood."""
    if not isinstance(body, dict) or set(body) != set(names):
        raise ValueError("the request's fields")
    return [body[n] for n in names]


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
                    (commit,) = fields(body, "commit")
                    if not isinstance(commit, str):
                        raise ValueError("commit")
                    worker.sync(commit)
                    return self.send(200, {"commit": worker.commit})
                if self.path == "/search":
                    scopes, query, limit, current_at, proposed, author = fields(body, "scopes", "query", "limit", "current_at", "proposed", "author")
                    if (
                        type(limit) is not int
                        or not 0 < limit <= 100
                        or not isinstance(query, str)
                        or not (current_at is None or isinstance(current_at, str))
                        or not isinstance(scopes, list)
                        or not isinstance(proposed, list)
                        or not set(proposed) <= set(scopes)
                        or not (isinstance(author, str) and ROLE.match(author))
                    ):
                        return self.send(400, {"error": "bad request"})
                    hits = worker.search(scopes, query, limit, current_at, set(proposed), author)
                    return self.send(200, {"commit": worker.commit, "hits": [asdict(h) for h in hits]})
                if self.path == "/rebuild":
                    fields(body)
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
    p.add_argument("--auth-tenant")
    p.add_argument("--auth-audience")
    p.add_argument("--auth-caller")
    p.add_argument("--no-auth", action="store_true")
    embedding = p.add_mutually_exclusive_group()
    embedding.add_argument("--model-dir")
    embedding.add_argument("--hash-embedder", type=int, metavar="DIM")
    p.add_argument("--model-sha256")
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
    if a.model_dir:
        if not a.model_sha256:
            p.error("--model-dir needs --model-sha256, its manifest.json's SHA-256 from the deploy")
        try:
            embedder: Embedder = ModelEmbedder(a.model_dir, a.model_sha256)
        except ModelDirError as e:
            p.error(f"--model-dir: {e}")
    elif a.hash_embedder:
        embedder = HashEmbedder(a.hash_embedder)
    else:
        p.error("give --model-dir <directory>, or --hash-embedder <dim> for tests and the night")
    worker = Worker(a.repo, a.index, embedder)
    worker.start()
    server = ThreadingHTTPServer((a.host, a.port), handler(worker, authorize))
    print(f"listening {server.server_address[1]}", flush=True)
    server.serve_forever()


if __name__ == "__main__":
    main(sys.argv[1:])

"""The brain worker's indexes and search (docs/spec/09-memory.md#search, build plan PR-13).

Each scope directory gets its own pair of indexes on local disk: a flat Faiss inner-product index over normalized
chunk vectors, which gives cosine similarity, and an SQLite FTS5 table of the same chunks. A search merges the two
rankings by reciprocal rank fusion and returns claims, each with its best passage. The worker reads the brain's bare
git repository read-only. It has no network egress and no database.

A search reaches an index only through Store.get(scope), for the scopes control passed it, so a vector from another
scope is never scored.
"""

from __future__ import annotations

import functools
import hashlib
import os
import re
import shutil
import sqlite3
import subprocess
import threading
import time
from collections import deque
from dataclasses import dataclass
from datetime import date, datetime, timedelta, timezone
from typing import Callable, Collection, Protocol

import faiss
import numpy as np

ULID = r"[0-7][0-9A-HJKMNP-TV-Z]{25}"
BIZ = rf"biz_{ULID}"
SCOPE = re.compile(rf"^(?:portfolio|ventures/{BIZ}|departments/(?:research|finance|compliance|platform)|roles/(?:gm|worker|research))$")
CLAIM = re.compile(rf"^(portfolio|ventures/{BIZ}|departments/[a-z]+|roles/[a-z]+)/(?:(offer|commitments|experiments|vendors|decisions)/)?[a-z0-9]+(?:-[a-z0-9]+)*\.md$")
RRF_K = 60
DEPTH = 50
# How many of a scope's latest search times its p95 is taken over.
TIMES = 10_000
MAX_WORDS = 300  # about 400 tokens


def scope_of(path: str) -> str | None:
    """The scope a claim file belongs to, or None for any other file (READMEs, library items, task scratch)."""
    m = CLAIM.match(path)
    if not m or not SCOPE.match(m.group(1)) or (m.group(2) and not m.group(1).startswith("ventures/")):
        return None
    return m.group(1)


def deadline(review_by: str) -> datetime:
    """A claim is current through its review_by day, in UTC: its deadline is the next midnight. control's deadlineOf."""
    d = date.fromisoformat(review_by)
    return datetime(d.year, d.month, d.day, tzinfo=timezone.utc) + timedelta(days=1)


def instant(at: str) -> datetime:
    return datetime.fromisoformat(at.replace("Z", "+00:00"))


def is_current(status: str, review_by: str, at: str) -> bool:
    """A prefilter with control's isCurrentClaim rule; control checks every result again with its own."""
    return status == "verified" and deadline(review_by) > instant(at)


@dataclass(frozen=True)
class ClaimText:
    path: str
    id: str
    title: str
    description: str
    status: str
    author: str
    review_by: str
    body: str


def parse_claim(path: str, text: str) -> ClaimText | None:
    m = re.match(r"^---\n(.*?)\n---\n\n(.*)$", text, re.S)
    if not m:
        return None
    fields = dict(line.split(": ", 1) for line in m.group(1).split("\n") if ": " in line)
    try:
        return ClaimText(path, fields["id"], fields["title"], fields["description"], fields["status"], fields["author"], fields["review_by"], m.group(2).strip())
    except KeyError:
        return None


@dataclass(frozen=True)
class Visible:
    """The claims of one scope that a search may score. With current_at, only claims current then. Otherwise every state,
    but a proposed claim only when the caller verifies the scope (proposed) or wrote the claim (author), so a proposal
    hidden from the caller is never a hit."""

    current_at: str | None
    proposed: bool
    author: str | None

    def where(self) -> tuple[str, tuple]:
        """An SQL condition on the claim table `k`, with its arguments."""
        if self.current_at is not None:
            return "k.status = 'verified' and k.deadline > ?", (instant(self.current_at).timestamp(),)
        if self.proposed:
            return "true", ()
        return "(k.status <> 'proposed' or k.author = ?)", (self.author,)


def chunks(body: str) -> list[str]:
    """The body split at its headings, each part cut to at most MAX_WORDS words. Each chunk is a slice of the body, so
    control can check that a passage is text of the claim."""
    sections, current = [], []
    for line in body.split("\n"):
        if line.startswith("#") and current:
            sections.append("\n".join(current))
            current = []
        current.append(line)
    sections.append("\n".join(current))
    out = []
    for s in sections:
        words = list(re.finditer(r"\S+", s))
        for i in range(0, len(words), MAX_WORDS):
            part = words[i : i + MAX_WORDS]
            out.append(s[part[0].start() : part[-1].end()])
    return out


class Embedder(Protocol):
    """The embedding port. In production the deploy-time registry binds the `embedding` tier to an open-weight model that
    runs inside this worker (owner decision O-15); no brain text leaves the system."""

    dim: int

    def embed(self, texts: list[str]) -> np.ndarray: ...


class HashEmbedder:
    """A deterministic offline embedder for tests and benchmarks: signed feature hashing of lower-cased words and word
    pairs into `dim` buckets, then L2 normalization. It models lexical overlap, not meaning."""

    def __init__(self, dim: int = 256):
        self.dim = dim

    @functools.lru_cache(maxsize=200_000)
    def _bucket(self, feature: str) -> tuple[int, float]:
        h = int.from_bytes(hashlib.blake2b(feature.encode(), digest_size=8).digest(), "little")
        return h % self.dim, 1.0 if h >> 63 else -1.0

    def embed(self, texts: list[str]) -> np.ndarray:
        out = np.zeros((len(texts), self.dim), dtype="float32")
        for row, text in enumerate(texts):
            words = re.findall(r"\w+", text.lower())
            for f in words + [a + " " + b for a, b in zip(words, words[1:])]:
                i, sign = self._bucket(f)
                out[row, i] += sign
        faiss.normalize_L2(out)
        return out


def fts_query(query: str) -> str | None:
    words = re.findall(r"\w+", query.lower())[:32]
    return " OR ".join(f'"{w}"' for w in words) if words else None


class ScopeIndex:
    """One scope's pair of indexes: vectors.faiss and index.sqlite in the scope's own directory."""

    def __init__(self, vectors: faiss.Index, db: sqlite3.Connection):
        self.vectors, self.db = vectors, db
        self.size = vectors.ntotal

    def __del__(self) -> None:  # a replaced index closes once no search holds it
        self.db.close()

    @staticmethod
    def build(where: str, claims: list[ClaimText], embedder: Embedder) -> "ScopeIndex":
        tmp = f"{where}.tmp-{os.getpid()}-{threading.get_ident()}"
        shutil.rmtree(tmp, ignore_errors=True)
        os.makedirs(tmp)
        db = sqlite3.connect(os.path.join(tmp, "index.sqlite"))
        db.executescript(
            "create table claim (n integer primary key, path text not null, id text not null, status text not null, author text not null, deadline real not null);"
            "create table chunk (n integer primary key, claim integer not null, passage text not null);"
            "create virtual table fts using fts5(text, tokenize = 'unicode61');"
        )
        texts = []
        for n, c in enumerate(claims):
            db.execute("insert into claim values (?, ?, ?, ?, ?, ?)", (n, c.path, c.id, c.status, c.author, deadline(c.review_by).timestamp()))
            for passage in chunks(c.body):
                row = len(texts)
                text = f"{c.title}\n{c.description}\n{passage}"
                db.execute("insert into chunk values (?, ?, ?)", (row, n, passage))
                db.execute("insert into fts (rowid, text) values (?, ?)", (row, text))
                texts.append(text)
        db.commit()
        db.close()
        index = faiss.IndexFlatIP(embedder.dim)
        if texts:
            index.add(embedder.embed(texts))
        with open(os.path.join(tmp, "vectors.faiss"), "wb") as f:
            f.write(faiss.serialize_index(index).tobytes())
        shutil.rmtree(where, ignore_errors=True)
        os.replace(tmp, where)
        return load_scope(where)

    def eligible(self, visible: Visible) -> np.ndarray | None:
        """The chunk numbers a search may score, or None when every chunk may be."""
        cond, args = visible.where()
        if cond == "true":
            return None
        rows = self.db.execute(f"select c.n from chunk c join claim k on k.n = c.claim where {cond}", args).fetchall()
        return None if len(rows) == self.size else np.array([r[0] for r in rows], dtype="int64")

    def vector_ranks(self, q: np.ndarray, depth: int, visible: Visible) -> list[int]:
        ok = self.eligible(visible)
        if self.size == 0 or (ok is not None and len(ok) == 0):
            return []
        params = None if ok is None else faiss.SearchParameters(sel=faiss.IDSelectorBatch(ok))
        _, ids = self.vectors.search(q, min(depth, self.size), params=params)
        return [int(i) for i in ids[0] if i >= 0]

    def keyword_ranks(self, query: str, depth: int, visible: Visible) -> list[int]:
        expr = fts_query(query)
        if expr is None:
            return []
        cond, args = visible.where()
        sql = f"select f.rowid from fts f join chunk c on c.n = f.rowid join claim k on k.n = c.claim where fts match ? and {cond} order by bm25(fts) limit ?"
        return [r[0] for r in self.db.execute(sql, (expr, *args, depth))]

    def chunk(self, n: int) -> tuple[str, str, str]:
        path, cid, passage = self.db.execute("select k.path, k.id, c.passage from chunk c join claim k on k.n = c.claim where c.n = ?", (n,)).fetchone()
        return path, cid, passage


def load_scope(where: str) -> ScopeIndex | None:
    """A scope's indexes from disk, or None when the scope has none. Files open through Python's open() and
    sqlite3.connect(), so an audit hook sees every file a load touches."""
    if not os.path.isdir(where):
        return None
    with open(os.path.join(where, "vectors.faiss"), "rb") as f:
        vectors = faiss.deserialize_index(np.frombuffer(f.read(), dtype="uint8"))
    db = sqlite3.connect(f"file:{os.path.join(where, 'index.sqlite')}?mode=ro", uri=True, check_same_thread=False)
    db.execute("select count(*) from chunk").fetchone()
    return ScopeIndex(vectors, db)


class Store:
    """The indexes on local disk, one directory per scope, reached only through get(scope). A damaged index is deleted and
    rebuilt, never repaired."""

    def __init__(self, root: str, loader: Callable[[str], ScopeIndex | None] = load_scope, rebuild: Callable[[str], ScopeIndex | None] | None = None):
        self.root, self.loader, self.rebuild = root, loader, rebuild
        self.cache: dict[str, ScopeIndex | None] = {}

    def where(self, scope: str) -> str:
        return os.path.join(self.root, scope.replace("/", "~"))

    def get(self, scope: str) -> ScopeIndex | None:
        if scope not in self.cache:
            try:
                self.cache[scope] = self.loader(self.where(scope))
            except Exception:
                shutil.rmtree(self.where(scope), ignore_errors=True)
                self.cache[scope] = self.rebuild(scope) if self.rebuild else None
        return self.cache[scope]

    def put(self, scope: str, index: ScopeIndex | None) -> None:
        self.cache[scope] = index


def fuse(rankings: list[list]) -> dict:
    """Reciprocal rank fusion: each item scores the sum of 1 / (RRF_K + rank) over the rankings that hold it."""
    scores: dict = {}
    for ranking in rankings:
        for rank, item in enumerate(ranking, start=1):
            scores[item] = scores.get(item, 0.0) + 1.0 / (RRF_K + rank)
    return scores


class Repo:
    """The brain's bare git repository, read-only."""

    def __init__(self, path: str):
        self.path = path

    def git(self, *args: str, input: bytes | None = None, ok: tuple[int, ...] = (0,)) -> subprocess.CompletedProcess:
        r = subprocess.run(["git", "-c", f"safe.directory={self.path}", "--git-dir", self.path, *args], input=input, capture_output=True)
        if r.returncode not in ok:
            raise RuntimeError(f"git {args[0]} exited {r.returncode}: {r.stderr.decode()[:300]}")
        return r

    def head(self) -> str | None:
        r = self.git("rev-parse", "--verify", "--quiet", "refs/heads/main", ok=(0, 1))
        return r.stdout.decode().strip() if r.returncode == 0 else None

    def files(self, commit: str) -> dict[str, str]:
        out = {}
        for entry in self.git("ls-tree", "-r", "-z", "--full-tree", commit).stdout.decode().split("\0"):
            if entry:
                meta, path = entry.split("\t", 1)
                out[path] = meta.split(" ")[2]
        return out

    def blobs(self, ids: list[str]) -> dict[str, str]:
        if not ids:
            return {}
        raw = self.git("cat-file", "--batch", input=("\n".join(ids) + "\n").encode()).stdout
        out, at = {}, 0
        for blob in ids:
            nl = raw.index(b"\n", at)
            size = int(raw[at:nl].split(b" ")[2])
            out[blob] = raw[nl + 1 : nl + 1 + size].decode()
            at = nl + 1 + size + 1
        return out

    def changed(self, old: str, new: str) -> list[str]:
        return [p for p in self.git("diff-tree", "-r", "--name-only", "-z", old, new).stdout.decode().split("\0") if p]

    def claims(self, commit: str, scopes: set[str] | None = None) -> dict[str, list[ClaimText]]:
        """The commit's claims by scope, for every scope or only the given ones."""
        files = {p: b for p, b in self.files(commit).items() if (s := scope_of(p)) and (scopes is None or s in scopes)}
        text = self.blobs(list(files.values()))
        out: dict[str, list[ClaimText]] = {}
        for path, blob in sorted(files.items()):
            c = parse_claim(path, text[blob])
            if c:
                out.setdefault(scope_of(path), []).append(c)
        return out


@dataclass(frozen=True)
class Hit:
    claim: str
    path: str
    scope: str
    passage: str
    score: float


class Worker:
    def __init__(self, repo: str, index_root: str, embedder: Embedder, loader: Callable[[str], ScopeIndex | None] = load_scope):
        self.repo, self.embedder = Repo(repo), embedder
        self.store = Store(index_root, loader, self._rebuild_scope)
        self.commit: str | None = None
        self.lock = threading.Lock()
        # Each scope's search times since the last full rebuild, in milliseconds, for its p95 (G-47).
        self.took: dict[str, deque[float]] = {}

    def start(self) -> dict:
        """Deletes the index directory and rebuilds every scope at the head, as the worker does each time it starts."""
        shutil.rmtree(self.store.root, ignore_errors=True)
        os.makedirs(self.store.root)
        return self.rebuild()

    def _build(self, scope: str, claims: list[ClaimText]) -> ScopeIndex:
        index = ScopeIndex.build(self.store.where(scope), claims, self.embedder)
        self.store.put(scope, index)
        return index

    def _rebuild_scope(self, scope: str) -> ScopeIndex | None:
        commit = self.commit or self.repo.head()
        return self._build(scope, self.repo.claims(commit, {scope}).get(scope, [])) if commit else None

    def rebuild(self) -> dict:
        """The nightly full rebuild: every scope at the head, with its chunk count, its build seconds, and the p95 of its
        search times since the last rebuild, null when nothing searched it."""
        with self.lock:
            head = self.repo.head()
            took, self.took = self.took, {}
            stats = {}
            for scope, claims in (self.repo.claims(head) if head else {}).items():
                t = time.monotonic()
                stats[scope] = {"chunks": self._build(scope, claims).size, "seconds": round(time.monotonic() - t, 3)}
                ms = list(took.get(scope, ()))
                stats[scope]["p95_ms"] = round(float(np.percentile(ms, 95)), 3) if ms else None
            self.commit = head
            return {"commit": head, "scopes": stats}

    def sync(self, commit: str) -> None:
        """Indexes the repository up to `commit`: each scope with a file changed since the last indexed commit."""
        with self.lock:
            if commit == self.commit:
                return
            if self.commit is None:
                scopes = None
            else:
                scopes = {s for p in self.repo.changed(self.commit, commit) if (s := scope_of(p))}
            for scope, claims in self.repo.claims(commit, scopes).items():
                self._build(scope, claims)
            self.commit = commit

    def search(self, scopes: list[str], query: str, limit: int, current_at: str | None, proposed: Collection[str] = (), author: str | None = None) -> list[Hit]:
        """Claims of these scopes only, best first, each with its best passage. current_at set: only claims current then.
        A proposed claim only from a scope in `proposed`, which the caller verifies, or one whose author is `author`."""
        if not all(isinstance(s, str) and SCOPE.match(s) for s in scopes):
            raise ValueError("every scope names a brain scope")
        q = self.embedder.embed([query])
        rankings, owners = [], {}
        for scope in dict.fromkeys(scopes):
            index = self.store.get(scope)
            if index is None:
                continue
            visible = Visible(current_at, scope in proposed, author)
            t = time.monotonic()
            for ranks in (index.vector_ranks(q, DEPTH, visible), index.keyword_ranks(query, DEPTH, visible)):
                rankings.append([(scope, n) for n in ranks])
            self.took.setdefault(scope, deque(maxlen=TIMES)).append((time.monotonic() - t) * 1000)
            owners[scope] = index
        best: dict[str, Hit] = {}
        for (scope, n), score in fuse(rankings).items():
            path, cid, passage = owners[scope].chunk(n)
            if path not in best or score > best[path].score:
                best[path] = Hit(cid, path, scope, passage, score)
        return sorted(best.values(), key=lambda h: (-h.score, h.path))[:limit]

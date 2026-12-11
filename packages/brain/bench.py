"""The brain worker's benchmarks (build plan PR-13, Perf).

    python packages/brain/bench.py flat [--chunks 10000] [--queries 1000]
    python packages/brain/bench.py ivf [--chunks 200000] [--dim 384] [--nlist 1024] [--queries 1000]

flat: search latency through Worker.search (both indexes, fusion, grouping into claims, the current-retrieval filter)
on one synthetic scope with a flat Faiss index. Claim text is drawn from a Zipf vocabulary and embedded with the
deterministic HashEmbedder, so the keyword and vector paths both do real work.

ivf: on a synthetic scope of normalized vectors drawn from a mixture of clusters, trains IVF centroids twice, with
e-means (faiss.contrib.e_means, shipped in Faiss 1.16.0) and with Faiss's standard k-means, and reports each one's
training time and its recall at 10 against the exact flat index. Vectors are drawn directly, not embedded: the
question is how well each centroid set partitions an embedding-like distribution, and the hash embedder's vectors are
not one.
"""

from __future__ import annotations

import argparse
import json
import os
import sys
import tempfile
import time

import faiss
import numpy as np

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from brain import ClaimText, HashEmbedder, ScopeIndex, Worker  # noqa: E402

SCOPE = "ventures/biz_01JFAAAAAAAAAAAAAAAAAAAAAA"
AT = "2026-12-10T12:00:00.000Z"
AUTHOR = "role_01JFAAAAAAAAAAAAAAAAAAAAAA"


def load() -> dict:
    one, five, fifteen = os.getloadavg()
    return {"1m": round(one, 2), "5m": round(five, 2), "15m": round(fifteen, 2), "cpus": os.cpu_count()}


def percentiles(ms: list[float]) -> dict:
    a = np.array(ms)
    return {"p50_ms": round(float(np.percentile(a, 50)), 2), "p95_ms": round(float(np.percentile(a, 95)), 2), "max_ms": round(float(a.max()), 2), "n": len(ms)}


def flat(chunks: int, queries: int) -> dict:
    rng = np.random.default_rng(7)
    vocab = [f"w{i:x}" for i in range(5000)]
    p = 1 / np.arange(1, len(vocab) + 1)
    p /= p.sum()
    words = lambda n: " ".join(rng.choice(vocab, size=n, p=p))  # noqa: E731
    claims, per = [], 4
    for n in range(chunks // per):
        r = rng.random()
        status, review_by = ("verified", "2027-05-01") if r < 0.8 else ("verified", "2026-11-01") if r < 0.9 else (str(rng.choice(["proposed", "contested", "withdrawn"])), "2027-05-01")
        body = "\n\n".join(f"# Part {i}\n\n{words(70)}" for i in range(per))
        claims.append(ClaimText(f"{SCOPE}/offer/c{n}.md", f"clm_01JF{n:022d}", words(6), words(12), status, AUTHOR, review_by, body))
    with tempfile.TemporaryDirectory() as tmp:
        worker = Worker(os.path.join(tmp, "none.git"), os.path.join(tmp, "index"), HashEmbedder(256))
        os.makedirs(worker.store.root)
        t = time.perf_counter()
        index = ScopeIndex.build(worker.store.where(SCOPE), claims, worker.embedder)
        built = time.perf_counter() - t
        worker.store.put(SCOPE, index)
        asks = [" ".join(rng.choice(claims[int(rng.integers(len(claims)))].body.split()[3:], size=5)) for _ in range(queries + 50)]
        before = load()
        ms, empty = [], 0
        for i, q in enumerate(asks):
            t = time.perf_counter()
            hits = worker.search([SCOPE], q, 10, AT)
            if i >= 50:
                ms.append((time.perf_counter() - t) * 1000)
                empty += not hits
        return {"chunks": index.size, "claims": len(claims), "build_s": round(built, 2), "queries": queries, "empty_results": empty, **percentiles(ms), "load_before": before, "load_after": load()}


def mixture(rng: np.random.Generator, n: int, d: int, centers: np.ndarray, weights: np.ndarray) -> np.ndarray:
    which = rng.choice(len(centers), size=n, p=weights)
    x = centers[which] + rng.normal(scale=0.6 / np.sqrt(d), size=(n, d)).astype("float32") * rng.uniform(0.5, 2.0, size=(n, 1)).astype("float32")
    x = x.astype("float32")
    faiss.normalize_L2(x)
    return x


def ivf(chunks: int, d: int, nlist: int, queries: int) -> dict:
    from faiss.contrib.e_means import NumpyEmeans

    rng = np.random.default_rng(11)
    centers = rng.normal(size=(2000, d)).astype("float32")
    faiss.normalize_L2(centers)
    weights = rng.dirichlet(np.full(len(centers), 0.5))
    xb = mixture(rng, chunks, d, centers, weights)
    xq = mixture(rng, queries, d, centers, weights)
    exact = faiss.IndexFlatIP(d)
    exact.add(xb)
    _, truth = exact.search(xq, 10)

    def trained_kmeans() -> np.ndarray:
        km = faiss.Kmeans(d, nlist, niter=20, spherical=True, seed=1234)
        km.train(xb)
        return km.centroids

    def trained_emeans() -> np.ndarray:
        centroids, _ = NumpyEmeans(d, nlist, spherical=True, seed=1234).train(xb)
        return np.ascontiguousarray(centroids, dtype="float32")

    out = {"chunks": chunks, "dim": d, "nlist": nlist, "queries": queries, "faiss": faiss.__version__, "load_before": load(), "methods": {}}
    for name, train in (("e-means", trained_emeans), ("k-means", trained_kmeans)):
        t = time.perf_counter()
        centroids = train()
        seconds = time.perf_counter() - t
        quantizer = faiss.IndexFlatIP(d)
        quantizer.add(centroids)
        index = faiss.IndexIVFFlat(quantizer, d, nlist, faiss.METRIC_INNER_PRODUCT)
        index.train(xb)  # the quantizer already holds nlist centroids, so this trains nothing
        index.add(xb)
        recall = {}
        for nprobe in (8, 16, 32):
            index.nprobe = nprobe
            _, found = index.search(xq, 10)
            recall[f"nprobe_{nprobe}"] = round(float(np.mean([len(set(a) & set(b)) / 10 for a, b in zip(found, truth)])), 4)
        out["methods"][name] = {"train_s": round(seconds, 2), "recall_at_10": recall}
    out["load_after"] = load()
    return out


def main(argv: list[str]) -> None:
    p = argparse.ArgumentParser()
    p.add_argument("mode", choices=["flat", "ivf"])
    p.add_argument("--chunks", type=int)
    p.add_argument("--queries", type=int, default=1000)
    p.add_argument("--dim", type=int, default=384)
    p.add_argument("--nlist", type=int, default=1024)
    a = p.parse_args(argv)
    result = flat(a.chunks or 10_000, a.queries) if a.mode == "flat" else ivf(a.chunks or 200_000, a.dim, a.nlist, a.queries)
    print(json.dumps(result, indent=2))


if __name__ == "__main__":
    main(sys.argv[1:])

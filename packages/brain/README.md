# The brain worker

The `brain` process of the [architecture](../../docs/spec/02-architecture.md): a Python worker that builds and searches the brain's indexes, as [search](../../docs/spec/09-memory.md#search) describes. It reads the brain's bare git repository read-only, keeps its indexes on local disk, and answers only control: each request needs an Entra ID token from control's managed identity, which `auth.py` checks. Its only outbound call fetches Entra ID's public signing keys, and it has no database access. control decides which scopes a caller may read and checks every result again; see [the publisher](../control/brain/README.md).

| File | Holds |
|---|---|
| `brain.py` | the repository reader, chunking, the embedding port, one scope's index pair, the store, reciprocal rank fusion, and `Worker` |
| `server.py` | the HTTP interface: `POST /sync`, `POST /search`, `POST /rebuild`, `GET /health`, each answered 401 without control's token. A body with a field missing or an unknown one is answered 400, so a control built for another version of the request fails rather than is half understood. `--no-auth` is for tests and binds only to loopback. |
| `auth.py` | the caller check: an RS256 Entra ID v2.0 token signed by one of the tenant's keys, for the worker's client id, app-only, whose `oid` is control's managed identity, inside its lifetime with five minutes of skew. It fetches the tenant's keys at start, again once they are a day old, at most every 30 seconds while that fails, and for an unknown kid at most every five minutes. So a token signed with a key Entra ID has just rotated in is answered 401 until the next fetch, up to 300 seconds after the last one, and a worker started while the keys URL is down serves anyway, answering 401 to every token until a fetch, at most every 30 seconds, succeeds. One fetch runs at a time, and no other request waits on it. Only the `Bearer` scheme is read. Standard library only. |
| `auth.vectors.json` | a signature OpenSSL made, which `auth.py` must accept, so its verifier agrees with another implementation |
| `bench.py` | the flat-index latency benchmark and the IVF training benchmark |
| `test_brain.py`, `test_auth.py` | the worker's tests |
| `current.vectors.json` | current-retrieval cases that this worker and control must agree on |
| `requirements.txt` | Faiss 1.16.0, NumPy and packaging, exact versions with their wheel hashes |

## How it works

- Each scope (`portfolio`, `ventures/biz_<id>`, `departments/<department>`, `roles/<role>`) gets its own directory under the index root, holding `vectors.faiss`, a flat inner-product index over normalized vectors, and `index.sqlite`, with the FTS5 table, the chunks and each claim's status, author and review deadline. Task scratch and library items are not indexed.
- A claim's body is split at its headings into chunks of at most 300 words, about 400 tokens. Each chunk's indexed text carries the claim's title and description.
- A search takes the scopes control passed, and reaches each index only through `Store.get(scope)`. It ranks chunks in both indexes, merges them by reciprocal rank fusion (k = 60), and returns claims, each with its best passage. A passage is a slice of the claim's body, never rewritten, because control drops one that is not. With `current_at` set, both indexes score only chunks of claims that are verified and in date. Without it they score every state, but a proposed claim only from a scope in `proposed`, the scopes the caller verifies, or by `author`, the caller, so a proposal hidden from the caller is never a hit.
- On start the worker deletes its index root and builds every scope at the head. `sync(commit)` rebuilds each scope with a file changed since the last indexed commit. A scope whose files fail to load is deleted and rebuilt, never repaired.

## The embedding port

`Embedder` takes texts and returns normalized vectors. In production the deploy-time registry binds the `embedding` tier to an open-weight model that runs inside this worker, so no brain text leaves the system (owner decision O-15). The retrieval evaluation picks the model, and binding it is an operator step. The tests and the benchmarks use `HashEmbedder`, a deterministic signed feature hash of words and word pairs into 256 dimensions. It needs no download and models word overlap, not meaning, so its recall says nothing about a real model's.

## Run the tests

```sh
python3 -m venv .venv && .venv/bin/pip install --require-hashes -r packages/brain/requirements.txt
PYTHONDONTWRITEBYTECODE=1 .venv/bin/python -m unittest discover -s packages/brain -p 'test_*.py'
BRAIN_PYTHON=.venv/bin/python DATABASE_URL=postgresql://postgres@localhost:5432/office pnpm --filter @theoffice/control-brain test:db
```

CI's workspace job has no Faiss, so `pnpm test` does not run these. CI's `brain` job runs the first two commands on Python 3.13. The third command runs control's database tests against this worker in place of the fake, started with `--no-auth` on loopback and with no bytecode cache. `__pycache__/` is in `.gitignore` for any other run.

## Benchmarks

```sh
.venv/bin/python packages/brain/bench.py flat                 # 10,000 chunks, 1,000 searches
nice -n 10 .venv/bin/python packages/brain/bench.py ivf       # 200,000 chunks, e-means against k-means
```

e-means ships in Faiss 1.16.0 as `faiss.contrib.e_means.NumpyEmeans`, not as an option of `faiss.Kmeans`. The benchmark runs it at its default of 5 epochs (`nepochs`) and k-means at 20 iterations (`niter`), so its training time is not a like-for-like count of passes. The results and the machine they ran on are in [the brain](../../docs/spec/09-memory.md#search).

## Not here yet

- A scope whose last claim a removal commit takes off keeps its old index. `sync` rebuilds only the scopes that `repo.claims` returns, and it returns no entry for a scope with no files left, so a search of that scope still finds the removed claim until the worker restarts.

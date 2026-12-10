# ADR 0002: Keep the brain as Markdown files, searched with Faiss

Status: accepted, 29 November 2026. Supersedes the memory storage design in the first version of [memory](../09-memory.md) and the "separate vector database" row in [ADR 0001](0001-postgres-modular-monolith.md).

## Context

The first version of the spec stored memory claims as Postgres rows, searched with `pgvector`. The owner asked for the brain as a directory tree of Markdown files with vector search, and pointed to Meta's recent open-source work on vector search.

That work is e-means, from FAIR at Meta and École des Ponts. It replaces Lloyd's k-means for training the centroids of an IVF vector index. It shipped in Faiss 1.16.0 on 9 November 2026, per the Faiss changelog. Secondary coverage of the paper reports that IVF indexes built from e-means centroids reach higher recall at the same training time. The review session did not read the paper itself.

## Options

| | A: rows in Postgres with `pgvector` | B: Markdown files in git, searched with Faiss |
|---|---|---|
| Source of truth | claim rows | one Markdown file per claim, with YAML frontmatter |
| History | an audit table | git history, one commit per change |
| Who can read it | queries only | agents browse the directory tree, people read it in any editor, and search finds what browsing misses |
| Access control | row-level security | one directory per scope, one index per scope, path checked again on read |
| Search | `pgvector` inside the database | Faiss vector index plus SQLite FTS5 keyword index, in a separate `brain` worker |
| Transactions | a claim and its decision commit together | two writes: the file commit, then the event. A replay reconciles them. |
| Processes | four | five. The `brain` worker is Python, because Faiss is C++ with Python bindings. |

## Decision

Use option B. A file tree is what the owner asked for. It is also the shape agents already handle well: read an index, open the files that bear on the task. Git gives a reviewable history of every change to what the company believes.

Use Faiss from the first release, so the index library never changes:

- At launch, each scope gets an exact flat index. At a few thousand chunks, exact search returns perfect recall in milliseconds, and no approximate index can beat it.
- A scope moves to an IVF index when its flat index passes 100,000 chunks, or when its p95 search latency passes 200 milliseconds. Its centroids are trained with e-means. The move ships only if recall at 10 on the scope's fixed question set stays within one point of the flat index.

## Consequences

- `control`'s brain publisher is the only writer of the brain. One writer makes the git history linear and keeps the separation-of-duties checks in one place.
- The publisher commits the file first and records the event second. The commit message carries the event id, so a crash between the two is found and finished by replaying the git log against the event table.
- The search index is derived data. The `brain` worker can delete and rebuild it from the files at any time. It keeps the index on its local disk, because SQLite files must not sit on a network share, and rebuilds it when it starts.
- The `brain` worker has no database access. Its only network egress fetches Entra ID's public signing keys, so it can check that each request comes from `control`'s managed identity (amended 10 December 2026, in build plan PR-13). It reads the brain read-only and writes only its index directory.

## Exit criteria

Revisit this decision when the brain needs more than one writer, or when a full nightly rebuild of the largest scope takes longer than one hour.

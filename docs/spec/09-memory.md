# The brain

The brain is the company's shared memory. It is a directory tree of Markdown files, one claim per file, with a search index built from those files. It holds sourced knowledge, never authority. A retrieved claim can inform a decision, but it cannot approve one. [ADR 0002](adr/0002-markdown-brain-with-faiss.md) records why the brain is files.

## Layout

Each legal entity has one brain:

```
brain/
	portfolio/            thesis, comparable unit economics, allocation decisions, published lessons
	departments/
		research/         research evidence
		finance/          accounting procedures
		compliance/       playbooks and specialist opinions
		platform/         hosting runbooks and change-plan lessons
	roles/
		gm/               methods and evaluations for the GM role
		worker/
		research/
	ventures/
		biz_<id>/
			offer/
			commitments/
			experiments/
			vendors/
			decisions/
	library/
		<kind>/<slug>/     reusable items: legal templates, brand kits, designs, code, infra plans, vendor packets, support answers
	tasks/
		task_<id>/        scratch notes, deleted 7 days after the task closes
```

Each directory has a `README.md` that `control` generates. It lists each claim in the directory with its title and one-line description. An agent starts from the `README.md` files and opens the claims that bear on its task. It searches when browsing is not enough.

## Scopes

A scope is a directory. Access follows the directory.

| Directory | Published by | Read by |
|---|---|---|
| `tasks/task_<id>/` | the assigned role | that role and its supervisor |
| `roles/<role>/` | designated reviewers | members of the role |
| `ventures/biz_<id>/` | the GM, verified by a reviewer | roles of that business and their supervisors |
| `departments/<department>/` | department reviewers | department members and authorized case participants |
| `library/<kind>/` | the item's author, approved by a reviewer of its kind, as the [company library](19-company-library.md) says | every role |
| `ventures/biz_<id>/library/` | the same, for an item scoped to one business | roles of that business and their supervisors |
| `portfolio/` | the CEO, verified by the independent reviewer | the CEO, directors within their mandate, and the owner |

A lesson crosses business boundaries only as a published, redacted claim in `portfolio/`. Raw customer records, mail and case files stay in their source systems. Financial facts come from the ledger, and current obligations come from the compliance case register.

## A claim file

```markdown
---
id: clm_01JDXK8V9Q2T7M4R6N3P5W0YZB
title: Refund requests cluster in the first 48 hours
description: Most refund requests for the digest arrive within two days of the first charge.
scope: ventures/biz_01JDXK2A
status: verified
data_class: business_internal
owner: role_01JDXK3B
author: role_01JDXK4C
verifier: role_01JDXK5D
source: evt_01JDXK6E
observed_at: 2026-12-03
confidence: medium
jurisdiction: null
verified_at: 2026-12-04
review_by: 2027-06-02
supersedes: null
cited_by: [dec_01JDXK7F]
---

Nine of eleven refund requests in the first cohort arrived within 48 hours of the first charge.
See [the refund window decision](../decisions/refund-window.md).
```

- One claim per file. The file name is a short kebab-case slug, and it never changes after the claim is published, because other claims link to it.
- The claim's lifecycle state lives in `status`. The states and their transitions are in the [domain model](03-domain-model.md#memory-claim-lifecycle).
- A superseded or withdrawn claim stays in place with its new status. The brain deletes nothing, except task scratch at expiry and what the retention schedule or a legal duty requires.

## Writing

- Only `control`'s brain publisher writes the brain. Agents call `propose_claim`, and reviewers verify through `control`. The author can never be the verifier.
- Each write is one git commit. Its message names the event id and the actor, so the git history is the brain's audit trail.
- Before each commit, a deterministic scan refuses a file that holds an email address, a phone number, a card-like number or a key-like string. Customer personal data and secrets never enter the brain.
- Inbound documents and mail enter as untrusted evidence. Only the publishing workflow turns evidence into a verified claim.

## Storage

- The brain is a git repository on an Azure Files share. `control` mounts it read-write, the `brain` worker mounts it read-only, and no other process mounts it.
- A nightly job writes a git bundle to versioned Blob storage. The restore drill in [security](07-security.md#backups-restore-and-replay) restores the brain with the database.

## Search

The `brain` worker is a Python process that builds and searches the indexes. It has no network egress and no database access.

- Each scope directory gets its own pair of indexes. Task scratch is not indexed.
- A file is split at its headings into chunks of at most about 400 tokens. Each chunk carries its file's title and description.
- A Faiss vector index holds the chunk embeddings, and a SQLite FTS5 index holds the chunk text for keyword search. Results from the two merge by reciprocal rank fusion. A search returns claims, each with its best matching passage, not loose chunks.
- An open-weight embedding model runs inside the `brain` worker, so brain text never leaves the system. The retrieval evaluation picks the model. Whether brain text may go to a hosted embedding service instead is owner decision O-15 in the [charter](01-charter.md#owner-decisions).
- At launch every scope uses an exact flat Faiss index over normalized vectors, which gives cosine similarity. A scope moves to an IVF index when its flat index passes 100,000 chunks, or when its p95 search latency passes 200 milliseconds. Its IVF centroids are trained with e-means, the k-means replacement from Meta's FAIR lab that shipped in Faiss 1.16.0. The move ships only if recall at 10 on the scope's fixed question set stays within one point of the flat index.
- The index is derived. The worker updates it after each commit and rebuilds it in full each night. A damaged index is deleted and rebuilt, never repaired.
- The indexes live on the worker's local disk, never on the Azure Files share. SQLite's documentation warns that network filesystems break its locking, and the FTS5 index is an SQLite file. The worker rebuilds every index when it starts.

## Enforcement

- A search names the scopes it wants. `control` checks that the caller may read each one, and passes only those scope directories to the worker.
- The worker searches only the indexes of those scopes, so a vector from another scope is never scored. A vector match grants no access.
- Reading a file checks its path against the caller's scopes again.
- Current retrieval returns only claims whose `status` is `verified` and whose `review_by` date has not passed. Historical review can read every state.
- Library items under `library/` and `ventures/biz_<id>/library/` are not claims. The publisher parses them as items, and an item is current when it is `approved`. A search for adapting also returns `deprecated` items. See the [company library](19-company-library.md#reuse-before-you-create).

## Review windows

| Claim kind | Review deadline |
|---|---|
| Prices, provider capabilities, model availability | 30 days, or at once on a provider notice |
| Law, sanctions lists, provider terms | rechecked at each transaction that depends on them, whatever the calendar says |
| Other claims | 180 days |

A weekly job samples the most-retrieved claims for re-verification. A monthly job sweeps for contradictions and stale links. On a contradiction, the claim moves to `contested`, and `control` lists the decisions that cite it, assigns revalidation and notifies the affected GMs.

## Measuring the brain

- recall at 10 and retrieval errors on a fixed set of business questions per scope, run weekly
- sampled citation accuracy
- index size and p95 search latency per scope, which drive the move to IVF
- how often an expired or contested claim influenced an action. The target is zero, and each case opens a review.

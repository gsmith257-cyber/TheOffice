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

Each directory has a `README.md` that `control` generates. It lists each current claim in the directory with its title and one-line description. `control` renders it again when an agent browses, so a claim past its `review_by` day drops out before the daily job marks it expired. An agent starts from the `README.md` files and opens the claims that bear on its task. It searches when browsing is not enough.

## Scopes

A scope is a directory. Access follows the directory.

| Directory | Published by | Read by |
|---|---|---|
| `tasks/task_<id>/` | the assigned role | that role and its supervisor |
| `roles/<role>/` | members of the role, verified by their supervisors | members of the role and their supervisors. A GM supervises only its own business's workers, so it reads a `roles/worker/` claim, by its path, only when one of them wrote it. |
| `ventures/biz_<id>/` | the GM and the business's other roles, verified by its director or the CEO | roles of that business and their supervisors |
| `departments/<department>/` | the department's lead and its staff, verified by the lead or the CEO. At launch every department's staff may propose here. | the department's lead, its staff and the CEO. At launch "its staff" is every worker that holds no business, in any department, and case participants get no read. Narrowing both to the department's own members needs a department on each role, which no build plan entry adds yet. |
| `library/<kind>/` | the item's author, approved by a reviewer of its kind, as the [company library](19-company-library.md) says | every role |
| `ventures/biz_<id>/library/` | the same, for an item scoped to one business | roles of that business and their supervisors |
| `portfolio/` | the CEO or a director, verified by the independent reviewer | the CEO, directors within their mandate, the owner, and the independent reviewer |

A lesson crosses business boundaries only as a published, redacted claim in `portfolio/`. Raw customer records, mail and case files stay in their source systems. Financial facts come from the ledger, and current obligations come from the compliance case register.

## A claim file

```markdown
---
id: clm_01JDXK8V9Q2T7M4R6N3P5W0YZB
title: Refund requests cluster in the first 48 hours
description: Most refund requests for the digest arrive within two days of the first charge.
kind: other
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
---

Nine of eleven refund requests in the first cohort arrived within 48 hours of the first charge.
See [the refund window decision](../decisions/refund-window.md).
```

- One claim per file. The file name is a short kebab-case slug, and it never changes after the claim is published, because other claims link to it.
- `kind` names the claim's row in the review windows below: `price`, `provider_capability`, `model_availability`, `law`, `sanctions`, `provider_terms` or `other`. `data_class` is `public` or `business_internal`. Dates are `YYYY-MM-DD`.
- The file does not list the decisions that cite the claim. `control` computes them from the `decision_citation` table (G-29).
- The claim's lifecycle state lives in `status`. The states and their transitions are in the [domain model](03-domain-model.md#memory-claim-lifecycle).
- A superseded or withdrawn claim stays in place with its new status. The brain deletes nothing, except task scratch at expiry, what the retention schedule or a legal duty requires, and a tool call's proposal whose call did not commit, which was never recorded ([writing](#writing)).

## Writing

- Only `control`'s brain publisher writes the brain. Agents call `propose_claim` with a claim's draft fields, the publisher adds its id, status and author, and reviewers verify through `control`. The author can never be the verifier. A proposal's commit and its event, and a reviewer's move and its event, land inside the tool call's own transaction, after its `agent.tool_called` row ([G-70](15-gates.md)). That transaction takes the chain heads before the branch moves and holds them until it ends, and the commit's message says it is a call's (`Call: yes`). Only that transaction appends the claim's event. When it does not commit, the proposal comes off the branch, and a moved claim gets back the text it had: the branch moves back to where the write found it, or, when another write has landed on top, a removal commit (`brain: undo <commit>`) takes the claim's file off, or puts its earlier text back, and renders its folders' `README.md` again, as of the call's time. If `control` stops before either, the replay below removes the write. Either way the write gets no event and the call no row. A call whose `COMMIT` fails cannot tell whether it landed, as when the connection drops before the answer comes: `control` then waits for the chain heads and takes the claim off only if its event is missing, and leaves the claim to the replay if it cannot read that.
- Each write is one git commit. Its message names the event id and the actor, so the git history is the brain's audit trail. A commit lands only if the branch is still where the write read it. A write that loses that race to another `control` instance runs once more on the new head, and a second loss is refused as `conflict`. A branch lock held for over a minute is a writer that died mid-move, or one that stalled there and may still finish: writes are refused as `locked` until an operator stops every `control` replica and clears it, as [`infra/brain`](../../infra/brain/README.md) says. `control` appends the event after the commit lands. A commit whose event is missing, because `control` stopped between the two, is found by the replay, which appends that event with the id the message names. A call's proposal is the exception: the replay never appends its event. It takes the chain heads, so the call's transaction has ended, and removes a proposal whose event is still missing. It passes over a proposal that a removal commit names. The audit job purges the general chain after `audit.general_retention_days` ([17](17-audit-and-transcripts.md#two-chains-two-retentions)), so a missing event can also be a purged one. Once that chain is purged, the replay leaves as it is every commit dated no more than a day after the oldest general event still kept: it appends no event or alert for it and removes no claim. The day covers any gap between `control`'s clock, which dates a commit, and the database's, which dates an event. The replay reads that oldest event and the events it checks in one snapshot, so a purge that commits while it runs is either covered by the horizon or not yet seen. The policy check holds `audit.general_retention_days` to at least 7, since with a retention of a day or less the replay would pass over every commit. A commit whose message does not parse into one write, or names an event id that another commit owns, is skipped with one `brain.commit_malformed` event, and the replay goes on. The first commit, which lays out the folders, a library card's commit and a removal commit carry no write. The replay runs when `control` opens the brain.
- Before each commit, a deterministic scan refuses a file, a file name or a commit message that holds an email address, a phone number, a card-like number or a key-like string. Customer personal data and secrets never enter the brain. A removal commit is not scanned, because it adds no text a scanned commit did not carry: its message is fixed and names only a commit id, it deletes one file, and its `README.md` files list only the titles, descriptions and paths of claims whose own commits passed the scan. A scan could only refuse it, since a commit id can read as a card-like number, and so leave the claim of a call that did not commit on the branch.
- Inbound documents and mail enter as untrusted evidence. Only the publishing workflow turns evidence into a verified claim.

## Storage

- The brain is a git repository on an Azure Files share. `control` mounts it read-write, the `brain` worker mounts it read-only, and no other process mounts it.
- The bound embedding model lives on a second share, `models`, on the same storage account. Only the `brain` worker mounts it, read-only at `/models`, and no process mounts it read-write: the operator uploads the model's folder. The worker reads the folder named by the infra parameter `embeddingModel` ([search](#search)).
- The storage account accepts no shared key. Every mount uses the Container Apps environment's managed identity over SMB, so the account has Managed Identity for SMB on. Its public endpoint admits only the environment's subnet.
- A nightly job writes a git bundle to versioned Blob storage. The restore drill in [security](07-security.md#backups-restore-and-replay) restores the brain with the database. `BRAIN_BUNDLES` names the container's URL, where control's managed identity writes each bundle once, or a directory in development and the rehearsal. `control` runs the brain's cycles only when `BRAIN_DIR`, `BRAIN_WORKER_URL` and `BRAIN_BUNDLES` are all set. The operator restores a bundle with `packages/control/loop/restore-brain.ts`, which writes only into a new or empty folder.

## Search

The `brain` worker is a Python process that builds and searches the indexes. It has no database access, and its only outbound call fetches Entra ID's public signing keys.

- Each scope directory gets its own pair of indexes. Task scratch is not indexed.
- A file is split at its headings into chunks of at most about 400 tokens. Each chunk carries its file's title and description.
- A Faiss vector index holds the chunk embeddings, and a SQLite FTS5 index holds the chunk text for keyword search. Results from the two merge by reciprocal rank fusion. A search returns claims, each with its best matching passage, not loose chunks.
- An open-weight embedding model runs inside the `brain` worker, so brain text never leaves the system. The retrieval evaluation picks the model, and the operator binds it. Whether brain text may go to a hosted embedding service instead is owner decision O-15 in the [charter](01-charter.md#owner-decisions).
- The worker's image holds no model. The operator mounts the model's directory read-only and names it with the worker's `--model-dir` flag. The directory holds `manifest.json` and exactly the files it lists. The manifest gives the model's name, its vector width, its pooling (mean or the first token), its token limit, and its normalization, which is always L2. It maps each file to its SHA-256, the ONNX model and its tokenizer among them.
- `--model-dir` needs `--model-sha256`, the SHA-256 of the directory's `manifest.json`. The deploy passes it from the infra parameter `embeddingModelSha256`, which the operator sets from the deploy-time registry's binding. Before it reads any of the manifest's fields, the worker hashes `manifest.json` and refuses to start, naming it, when that SHA-256 differs. So whoever can write the model's share cannot replace the manifest and its files together.
- Then, before the worker starts, it hashes every listed file. It refuses to start, naming the file, when a file is missing, when a file's SHA-256 differs from the manifest's, when the directory holds a file the manifest does not list, or when the model's vectors are not the manifest's width. With no `--model-dir` it refuses to start too. Its `--hash-embedder` flag, a feature hash of words with no model, is for the tests and the nightly rehearsal only. The [worker's README](../../packages/brain/README.md#the-embedding-port) gives the manifest's format.
- The operator writes the manifest with `python packages/brain/model.py --write-manifest <dir> --model <name> --dim <n> --pooling mean|cls --max-tokens <n>`, on their own machine before the upload (L117 D-2 a). It lists every file in the folder with its SHA-256, writes `manifest.json`, and then runs the worker's own start checks on it offline: the files, the model's inputs, its first output's shape and its width. It prints `embeddingModelSha256=<hex>`, the SHA-256 that `--model-sha256` and the binding take. A check that fails removes the manifest and names the check, so a model the worker would refuse fails before the upload.
- At launch every scope uses an exact flat Faiss index over normalized vectors, which gives cosine similarity. A scope moves to an IVF index when its flat index passes 100,000 chunks, or when its p95 search latency passes 200 milliseconds. Its IVF centroids are trained with e-means, the k-means replacement from Meta's FAIR lab that ships in Faiss 1.16.0 as `faiss.contrib.e_means`. On 10 December 2026, on 4 shared CPUs at a load average near 7, `packages/brain/bench.py` measured both thresholds' ground. A flat scope of 10,000 chunks answered 1,000 searches at a p95 of 19 milliseconds. On 200,000 synthetic 384-dimension vectors, e-means trained 1,024 centroids in 17.5 seconds at its default of 5 epochs, and k-means in 57.6 at 20 iterations, and recall at 10 against the flat index was 0.999 for both at 8, 16 and 32 probes. The synthetic vectors are clustered by construction, so that recall is an upper bound. The move ships only if recall at 10 on the scope's fixed question set stays within one point of the flat index.
- The index is derived. The worker updates it after each commit and rebuilds it in full each night, and `control` records each scope's chunk count, build time and p95 search time from the rebuild (G-47). A damaged index is deleted and rebuilt, never repaired.
- The indexes live on the worker's local disk, never on the Azure Files share. SQLite's documentation warns that network filesystems break its locking, and the FTS5 index is an SQLite file. The worker rebuilds every index when it starts.

## Enforcement

- The worker answers only `control`. Each request carries an Entra ID access token from `control`'s managed identity, minted for the worker's application, `BRAIN_WORKER_APP_ID`, and the worker checks its signature, issuer, audience and caller before it reads anything. Another process in the same network gets no answer. Without `BRAIN_WORKER_APP_ID`, `control` sends no token, and only a worker started with `--no-auth`, which binds only to loopback, answers.
- A search names the scopes it wants. `control` checks that the caller may read each one, and passes only those scope directories to the worker.
- The worker searches only the indexes of those scopes, so a vector from another scope is never scored. A vector match grants no access.
- A proposed claim shows only to its author and the scope's verifiers. `control` tells the worker which scopes the caller verifies, and who the caller is, and the worker scores no other proposed claim, in any mode. A hidden proposal is never a hit, so a search that matches only one takes the steps of a search that matches nothing. The worker refuses a request that lacks either field, so a `control` older than the worker fails rather than gets every proposal. Browsing answers a directory whose only claims the caller may not see as one never written, and its parent does not list it.
- Reading a file checks its path against the caller's scopes again, and a move on a claim checks the claim's scope before anything else. A caller learns nothing of a claim it may not read, not even whether it exists. A record cites a claim by its `clm_` id, and a caller reads it by that id as by its path (lead decision L154): one it may not read answers as an id of no claim. `control` reads each search result's file again at the head and drops a result whose passage is not text of that claim.
- Current retrieval returns only claims whose `status` is `verified` and whose `review_by` date has not passed: a claim is current through its `review_by` day, in UTC. Historical review can read every state.
- Library items under `library/` and `ventures/biz_<id>/library/` are not claims. The publisher parses them as items, and an item is current when it is `approved`. A search for adapting also returns `deprecated` items. See the [company library](19-company-library.md#reuse-before-you-create).

## Review windows

| Claim kind | Review deadline |
|---|---|
| Prices, provider capabilities, model availability | 30 days, or at once on a provider notice |
| Law, sanctions lists, provider terms | 180 days, and rechecked at each transaction that depends on them, whatever the calendar says |
| Other claims | 180 days |

The claim's `kind` picks its row. The publisher refuses a `review_by` later than the window allows, counted from the day of proposal and again from the day of verification.

A weekly job samples the most-retrieved claims for re-verification: at launch, the 10 current claims that current retrieval returned most in the 7 UTC days up to the run, most first and never by age. A claim no retrieval returned is not sampled. A monthly job sweeps for contradictions and stale links. A current claim that a current claim of its scope supersedes is contradicted, and `control` contests it. Whether two claims' texts contradict stays a reviewer's judgment, and a verifier of the scope contests such a claim. On a contradiction, the claim moves to `contested`, and `control` lists the decisions that cite it. The [inbox](14-operating-loop.md#the-inbox) then does the rest: a verifier of the scope other than the claim's author checks each sampled, contested and expired claim, and each role whose decision cites a contested claim is told once.

## Measuring the brain

- recall at 10 and retrieval errors on a fixed set of business questions per scope, run weekly
- sampled citation accuracy
- index size and p95 search latency per scope, which drive the move to IVF
- how often an expired or contested claim influenced an action. The target is zero, and each case opens a review.

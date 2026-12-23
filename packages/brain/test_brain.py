"""The brain worker's tests (build plan PR-13). Run from the repository root with the pinned virtual environment:

    .venv/bin/python -m unittest discover -s packages/brain -p 'test_*.py'
"""

from __future__ import annotations

import json
import os
import shutil
import subprocess
import sys
import tempfile
import threading
import unittest
import urllib.request
from collections import deque
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))

import brain  # noqa: E402
from brain import HashEmbedder, Store, Worker, chunks, fuse, is_current, load_scope, scope_of  # noqa: E402

A = "ventures/biz_01JFAAAAAAAAAAAAAAAAAAAAAA"
B = "ventures/biz_01JFBBBBBBBBBBBBBBBBBBBBBB"
SECRET = "The Lisbon warehouse ships wholesale candles on Thursdays only"


AUTHOR = "role_01JF0000000000000000000001"


def claim(n: int, title: str, body: str, scope: str, status: str = "verified", review_by: str = "2027-06-01", author: str = AUTHOR) -> str:
    verified = "null" if status == "proposed" else "role_01JF0000000000000000000002"
    return (
        f"---\nid: clm_01JF{n:022d}\ntitle: {title}\ndescription: {title}.\nkind: other\nscope: {scope}\nstatus: {status}\n"
        f"data_class: business_internal\nowner: {author}\nauthor: {author}\n"
        f"verifier: {verified}\nsource: evt_01JF0000000000000000000000\nobserved_at: 2026-12-01\nconfidence: medium\n"
        f"jurisdiction: null\nverified_at: {'null' if status == 'proposed' else '2026-12-02'}\nreview_by: {review_by}\nsupersedes: null\n---\n\n{body}\n"
    )


class Repo:
    """A git repository the tests write with the git command line; the worker reads its .git directory as the bare repo."""

    def __init__(self, root: str):
        self.root = root
        self.env = {**os.environ, "GIT_AUTHOR_NAME": "t", "GIT_AUTHOR_EMAIL": "t", "GIT_COMMITTER_NAME": "t", "GIT_COMMITTER_EMAIL": "t", "GIT_CONFIG_NOSYSTEM": "1"}
        os.makedirs(root)
        self.run("init", "-q", "-b", "main")

    @property
    def git_dir(self) -> str:
        return os.path.join(self.root, ".git")

    def run(self, *args: str) -> str:
        return subprocess.run(["git", "-C", self.root, *args], env=self.env, capture_output=True, check=True, text=True).stdout.strip()

    def commit(self, files: dict[str, str]) -> str:
        for path, text in files.items():
            Path(self.root, path).parent.mkdir(parents=True, exist_ok=True)
            Path(self.root, path).write_text(text)
        self.run("add", "-A")
        self.run("commit", "-q", "-m", "write")
        return self.run("rev-parse", "HEAD")


class Fixture(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.mkdtemp(prefix="brain-test-")
        self.repo = Repo(os.path.join(self.tmp, "repo"))
        self.repo.commit(
            {
                f"{A}/offer/lisbon.md": claim(1, "Wholesale candle shipping day", f"# Shipping\n\n{SECRET}.\n\n# Returns\n\nReturns take ten days.", A),
                f"{A}/README.md": "# generated\n",
                f"{B}/offer/refunds.md": claim(2, "Refund requests arrive early", "Nine of eleven refund requests arrived within 48 hours of the first charge.", B),
                f"{B}/decisions/pricing.md": claim(3, "Annual plan discount", "The annual plan sells at ten months' price.", B),
                "portfolio/refund-lesson.md": claim(4, "Refunds cluster in the first two days", "Across ventures, refund requests cluster in the first 48 hours.", "portfolio"),
                "tasks/task_01JF0000000000000000000000/notes.md": "scratch",
            }
        )
        self.index = os.path.join(self.tmp, "index")
        self.worker = Worker(self.repo.git_dir, self.index, HashEmbedder(64))
        self.worker.start()

    def tearDown(self) -> None:
        shutil.rmtree(self.tmp, ignore_errors=True)


class Pure(unittest.TestCase):
    def test_scope_of_claim_files_only(self) -> None:
        self.assertEqual(scope_of(f"{A}/offer/lisbon.md"), A)
        self.assertEqual(scope_of("portfolio/refund-lesson.md"), "portfolio")
        for other in [f"{A}/README.md", "portfolio/offer/x.md", "library/brand/kit.md", "tasks/task_01JF0000000000000000000000/notes.md", "departments/sales/x.md"]:
            self.assertIsNone(scope_of(other), other)

    def test_chunks_split_at_headings_and_cap_words(self) -> None:
        parts = chunks("# One\n\nalpha beta\n\n# Two\n\n" + " ".join(["w"] * 650))
        self.assertEqual(parts[0], "# One\n\nalpha beta")
        self.assertEqual([len(p.split()) for p in parts[1:]], [300, 300, 52])

    def test_every_chunk_is_text_of_the_body(self) -> None:
        # control drops a passage that is not text of the claim's body, so a long section's parts keep their spacing.
        body = "# One\n\nalpha  beta\n\n# Two\n\n" + "\n".join(" ".join(["w"] * 10) for _ in range(65))
        parts = chunks(body)
        self.assertEqual([len(p.split()) for p in parts], [4, 300, 300, 52])
        for part in parts:
            self.assertIn(part, body)

    def test_rrf_ranks_an_item_in_both_lists_first(self) -> None:
        scores = fuse([["a", "b", "c"], ["c", "d"]])
        self.assertEqual(max(scores, key=scores.get), "c")
        self.assertAlmostEqual(scores["a"], 1 / 61)

    def test_current_rule_matches_control(self) -> None:
        cases = json.loads((HERE / "current.vectors.json").read_text())["cases"]
        for c in cases:
            self.assertEqual(is_current(c["status"], c["review_by"], c["at"]), c["current"], c)

    def test_the_flat_benchmark_runs(self) -> None:
        # bench.py builds claims the way the worker does, so a change to them breaks it here and not at the bar.
        import bench

        result = bench.flat(40, 3)
        self.assertEqual((result["claims"], result["queries"], result["n"]), (10, 3, 3))


class Search(Fixture):
    def test_search_returns_claims_with_their_best_passage(self) -> None:
        hits = self.worker.search([A, B], "how long do returns take", 10, None)
        self.assertEqual(hits[0].path, f"{A}/offer/lisbon.md")
        self.assertIn("Returns take ten days", hits[0].passage)
        self.assertEqual(len({h.path for h in hits}), len(hits), "one hit per claim")
        # control drops a hit whose passage is not text of the claim's body, as it reads the file again.
        for h in hits:
            body = Path(self.repo.root, h.path).read_text().split("\n---\n\n", 1)[1].strip()
            self.assertIn(h.passage, body, h.path)

    def test_current_search_omits_every_state_but_verified_and_in_date(self) -> None:
        states = ["verified", "proposed", "contested", "expired", "withdrawn"]
        files = {f"{A}/experiments/s-{s}.md": claim(10 + i, f"Lighthouse note {s}", f"Lighthouse keepers log the {s} beam.", A, status=s) for i, s in enumerate(states)}
        files[f"{A}/experiments/s-late.md"] = claim(20, "Lighthouse note late", "Lighthouse keepers log the late beam.", A, review_by="2026-12-09")
        self.worker.sync(self.repo.commit(files))
        named = lambda hits: {h.path.split("/")[-1] for h in hits if h.path.split("/")[-1].startswith("s-")}  # noqa: E731
        current = named(self.worker.search([A], "lighthouse keepers beam", 20, "2026-12-10T12:00:00.000Z"))
        self.assertEqual(current, {"s-verified.md"})
        every = named(self.worker.search([A], "lighthouse keepers beam", 20, None, {A}))
        self.assertEqual(every, {f"s-{s}.md" for s in states} | {"s-late.md"})

    def test_a_proposed_claim_is_returned_only_to_its_author_and_the_scope_s_verifiers(self) -> None:
        mine, theirs = "role_01JF0000000000000000000007", "role_01JF0000000000000000000008"
        self.worker.sync(
            self.repo.commit(
                {
                    f"{A}/experiments/mine.md": claim(40, "Beacon note mine", "Beacon keepers log the amber flare.", A, status="proposed", author=mine),
                    f"{A}/experiments/theirs.md": claim(41, "Beacon note theirs", "Beacon keepers log the amber flare.", A, status="proposed", author=theirs),
                }
            )
        )

        def found(proposed: set[str], author: str | None) -> set[str]:
            names = {h.path.split("/")[-1] for h in self.worker.search([A], "beacon keepers amber flare", 20, None, proposed, author)}
            return names & {"mine.md", "theirs.md"}

        self.assertEqual(found(set(), mine), {"mine.md"}, "a reader of A sees only its own proposal")
        self.assertEqual(found(set(), None), set(), "with no author, no proposal")
        self.assertEqual(found({A}, mine), {"mine.md", "theirs.md"}, "a verifier of A sees every proposal in A")
        self.assertEqual(found({B}, mine), {"mine.md"}, "verifying B reaches no proposal in A")

    def test_a_claim_s_passage_is_its_best_fused_chunk(self) -> None:
        class Stub:
            def vector_ranks(self, q, depth, current_at):  # noqa: ANN001
                return [0, 1]

            def keyword_ranks(self, query, depth, current_at):  # noqa: ANN001
                return [1]

            def chunk(self, n: int) -> tuple[str, str, str]:
                return f"{B}/offer/x.md", "clm_x", ["first chunk", "second chunk"][n]

        self.worker.store.put(B, Stub())  # type: ignore[arg-type]
        hits = self.worker.search([B], "anything", 5, None)
        self.assertEqual([(h.path, h.passage) for h in hits], [(f"{B}/offer/x.md", "second chunk")], "chunk 1 ranks in both lists, chunk 0 in one")

    def test_sync_reindexes_only_the_changed_scopes(self) -> None:
        built = []
        original = brain.ScopeIndex.build
        brain.ScopeIndex.build = staticmethod(lambda where, claims, e: (built.append(os.path.basename(where)), original(where, claims, e))[1])
        try:
            self.worker.sync(self.repo.commit({f"{B}/offer/shipping.md": claim(30, "Shipping cutoff", "Orders after noon ship the next day.", B)}))
        finally:
            brain.ScopeIndex.build = original
        self.assertEqual(built, [B.replace("/", "~")])
        self.assertEqual(self.worker.search([B], "orders after noon", 1, None)[0].path, f"{B}/offer/shipping.md")


class Isolation(Fixture):
    """Business B's search never reaches business A's index, even for A's exact text."""

    def test_an_exact_match_in_another_scope_is_not_returned(self) -> None:
        self.assertEqual(self.worker.search([B], SECRET, 10, None)[0:0], [])
        self.assertNotIn(f"{A}/offer/lisbon.md", [h.path for h in self.worker.search([B, "portfolio"], SECRET, 10, None)])
        self.assertEqual(self.worker.search([A], SECRET, 1, None)[0].path, f"{A}/offer/lisbon.md", "the text is findable in its own scope")

    def test_open_file_trace_shows_no_file_of_a_opened_for_b(self) -> None:
        opened: list[str] = []

        def hook(event: str, args: tuple) -> None:
            if not tracing:
                return
            if event == "open" and isinstance(args[0], (str, bytes, os.PathLike)):
                opened.append(os.fsdecode(args[0]))
            elif event == "sqlite3.connect":
                opened.append(str(args[0]))

        cold = Worker(self.repo.git_dir, self.index, HashEmbedder(64))
        sys.addaudithook(hook)  # an audit hook cannot be removed, so it records only while `tracing` is set
        tracing.append(True)
        try:
            cold.search([B], SECRET, 10, None)
        finally:
            tracing.clear()
        mine = [p for p in opened if self.index in p]
        self.assertTrue(any(B.replace("/", "~") in p for p in mine), mine)
        self.assertFalse([p for p in mine if A.replace("/", "~") in p], mine)

    def test_an_injected_loader_is_asked_for_b_only(self) -> None:
        asked: list[str] = []
        cold = Worker(self.repo.git_dir, self.index, HashEmbedder(64), loader=lambda where: (asked.append(os.path.basename(where)), load_scope(where))[1])
        cold.search([B], SECRET, 10, None)
        self.assertEqual(asked, [B.replace("/", "~")])

    def test_a_tripwire_in_place_of_a_index_is_never_touched(self) -> None:
        class Tripwire:
            def __getattr__(self, name: str):
                raise AssertionError(f"A's index was touched: {name}")

        self.worker.store.put(A, Tripwire())  # type: ignore[arg-type]
        self.worker.search([B, "portfolio"], SECRET, 10, "2026-12-10T12:00:00.000Z")
        with self.assertRaises(AssertionError):
            self.worker.search([A], SECRET, 10, None)


tracing: list[bool] = []


class Lifecycle(Fixture):
    def test_start_deletes_the_index_directory_and_rebuilds_every_scope(self) -> None:
        stray = os.path.join(self.index, "stray")
        Path(stray).write_text("left over")
        stats = self.worker.start()
        self.assertFalse(os.path.exists(stray))
        self.assertEqual(set(stats["scopes"]), {A, B, "portfolio"})

    def test_a_rebuild_reports_each_scopes_p95_since_the_last_one(self) -> None:
        self.assertEqual({s: x["p95_ms"] for s, x in self.worker.rebuild()["scopes"].items()}, {A: None, B: None, "portfolio": None})
        self.worker.search([A], "annual plan", 3, None)
        self.worker.took[A] = deque([float(n) for n in range(1, 101)])
        after = self.worker.rebuild()["scopes"]
        self.assertAlmostEqual(after[A]["p95_ms"], 95.05, places=2)
        self.assertIsNone(after["portfolio"]["p95_ms"], "nothing searched it")
        self.worker.search([A, "portfolio"], "annual plan", 3, None)
        timed = self.worker.rebuild()["scopes"]
        self.assertIsNotNone(timed[A]["p95_ms"], "each search is timed")
        self.assertGreater(timed[A]["p95_ms"], 0)
        self.assertLess(timed[A]["p95_ms"], 95, "the last rebuild's times are gone")
        self.assertGreater(timed["portfolio"]["p95_ms"], 0)

    def test_a_damaged_index_is_deleted_and_rebuilt(self) -> None:
        Path(self.index, B.replace("/", "~"), "vectors.faiss").write_bytes(b"damaged")
        cold = Worker(self.repo.git_dir, self.index, HashEmbedder(64))
        cold.commit = self.worker.commit
        self.assertEqual(cold.search([B], "annual plan discount", 1, None)[0].path, f"{B}/decisions/pricing.md")

    def test_http_search(self) -> None:
        from server import handler
        from http.server import ThreadingHTTPServer

        server = ThreadingHTTPServer(("127.0.0.1", 0), handler(self.worker, lambda _: True))
        threading.Thread(target=server.serve_forever, daemon=True).start()
        url = f"http://127.0.0.1:{server.server_address[1]}/search"
        good = {"scopes": ["portfolio"], "query": "refunds first two days", "limit": 3, "current_at": "2026-12-10T12:00:00.000Z", "proposed": [], "author": AUTHOR}
        try:
            answer = json.loads(urllib.request.urlopen(urllib.request.Request(url, json.dumps(good).encode())).read())
            self.assertEqual([h["path"] for h in answer["hits"]], ["portfolio/refund-lesson.md"])
            # A control built before `proposed` and `author` sends neither: the worker refuses it rather than return every
            # proposed claim. A field the worker does not know is refused too.
            old = {k: v for k, v in good.items() if k not in ("proposed", "author")}
            for bad in [old, {**good, "scopes": ["../x"]}, {**good, "extra": 1}, {**good, "proposed": [A]}, {**good, "author": "gm"}, {**good, "limit": "3"}]:
                with self.assertRaises(urllib.error.HTTPError, msg=str(bad)) as e:
                    urllib.request.urlopen(urllib.request.Request(url, json.dumps(bad).encode()))
                self.assertEqual(e.exception.code, 400, bad)
        finally:
            server.shutdown()

    def test_http_search_of_an_old_control_returns_no_proposal(self) -> None:
        from server import handler
        from http.server import ThreadingHTTPServer

        self.worker.sync(self.repo.commit({f"{A}/experiments/draft.md": claim(50, "Ember draft", "Ember wicks burn longer.", A, status="proposed", author="role_01JF0000000000000000000009")}))
        server = ThreadingHTTPServer(("127.0.0.1", 0), handler(self.worker, lambda _: True))
        threading.Thread(target=server.serve_forever, daemon=True).start()
        url = f"http://127.0.0.1:{server.server_address[1]}/search"
        try:
            with self.assertRaises(urllib.error.HTTPError) as e:
                urllib.request.urlopen(urllib.request.Request(url, json.dumps({"scopes": [A], "query": "ember wicks", "limit": 5, "current_at": None}).encode()))
            self.assertEqual(e.exception.code, 400)
            reader = {"scopes": [A], "query": "ember wicks", "limit": 5, "current_at": None, "proposed": [], "author": AUTHOR}
            hits = json.loads(urllib.request.urlopen(urllib.request.Request(url, json.dumps(reader).encode())).read())["hits"]
            self.assertEqual([h["path"] for h in hits], [f"{A}/offer/lisbon.md"], "A's verified claim, and not the proposal")
        finally:
            server.shutdown()


if __name__ == "__main__":
    unittest.main()

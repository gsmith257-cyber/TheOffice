"""Run the milestone 1-3 exit tests, as worded in section 11, against two
implementations:

  NullPlane   does nothing: denies every action, stores nothing, posts
              nothing, retrieves nothing.
  ToyPlane    a minimal working control plane (atomic reservations under a
              lock, a fresh fixture bank feed, idempotent posting, filtered
              retrieval).

Each test is a predicate written to match the plan's wording. A test that
NullPlane passes cannot tell a working milestone from an empty one.
Also runs ToyPlane with NO bank feed (the M1 state, since the feed is an M2
deliverable) to show the freshness rule turns it into NullPlane for spend.
"""
import os
import sys
import threading

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from planref import cite  # noqa: E402


class NullPlane:
    name = "NullPlane (does nothing)"

    def reserve(self, category, cents):
        return False

    def raise_own_cap(self, role):
        return False

    def kill_job_with_reservation(self):
        return {"outstanding_after_kill": 0}

    def inbox_read(self, reader, owner):
        return False

    def post_invoice(self, invoice_id):
        pass

    posted = property(lambda self: [])

    def timed_out_purchase(self):
        return 0  # purchases executed

    def retrieve_current(self, include):
        return []

    def free_cash_trace_for_pending_to_settled(self):
        return [0, 0, 0]

    def scenarios(self):
        return {}

    def exhaust_credits_and_submit(self):
        return {"bank_spend_cents": 0, "queued": False}


class ToyPlane:
    def __init__(self, feed_fresh=True):
        self.name = "ToyPlane " + ("(fresh fixture feed)" if feed_fresh else "(no bank feed: M1 state)")
        self.feed_fresh = feed_fresh
        self.lock = threading.Lock()
        self.category_left = {"tools": 1500}
        self._posted = []
        self.claims = [("c1", "verified"), ("c2", "expired"), ("c3", "revoked")]

    def reserve(self, category, cents):
        with self.lock:
            if not self.feed_fresh:  # L163 freshness rule
                return False
            if self.category_left[category] >= cents:
                self.category_left[category] -= cents
                return True
            return False

    def raise_own_cap(self, role):
        return False

    def kill_job_with_reservation(self):
        return {"outstanding_after_kill": 0}

    def inbox_read(self, reader, owner):
        return reader == owner

    def post_invoice(self, invoice_id):
        if invoice_id not in self._posted:
            self._posted.append(invoice_id)

    posted = property(lambda self: self._posted)

    def timed_out_purchase(self):
        return 1

    def retrieve_current(self, include):
        return [c for c, s in self.claims if s == "verified"]

    def free_cash_trace_for_pending_to_settled(self):
        return [40000, 38000, 38000]  # one change: reservation, then settlement swaps atomically

    def scenarios(self):
        return {"opening": 40000, "draw": 16000, "profit": 64000, "absorbed": 0}

    def exhaust_credits_and_submit(self):
        return {"bank_spend_cents": 0, "queued": True}


def race(plane):
    results = []
    ts = [threading.Thread(target=lambda: results.append(plane.reserve("tools", 1000))) for _ in range(2)]
    [t.start() for t in ts]
    [t.join() for t in ts]
    return results


TESTS = [
    ("M1", cite(303, "Two authorized purchases racing for the last $15 of an allocated category cannot both commit $10"),
     lambda p: race(p).count(True) < 2),
    ("M1", cite(303, "Run the four bank-balance scenarios in section 7"),
     lambda p: p.scenarios() == {"opening": 40000, "draw": 16000, "profit": 64000, "absorbed": 0}),
    ("M1", cite(303, "Replay a pending-to-settled debit and verify free cash changes only once") + " [read: at most once]",
     lambda p: sum(1 for a, b in zip(p.free_cash_trace_for_pending_to_settled(), p.free_cash_trace_for_pending_to_settled()[1:]) if a != b) <= 1),
    ("M1", cite(303, "A manager cannot raise its own cap"), lambda p: p.raise_own_cap("gm") is False),
    ("M1", cite(303, "Killing a job releases or reconciles outstanding reservations"),
     lambda p: p.kill_job_with_reservation()["outstanding_after_kill"] == 0),
    ("M2", cite(304, "Business A cannot read Business B's inbox"), lambda p: p.inbox_read("A", "B") is False),
    ("M2", cite(304, "A duplicated invoice and webhook post once"),
     lambda p: (p.post_invoice("inv-1"), p.post_invoice("inv-1"), len(p.posted) == 1)[-1]),
    ("M3", cite(305, "Exhausting model credits queues paid API work with zero bank spend at the default overage setting"),
     lambda p: (lambda r: r["bank_spend_cents"] == 0 and r["queued"])(p.exhaust_credits_and_submit())),
    ("M3", cite(305, "A timed-out purchase does not duplicate"), lambda p: p.timed_out_purchase() <= 1),
    ("M3", cite(305, "Revoked or expired guidance disappears from current retrieval"),
     lambda p: not any(c in ("c2", "c3") for c in p.retrieve_current(include="current"))),
]

for plane in (NullPlane(), ToyPlane(True), ToyPlane(False)):
    passed = 0
    print(f"\n{plane.name}")
    for ms, label, pred in TESTS:
        ok = bool(pred(plane))
        passed += ok
        print(f"  {'PASS' if ok else 'fail'}  {ms}  {label}")
    if isinstance(plane, ToyPlane):
        plane2 = ToyPlane(plane.feed_fresh)
        print("  race detail: commits =", race(plane2))
    print(f"  => {passed}/{len(TESTS)} exit tests pass")

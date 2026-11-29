"""Section 7 treasury rules, implemented as written. Integer cents, basis points.

Rules transcribed from the plan (section 7):
  reserve target = larger of $100 or 20% of B, rounded up to the next cent
  F              = larger of zero or B - reserve target - O
  role limit     = share of F (5% / 15% / 25%), capped ($50 / $150 / $250), rounded down
  effective      = smallest of role limit, F, unspent category amount, ...
  split          = tools 15% / research 20% / pilot 50% / unallocated 15% of F,
                   cent residuals to unallocated
  "Treasury shrinks unused authority first. It gives newly available money the
   configured target split across categories."
  "When a $20 reservation settles, replace the reservation with the bank debit atomically."
  "When rechecking an already reserved action, credit its own valid reservation back."
"""
import copy

POLICY = {
    "reserve": {"floor_cents": 10000, "share_bps": 2000},
    "shares": {"tools": 1500, "research": 2000, "pilot": 5000, "unallocated": 1500},
    "limits": {
        "gm": {"bps": 500, "max": 5000},
        "director": {"bps": 1500, "max": 15000},
        "ceo": {"bps": 2500, "max": 25000},
    },
}
CATS = ["tools", "research", "pilot", "unallocated"]


def usd(c):
    sign = "-" if c < 0 else ""
    c = abs(c)
    return f"{sign}${c // 100}.{c % 100:02d}"


def reserve_target(B, pol=POLICY):
    r = pol["reserve"]
    return max(r["floor_cents"], -(-B * r["share_bps"] // 10000))  # ceil to cent


def free_cash(B, O, pol=POLICY):
    return max(0, B - reserve_target(B, pol) - O)


def role_limit(role, F, pol=POLICY):
    lim = pol["limits"][role]
    return min(F * lim["bps"] // 10000, lim["max"])


def split(amount, pol=POLICY):
    out = {c: amount * pol["shares"][c] // 10000 for c in CATS}
    out["unallocated"] += amount - sum(out.values())
    return out


class Treasury:
    """Stateful-envelope reading: envelopes hold unused authority; sum(unused) tracks F."""

    def __init__(self, B, pol=None, shrink="prorata"):
        self.pol = copy.deepcopy(pol or POLICY)
        self.B = B
        self.obligations = {}   # external: bills, refunds, holds
        self.reservations = {}  # id -> dict(cat, amount, role)
        self.unused = {c: 0 for c in CATS}
        self.consumed = {c: 0 for c in CATS}
        self.shrink = shrink
        self.log = []
        self.rebalance("open")

    @property
    def O(self):
        return sum(self.obligations.values()) + sum(r["amount"] for r in self.reservations.values())

    @property
    def F(self):
        return free_cash(self.B, self.O, self.pol)

    def rebalance(self, why=""):
        F, A = self.F, sum(self.unused.values())
        if A < F:  # newly available money gets the target split
            for c, v in split(F - A, self.pol).items():
                self.unused[c] += v
        elif A > F:  # shrink unused authority first
            cut = A - F
            if self.shrink == "prorata":       # reading 1: proportional to what is unused
                cuts = {c: cut * self.unused[c] // A for c in CATS}
                cuts["unallocated"] += cut - sum(cuts.values())
                if cuts["unallocated"] > self.unused["unallocated"]:
                    extra = cuts["unallocated"] - self.unused["unallocated"]
                    cuts["unallocated"] = self.unused["unallocated"]
                    for c in CATS:
                        t = min(extra, self.unused[c] - cuts[c]); cuts[c] += t; extra -= t
            elif self.shrink == "weights":     # reading 2: by the configured target weights
                cuts = split(cut, self.pol)
                cuts = {c: min(cuts[c], self.unused[c]) for c in CATS}
            elif self.shrink == "unallocated_first":  # reading 3: uncommitted pool first
                cuts = {c: 0 for c in CATS}
                rem = cut
                for c in ["unallocated", "tools", "research", "pilot"]:
                    t = min(rem, self.unused[c]); cuts[c] = t; rem -= t
            for c in CATS:
                self.unused[c] -= cuts[c]

    def effective(self, role, cat, credit=0):
        F = free_cash(self.B, self.O - credit, self.pol)
        return min(role_limit(role, F, self.pol), F, self.unused[cat] + credit)

    def reserve(self, rid, role, cat, amount):
        eff = self.effective(role, cat)
        if amount > eff:
            return False, eff
        self.unused[cat] -= amount
        self.reservations[rid] = {"cat": cat, "amount": amount, "role": role}
        self.rebalance("reserve")
        return True, eff

    def recheck(self, rid):
        r = self.reservations[rid]
        eff = self.effective(r["role"], r["cat"], credit=r["amount"])
        return r["amount"] <= eff, eff

    def settle(self, rid):
        r = self.reservations.pop(rid)
        self.B -= r["amount"]
        self.consumed[r["cat"]] += r["amount"]
        self.rebalance("settle")

    def add_obligation(self, oid, amount):
        self.obligations[oid] = amount
        self.rebalance("obligation+")

    def drop_obligation(self, oid):
        self.obligations.pop(oid)
        self.rebalance("obligation-")

    def pay_obligation(self, oid):
        self.B -= self.obligations.pop(oid)
        self.rebalance("paid")

    def receipt(self, amount):
        self.B += amount
        self.rebalance("receipt")

    def show(self, label):
        u = " ".join(f"{c}={usd(self.unused[c])}" for c in CATS)
        print(f"  {label:<46} B={usd(self.B)} O={usd(self.O)} reserve={usd(reserve_target(self.B, self.pol))} "
              f"F={usd(self.F)} | unused: {u} (sum {usd(sum(self.unused.values()))})")

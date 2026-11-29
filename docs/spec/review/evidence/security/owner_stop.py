"""Simulate the plan's owner emergency stop (line 150) against provider semantics taken from
fetched primary docs in ./web. Shows which money flows and credentials stay live after the
stop completes. Run: python3 -I owner_stop.py <dir-with-web-docs>
"""
import sys, os, re, json

W = sys.argv[1] if len(sys.argv) > 1 else os.path.join(os.path.dirname(os.path.abspath(__file__)), "web")

def quote(fname, pattern):
    with open(os.path.join(W, fname), encoding="utf-8") as f:
        for line in f:
            if re.search(pattern, line):
                return line.strip()[:330]
    return "<NOT FOUND in %s>" % fname

PLAN_STOP = [  # verbatim steps from plan line 150
    "Stop queued jobs",
    "revoke capabilities",
    "cancel scheduled vendor campaigns",
    "freeze applicable payment rails",
    "Track remaining provider-side commitments until cancellation is confirmed",
]

# Provider facts, each backed by a fetched document line.
facts = {
    "temporal": quote("temporal_detecting_failures.mdx", r"Activities that don't Heartbeat can't receive a Cancellation"),
    "entra_lifetime": quote("entra_access_tokens.md", r"random value ranging between 60-90 minutes"),
    "cae_mi": quote("entra_cae_workload.md", r"^- Managed identities aren't currently supported"),
    "cae_llt": quote("entra_cae_workload.md", r"long-lived tokens \(LLTs\) with a lifetime of up to 24 hours"),
    "cae_events": quote("entra_cae_workload.md", r"Service principal disable\*\*"),
    "stripe_pause": None,
}
spec = json.load(open(os.path.join(W, "stripe_spec3.json")))
facts["stripe_pause"] = spec["components"]["schemas"]["subscription"]["properties"]["pause_collection"]["description"]

# In-flight state at the moment the owner presses stop (t = 0).
inflight = [
    {"id": "A1", "what": "Temporal activity: Playwright checkout with broker-injected agent-card PAN, $15 SMS trial",
     "stopped_by": None,
     "why": "plan stops *queued* jobs; a running activity only learns of cancellation on heartbeat",
     "evidence": facts["temporal"], "residual": "charge completes after stop; reservation then settles"},
    {"id": "C1", "what": "Worker holds a Graph app-only access token (Mail.Send, Business A) obtained from the broker at t=-5 min",
     "stopped_by": None,
     "why": "'revoke capabilities' revokes the control plane's own capability; the Entra token is a bearer token",
     "evidence": facts["entra_lifetime"] + " || " + facts["cae_events"] + " || " + facts["cae_mi"],
     "residual": "token usable for ~55-85 more minutes (up to 24 h if the client opted into CAE LLTs and the SP is not disabled; managed identities get no CAE)"},
    {"id": "M1", "what": "Stripe Billing subscription: next $49 renewal for 3 subscribers scheduled in 2 days",
     "stopped_by": None,
     "why": "plan's stop list covers outbound rails and vendor campaigns; customer billing is neither",
     "evidence": facts["stripe_pause"],
     "residual": "customers keep being charged while delivery workers are stopped (no pause_collection step in the plan)"},
    {"id": "M2", "what": "Vendor stored the agent card as card-on-file for monthly SaaS",
     "stopped_by": "freeze applicable payment rails",
     "why": "covered only if the freeze reaches the card itself; plan says only a human may unfreeze, silent on who may freeze",
     "evidence": "plan line 212", "residual": "none if a human freezes the card; otherwise recurring vendor pulls continue"},
    {"id": "Q1", "what": "Queued purchase job not yet started", "stopped_by": "Stop queued jobs",
     "why": "", "evidence": "plan line 150", "residual": "none"},
]

print("Plan stop steps:", PLAN_STOP)
print()
live = 0
for it in inflight:
    status = "HALTED by '%s'" % it["stopped_by"] if it["stopped_by"] else "STILL LIVE after stop"
    if not it["stopped_by"]:
        live += 1
    print(f"[{it['id']}] {it['what']}\n     -> {status}")
    if it["why"]:
        print(f"     why: {it['why']}")
    print(f"     doc: {it['evidence'][:420]}")
    print(f"     residual: {it['residual']}\n")
print(f"{live} of {len(inflight)} in-flight items keep moving money or keep a usable credential after the plan's stop.")
print("Milestone 5 exit test (line 307) passes anyway: 'Owner stop also halts externally scheduled work *or reports residual exposure*'.")

"""Check the plan's own owner-recovery invariant against its own vendor-signup flow.
Plan line 148: "Keep recovery mailboxes out of every agent's mailbox scope."
Plan line 238: "For vendor signup, create a case tied to an authorized provider and a dedicated
  business onboarding address. Correlate the expected verification email to that case ... and
  consume one-time material only inside the session broker."
Plan line 304 (milestone 2 exit): "An owner can log into a sample vendor, revoke the agent and
  recover independently."
Run: python3 -I vendor_recovery.py <plan.md>
"""
import sys, re
plan = open(sys.argv[1], encoding="utf-8").read().splitlines()
for n in (148, 238, 304):
    line = plan[n - 1]
    for pat in [r"Keep recovery mailboxes out of every agent's mailbox scope\.",
                r"For vendor signup, create a case[^.]*\.", r"consume one-time material only inside the session broker", r"Separate routine signup mail from account-recovery[^.]*\.",
                r"An owner can log into a sample vendor, revoke the agent and recover independently\."]:
        m = re.search(pat, line)
        if m:
            print(f"plan:{n}: {m.group(0)}")
# Does the plan ever re-point the account's login/recovery email to an owner-held address after signup?
hits = [i + 1 for i, l in enumerate(plan) if re.search(r"(change|re-?point|update|transfer)\w*[^.]{0,60}(login|account|recovery) (email|address)", l, re.I)]
print("plan lines that move a vendor account's email to an owner address after signup:", hits or "NONE")

# Model: generic SaaS where the signup email is the login and password-reset channel.
mailbox_scope = {"broker-biz-A": {"onboarding@a.example"}}   # broker reads verification mail
accounts = []
def signup(provider, email):
    accounts.append({"provider": provider, "login_email": email, "reset_channel": email,
                     "recovery_email_in_directory": email})
for p in ["sms-vendor", "data-api-vendor", "email-esp"]:
    signup(p, "onboarding@a.example")
viol = []
for a in accounts:
    for ident, scope in mailbox_scope.items():
        if a["reset_channel"] in scope:
            viol.append((a["provider"], ident, a["reset_channel"]))
print(f"{len(viol)} of {len(accounts)} vendor accounts have their password-reset channel inside an agent mailbox scope:")
for v in viol:
    print("   provider=%s readable-by=%s channel=%s" % v)
print("Consequence: the session broker that 'consumes one-time material' can equally consume a reset link;"
      " the owner's 'recover independently' depends on an address the agent controls."
      " Owner hardware MFA blocks this only on providers that require MFA for reset.")

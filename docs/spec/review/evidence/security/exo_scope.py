"""Model of the plan's section 8 mailbox isolation: Exchange application RBAC with a tagged
management scope per business, plus a 'dedicated Exchange provisioner' that creates and tags
mailboxes. Semantics come from fetched Microsoft docs in ./web (quoted at run time).
Run: python3 -I exo_scope.py <web-dir>
"""
import sys, os, re

W = sys.argv[1] if len(sys.argv) > 1 else os.path.join(os.path.dirname(os.path.abspath(__file__)), "web")
def q(f, pat):
    for line in open(os.path.join(W, f), encoding="utf-8"):
        if re.search(pat, line):
            return line.strip()[:300]
    return "<NOT FOUND>"

print("DOC Set-Mailbox:", q("exo_Set-Mailbox.md", r"value for the CustomAttribute1 property on the recipient"))
print("DOC New-ManagementScope:", q("exo_New-ManagementScope.md", r"RecipientRestrictionFilter parameter uses OPATH"))
print("DOC app-only auth, option 1:", q("exo_app_only_auth.md", r"Option 1: Assign Microsoft Entra roles.*can't customize or scope"))
print("DOC app-only auth, option 2:", q("exo_app_only_auth.md", r"Write scope to limit which recipients"))
print("DOC New-ManagementScope -Exclusive:", q("exo_New-ManagementScope.md", r"When you create exclusive management scopes"))
print("DOC Graph Mail.Read app perm note:", q("note_mail.read.md", r"application access policy"))
print()

mailboxes = {
    "support@a.example": {"CustomAttribute1": "biz-A", "type": "SharedMailbox"},
    "support@b.example": {"CustomAttribute1": "biz-B", "type": "SharedMailbox"},
    "owner@corp.example": {"CustomAttribute1": "", "type": "UserMailbox"},
    "recovery@corp.example": {"CustomAttribute1": "", "type": "SharedMailbox"},
}
scopes = {"scope-biz-A": lambda m: m["CustomAttribute1"] == "biz-A",
          "scope-biz-B": lambda m: m["CustomAttribute1"] == "biz-B"}
assign = {"app-biz-A": ("Application Mail.Read", "scope-biz-A"),
          "app-biz-B": ("Application Mail.Read", "scope-biz-B")}

def can_read(app, mbx):  # Test-ServicePrincipalAuthorization InScope semantics
    role, scope = assign[app]
    return scopes[scope](mailboxes[mbx])

def provisioner_set(mbx, value, write_scope, exclusive_protected):
    if mbx in exclusive_protected:
        return "DENIED (object in an exclusive scope the provisioner is not assigned)"
    if not write_scope(mailboxes[mbx]):
        return "DENIED (outside provisioner write scope)"
    mailboxes[mbx]["CustomAttribute1"] = value
    return "OK"

def plan_exit_test():
    return can_read("app-biz-A", "support@a.example") and not can_read("app-biz-A", "support@b.example")

def run(label, write_scope, exclusive_protected):
    for m, v in [("owner@corp.example", ""), ("recovery@corp.example", "")]:
        mailboxes[m]["CustomAttribute1"] = v
    print(f"== {label}")
    print("   provisioner tags owner mailbox biz-A:",
          provisioner_set("owner@corp.example", "biz-A", write_scope, exclusive_protected))
    print("   provisioner tags recovery mailbox biz-A:",
          provisioner_set("recovery@corp.example", "biz-A", write_scope, exclusive_protected))
    print("   plan's milestone-2 exit test (A reads A, not B):", "PASS" if plan_exit_test() else "FAIL")
    print("   app-biz-A can read owner@corp.example:", can_read("app-biz-A", "owner@corp.example"))
    print("   app-biz-A can read recovery@corp.example:", can_read("app-biz-A", "recovery@corp.example"))

# As the plan specifies it: a 'dedicated Exchange provisioner' with no stated write scope.
# Option 1 (Entra Exchange Recipient Administrator) is org-wide and cannot be scoped.
run("Plan as written (provisioner via Entra Exchange Recipient Administrator: org-wide write)",
    write_scope=lambda m: True, exclusive_protected=set())
# Option 2 write scope limited to shared mailboxes: still reaches a shared recovery mailbox.
run("Custom role group, write scope RecipientType -eq 'SharedMailbox'",
    write_scope=lambda m: m["type"] == "SharedMailbox", exclusive_protected=set())
# Defensive: exclusive scope over owner + recovery mailboxes.
run("Write scope + Exclusive scope over owner/recovery mailboxes",
    write_scope=lambda m: m["type"] == "SharedMailbox",
    exclusive_protected={"owner@corp.example", "recovery@corp.example"})

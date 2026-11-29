"""Feasibility of the plan's approved Mercury disbursement rail with the plan's staffing.
Plan line 214: "Mercury's direct-send endpoint skips dashboard approvals. Its request-to-send path
requires an eligible dashboard approver different from the token creator. Keep direct-send
credentials outside the initial agent system."
Plan line 19: the Owner is the only human role; every other role is a model.
Mercury rule (docs.mercury.com/docs/send-money and /reference/requestsendmoney, via web search
2026-11-29; host blocked for direct fetch): approver must be "an authorized user with send-money
permission who is not the API token creator". API tokens are created by signed-in Mercury users.
Run: python3 -I mercury_humans.py <plan.md>
"""
import sys, re
plan = open(sys.argv[1], encoding="utf-8").read().splitlines()
roles = [l.split("|")[1].strip() for l in plan[16:28] if l.startswith("| ") and not l.startswith("|---")]
humans = [l.split("|")[1].strip() for l in plan[16:28] if l.startswith("| ") and "Human" in l.split("|")[2]]
print("plan roles:", roles[1:])
print("roles the plan staffs with a human:", humans)
mercury_users = set(humans)              # only humans can be Mercury dashboard users / token creators
token_creator = "Owner"                  # the only user able to mint the treasury executor's token
eligible_approvers = {u for u in mercury_users if u != token_creator}
print("token creator:", token_creator)
print("eligible request-to-send approvers (Mercury users != token creator):", eligible_approvers or "NONE")
print("request-to-send payments that can ever be approved:", "some" if eligible_approvers else "ZERO")
print("remaining Mercury outbound rails: direct-send (plan: keep out of agent system) and owner-created agent cards")

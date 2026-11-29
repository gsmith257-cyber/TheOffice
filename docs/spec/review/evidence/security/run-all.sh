#!/usr/bin/env bash
# Re-run every adv-security repro. Offline: uses docs saved in ./web and the plan file.
cd "$(dirname "$0")"
PLAN=../../upload/Agent_Company_Architecture.md
hdr(){ echo; echo "================ $1"; }
hdr "SEC-1..SEC-5  approval-binding prototype (S1-S2 payee swap, S3 refund, S4 recipients, S5 scope, S6 split)"
python3 -I approval_binding.py
hdr "SEC-6  vendor onboarding address is the provider reset channel"
python3 -I vendor_recovery.py "$PLAN"
hdr "SEC-7  Exchange provisioner can retag owner/recovery mailboxes into a business scope"
python3 -I exo_scope.py web
hdr "SEC-8  owner stop leaves money moving / credentials live"
python3 -I owner_stop.py web
hdr "SEC-9  Mercury request-to-send needs a second human"
python3 -I mercury_humans.py "$PLAN"
hdr "SEC-10 Twilio 10DLC registration vs the \$15 SMS ceiling"
python3 -I twilio_cost.py
hdr "SEC-11 customer-facing legal duties absent from the plan"
bash legal_probe.sh "$PLAN"
hdr "SEC-12 browser automation of provider UIs (plan lines) vs Shopify ToS (search_evidence.md)"
grep -n -o -E 'isolated Playwright browser jobs when a supported flow needs UI|For vendor signup, create a case[^.]*\.|Use clean, disposable browser sessions' "$PLAN"
grep -n -E 'robot, *$|robot,|automated means' search_evidence.md

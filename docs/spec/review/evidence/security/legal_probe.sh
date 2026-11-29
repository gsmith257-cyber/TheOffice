#!/usr/bin/env bash
# Probe the plan for the customer-facing legal duties an agent-run seller triggers.
P="${1:-$(dirname "$0")/../../upload/Agent_Company_Architecture.md}"
chk(){ local label="$1" re="$2"; local n; n=$(grep -c -i -E "$re" "$P"); printf '%-62s matches=%s' "$label" "$n"; if [ "$n" -gt 0 ]; then printf '  lines=%s' "$(grep -n -i -E "$re" "$P" | cut -d: -f1 | paste -sd, -)"; fi; echo; }
echo "Plan: $P"
echo "-- subscription pilot exists:"; grep -n -o -E 'Research proposes a \$49/month specialist data digest[^.]*\.|Capture spend, visitors, paid orders, refunds and first renewals\.' "$P"
echo "-- duties:"
chk "AI/bot identity disclosure to customers (CA B&P 17941; Utah 13-77)" 'bot disclos|disclose[^.]{0,40}(AI|artificial|automated|bot)|not a human|B\.O\.T|17941'
chk "automatic-renewal consent/cancel (ROSCA 15 USC 8403; CA B&P 17602)" 'automatic.renewal|auto-renew|negative option|ROSCA|17602|click.to.cancel|affirmative consent'
chk "online cancellation mechanism for subscribers" 'cancel(lation)? (online|mechanism|button|flow)|cancel[^.]{0,30}subscri'
chk "FTC reviews/testimonials rule (16 CFR 465) / endorsement guides (16 CFR 255)" '465|testimonial|endorse|fake review|review suppression'
chk "CAN-SPAM: physical postal address / opt-out (15 USC 7704)" 'postal address|physical address|opt-out|unsubscribe|7704'
chk "CAN-SPAM anywhere in the plan" 'CAN-SPAM'
chk "TCPA/SMS express consent (47 USC 227)" 'TCPA|express written consent|consent records'
chk "privacy notice / CCPA for customer data" 'privacy (policy|notice)|CCPA|CPRA'
echo "-- where CAN-SPAM appears:"; grep -n -o -E '\[FTC commercial email guide\]\([^)]*\)' "$P"
echo "-- compliance agent trigger list (line 251):"; sed -n '251p' "$P" | cut -c1-200

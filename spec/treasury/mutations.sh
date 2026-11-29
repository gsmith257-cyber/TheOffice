#!/usr/bin/env bash
# Prove the vectors can fail. Each line below breaks one rule in a temporary copy of model.ts.
# The vectors must reject every mutant. The working tree is never changed.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"

mutations=(
	"cent residuals go to pilot|s/env.unallocated += gap - given;/env.pilot += gap - given;/"
	"the reserve share rounds down|s/ceilDiv(Math.max(cleared, 0)/Math.floor(Math.max(cleared, 0)/"
	"shrink runs in reverse order|s/for (const c of p.shrink_order) {/for (const c of [...p.shrink_order].reverse()) {/"
	"replayed events apply again|s/if (s0.seen.includes(e.id)) return/if (false) return/"
	"an under-run is not returned|s/(r.amount - actual)/0/"
	"ceilings never record use|s/for (const id of ids) next\[id\].used += delta;/for (const id of ids) next[id].used += 0;/"
	"cuts are never restored|s/const back = Math.min(cuts\[c\], gap);/const back = 0;/"
	"receipts do not raise the reserve|s/reserveShare: Math.max(s.reserveShare, shareOf(cleared, p))/reserveShare: s.reserveShare/"
	"settlement lowers the reserve|s/cleared: s.cleared - actual,/cleared: s.cleared - actual, reserveShare: shareOf(s.cleared - actual, p),/"
	"limits follow live free cash|s/Math.floor((s.limitBasis \* l.share_of_free_cash_bps)/Math.floor((freeCash(s, p) * l.share_of_free_cash_bps)/"
	"no velocity cap|s/agentVelocity(s, p, e.at) + e.amount > p.velocity_cap.max_cents/false/"
	"recheck ignores missing cash|s/if (s.cleared < committed(s)) return/if (false) return/"
	"owner spend counts toward the agent velocity cap|s/x.approver !== \"owner\" \&\& within/within/"
)

status=0
for m in "${mutations[@]}"; do
	name="${m%%|*}"
	expr="${m#*|}"
	tmp="$(mktemp -d)"
	cp "$here/model.ts" "$here/vectors.ts" "$here/vectors.json" "$here/policy.launch.json" "$tmp/"
	sed -i "$expr" "$tmp/model.ts"
	if cmp -s "$here/model.ts" "$tmp/model.ts"; then
		echo "FAIL $name: the mutation did not apply"
		status=1
	elif out="$(node "$tmp/vectors.ts" 2>&1)"; then
		echo "FAIL $name: the vectors still pass"
		status=1
	else
		echo "ok   $name: ${out%%$'\n'*}"
	fi
	rm -rf "$tmp"
done
exit $status

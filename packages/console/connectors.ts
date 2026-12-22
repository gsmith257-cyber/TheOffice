// The Accounts page's connectors (docs/spec/03-domain-model.md#connector-lifecycle, L146): each business's connector at a
// provider, where it stands and why, and the owner's Revoke, after which nothing goes through it.
import type pg from "pg";
import { STEP_CONNECTORS } from "../core/connector/lifecycle.ts";
import { named } from "./accounts.ts";
import { csrfField, type Html, h, when } from "./page.ts";

const REASON_MAX = 1000;
export type ConnectorRow = { id: string; provider: string; state: string; business: string; since: string; reason: string | null; purpose: string | null; asked: string | null };

// Every connector that is not revoked, and the ones revoked in the last 30 days, whose access the owner may still have to
// take away.
export async function connectorRows(pool: pg.Pool, entity: string, at: string): Promise<ConnectorRow[]> {
	return (
		await pool.query(
			`select k.id, k.provider, k.state, b.name as business, to_char(l.at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') as since, l.payload ->> 'reason' as reason,
				(select e.payload -> 'proposal' ->> 'purpose' from event e where e.type = 'connector.transitioned' and e.payload ->> 'connector' = k.id and e.payload ? 'proposal' limit 1) as purpose,
				(select o.act from event e join owner_exception o on o.id = e.payload ->> 'owner_exception' where e.type = 'owner.exception_opened' and e.payload ->> 'connector' = k.id and o.cleared_at is null limit 1) as asked
			from connector k join business b on b.id = k.business
			left join lateral (select e.at, e.payload from event e where e.type = 'connector.transitioned' and e.payload ->> 'connector' = k.id order by e.seq desc limit 1) l on true
			where b.entity = $1 and (k.state <> 'revoked' or l.at > $2::timestamptz - interval '30 days') order by k.state = 'revoked', b.name, k.provider, k.id`,
			[entity, at],
		)
	).rows;
}

// What each state means for the owner.
const says = (k: ConnectorRow): string =>
	k.state === "proposed"
		? "A GM asks for it. The Platform lead compares providers and decides."
		: k.state === "approved" && !Object.hasOwn(STEP_CONNECTORS, k.provider)
			? "Approved. A builder adds its adapter first."
			: k.state === "approved" || k.state === "tested"
				? "Being set up. Only its venture's launch tests may run through it."
				: k.state === "live"
					? "Its venture's calls go through it."
					: `Revoked: ${k.reason ?? "no reason is on record"}.`;

const row = (k: ConnectorRow, csrf: string): Html => h`<tr><td class="name" data-label="Connector"><strong>${named(k.provider)}</strong><span class="sub">${k.business}</span></td>
<td data-label="State"><span class="pill${k.state === "live" ? "" : k.state === "revoked" ? " stop" : " warn"}">${k.state}</span>${k.since ? h` <span class="sub">since ${when(k.since)}</span>` : null}</td>
<td class="says" data-label="What that means">${says(k)}${k.purpose ? h`<span class="sub">For: ${k.purpose}</span>` : null}${k.asked ? h`<span class="sub"><a href="/batch">It waits on you in the weekly batch</a>.</span>` : null}</td>
<td class="act">${
	k.state === "revoked"
		? null
		: h`<details class="reject"><summary aria-label="${`${k.state === "proposed" ? "Turn down" : "Revoke"} ${k.business}'s ${named(k.provider)} connector`}">${k.state === "proposed" ? "Turn down" : "Revoke"}</summary><form method="post" action="/accounts/revoke" class="reason">${csrfField(csrf)}<input type="hidden" name="connector" value="${k.id}"><label>Why, for the record<textarea name="reason" rows="2" required maxlength="${REASON_MAX}"></textarea></label><button class="danger">${k.state === "proposed" ? "Turn it down" : "Revoke it now"}</button></form></details>`
}</td></tr>`;

export const connectorsPanel = (rows: readonly ConnectorRow[], csrf: string): Html => h`<section class="panel" id="connectors" aria-labelledby="connectors-title"><h2 id="connectors-title">Connectors</h2>
<p>Each venture has its own connector at a provider, with its own key. Revoke one and nothing goes through it from then on, refunds included. Its venture then needs a new one. To pause it instead, place a stop.</p>
${rows.length ? h`<div class="table-wrap"><table class="connectors"><thead><tr><th scope="col">Connector</th><th scope="col">State</th><th scope="col">What that means</th><th scope="col"><span class="sr">Change</span></th></tr></thead><tbody>${rows.map((k) => row(k, csrf))}</tbody></table></div>` : h`<p class="empty">No venture has a connector yet. A venture's launch plan makes its first ones.</p>`}</section>`;

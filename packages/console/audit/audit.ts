// The console's audit and transcript views (build plan PR-09c, Result; docs/spec/17-audit-and-transcripts.md). The
// audit view reads as office_console: each chain's head, its last segment and its last verification, and every open
// finding as the watchdog reads it. A transcript is never on a page the owner did not ask for with a reason: the read
// goes through control's port, which records `transcript.viewed` before it returns the text.
import type pg from "pg";
import { auditOpen } from "../../control/loop/store.ts";
import type { AuditOpen } from "../../control/loop/watchdog.ts";
import type { LegalEntityId } from "../../core/ids.ts";
import type { OwnerSession } from "../../control/authority/authority.ts";
import { type Html, h, when } from "../page.ts";

export type ChainRow = {
	chain: "accounting" | "general";
	head: { seq: number; hash: string } | null;
	segment: { from_seq: number; to_seq: number; blob: string; at: string } | null;
	verdict: { ok: boolean; seq: number | null; reason: string | null; at: string } | null;
};
export type RunRow = { run: string; role: string; finished_at: string | null; sha256: string | null; trial: boolean };
// hold: an audit hold in force on the entity, which the watchdog places on a broken chain (G-69), or on the
// portfolio, or null.
export type AuditView = { chains: ChainRow[]; open: AuditOpen; hold: { id: string } | null; runs: RunRow[] };

// The owner's read of one transcript through control: refused unless the reader may read it and gave a reason.
export type TranscriptPort = { read(by: OwnerSession, run: string, reason: string): Promise<{ ok: true; text: string } | { ok: false; reason: string }> };

const iso = (t: unknown) => (t instanceof Date ? t : new Date(String(t))).toISOString();

export async function auditView(pool: pg.Pool, entity: LegalEntityId): Promise<AuditView> {
	const latest = async (types: string[]) =>
		new Map(
			(
				await pool.query(
					`select distinct on (payload ->> 'chain') payload ->> 'chain' as chain, type, payload, at from event where entity = $1 and type = any($2) order by payload ->> 'chain', seq desc`,
					[entity, types],
				)
			).rows.map((r) => [String(r.chain), r] as const),
		);
	const [heads, segments, verdicts, open, hold, runs] = await Promise.all([
		pool.query(`select distinct on (chain) chain, seq, hash from event order by chain, seq desc`),
		latest(["audit.segment_written"]),
		latest(["audit.verified", "audit.chain_broken"]),
		auditOpen(pool, entity),
		pool.query(`select id from hold where class = 'audit' and released_at is null and (scope = 'portfolio' or scope = 'entity' and scope_ref = $1) order by placed_at, id limit 1`, [entity]),
		pool.query(`select id, role, finished_at, transcript_sha256, trial from agent_run where entity = $1 order by started_at desc limit 50`, [entity]),
	]);
	const head = new Map(heads.rows.map((r) => [String(r.chain), { seq: Number(r.seq), hash: String(r.hash) }]));
	return {
		chains: (["accounting", "general"] as const).map((chain) => {
			const s = segments.get(chain);
			const v = verdicts.get(chain);
			return {
				chain,
				head: head.get(chain) ?? null,
				segment: s ? { from_seq: Number(s.payload.from_seq), to_seq: Number(s.payload.to_seq), blob: String(s.payload.blob), at: iso(s.at) } : null,
				verdict: v ? { ok: v.type === "audit.verified", seq: v.type === "audit.verified" ? null : Number(v.payload.seq), reason: v.type === "audit.verified" ? null : String(v.payload.reason), at: iso(v.at) } : null,
			};
		}),
		open,
		hold: hold.rows[0] ? { id: String(hold.rows[0].id) } : null,
		runs: runs.rows.map((r) => ({ run: String(r.id), role: String(r.role), finished_at: r.finished_at ? iso(r.finished_at) : null, sha256: r.transcript_sha256 ? String(r.transcript_sha256) : null, trial: Boolean(r.trial) })),
	};
}

const CHAIN = { accounting: "Accounting chain", general: "General chain" } as const;

function chainPanel(c: ChainRow): Html {
	const verdict = !c.verdict
		? h`<span class="pill warn">Not verified yet</span>`
		: c.verdict.ok
			? h`<span class="pill ok">Verified</span> <span class="sub">${when(c.verdict.at)}</span>`
			: h`<span class="pill stop">Broken at seq ${c.verdict.seq}: ${c.verdict.reason?.replaceAll("_", " ")}</span> <span class="sub">${when(c.verdict.at)}</span>`;
	return h`<section class="panel" aria-labelledby="chain-${c.chain}"><h2 id="chain-${c.chain}">${CHAIN[c.chain]}</h2>
<dl class="facts">
<div><dt>Head</dt><dd>${c.head ? h`seq ${c.head.seq} <code class="hash">${c.head.hash.slice(0, 16)}</code>` : "no events"}</dd></div>
<div><dt>Last segment</dt><dd>${c.segment ? h`seq ${c.segment.from_seq} to ${c.segment.to_seq}, <span class="sub">${when(c.segment.at)}</span>` : "none written yet"}</dd></div>
<div><dt>Last verification</dt><dd>${verdict}</dd></div>
</dl></section>`;
}

export function auditPage(v: AuditView, csrf: string): Html {
	const broken = v.open.broken;
	const effects = v.open.unexplained;
	return h`<p class="meta">The audit job anchors each chain in write-once storage and checks it every day. A break or an effect the trail does not explain stays here until it is answered.</p>
${broken.length ? h`<p class="banner refused" role="alert">${broken.map((b) => h`The ${b.chain} chain is broken at seq ${b.seq}. `)}You were alerted. ${v.hold ? "An audit hold pauses new commitments until you release it." : "No audit hold is in force."}</p>` : ""}
${v.hold
	? h`<section class="panel" aria-labelledby="audit-hold"><h2 id="audit-hold">Audit hold</h2>
<p>New commitments wait until you release this hold. ${broken.length ? "A chain is still broken, so releasing it now accepts the break as it stands. Restore the trail and wait for the next verification first, unless you mean that." : "Every chain verifies again, so you can release it."}</p>
<form method="post" action="/audit/release" class="inline"><input type="hidden" name="csrf" value="${csrf}"><input type="hidden" name="hold" value="${v.hold.id}"><button type="submit" class="${broken.length ? "danger" : ""}">Release the audit hold</button></form></section>`
	: ""}
<div class="audit-chains">${v.chains.map(chainPanel)}</div>
<section class="panel" aria-labelledby="unexplained"><h2 id="unexplained">Unexplained effects</h2>
${effects.length
	? h`<div class="table-wrap"><table class="audit-effects"><thead><tr><th scope="col">Provider reference</th><th scope="col">Connector</th><th scope="col">Effect</th><th scope="col">Reported</th></tr></thead><tbody>
${effects.map((e) => h`<tr><th scope="row"><code>${e.ref}</code></th><td data-label="Connector">${e.connector}</td><td data-label="Effect">${e.kind}</td><td data-label="Reported">${when(new Date(e.at).toISOString())}</td></tr>`)}</tbody></table></div>`
	: h`<p class="empty">None open. Every provider effect read so far matches the trail.</p>`}</section>
<section class="panel" aria-labelledby="transcripts"><h2 id="transcripts">Agent transcripts</h2>
<p class="meta">Reading one is recorded in the trail with your reason. Transcripts hold customer data and are kept only for their retention, unless a hold keeps them longer.${v.runs.some((r) => r.trial) ? " A trial tested a changed agent on real work, and nothing it did was kept." : ""}</p>
${v.runs.length
	? h`<div class="table-wrap"><table class="audit-runs"><thead><tr><th scope="col">Run</th><th scope="col">Finished</th><th scope="col">Read</th></tr></thead><tbody>
${v.runs.map((r) => h`<tr><th scope="row"><code>${r.run}</code>${r.trial ? h` <span class="sub">trial</span>` : ""}</th><td data-label="Finished">${r.finished_at ? when(r.finished_at) : h`<span class="sub">running</span>`}</td><td class="read">${r.sha256 ? h`<form method="post" action="/audit/transcript" class="inline"><input type="hidden" name="csrf" value="${csrf}"><input type="hidden" name="run" value="${r.run}"><label>Reason <input name="reason" required maxlength="200"></label><button type="submit">Read</button></form>` : h`<span class="sub">no transcript</span>`}</td></tr>`)}</tbody></table></div>`
	: h`<p class="empty">No agent runs yet.</p>`}</section>`;
}

export function transcriptPage(run: string, text: string): Html {
	return h`<p class="meta">Run <code>${run}</code>. This read is recorded as <code>transcript.viewed</code>. <a href="/audit">Back to the audit view</a></p>
<section class="panel" aria-label="Transcript"><pre class="transcript">${text}</pre></section>`;
}

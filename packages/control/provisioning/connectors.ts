// A business's connectors (docs/spec/03-domain-model.md#connector-lifecycle, L146): a GM proposes one, the Platform lead
// compares providers and approves it, a provisioning step or that approval makes it, a landed call or a sandbox test
// tests it, the owner's clear of its vault exception lets it go live, and the owner, the Platform lead, Compliance or the
// venture's teardown revokes it. Each function runs on the caller's open transaction, under the chain heads.
import type pg from "pg";
import type { RoleTitle } from "../../core/authority/kinds.ts";
import { manifestFor } from "../../core/connector/account.ts";
import { type ConnectorState, nextMove, STEP_CONNECTORS } from "../../core/connector/lifecycle.ts";
import { parseManifest } from "../../core/connector/manifest.ts";
import { secretName } from "../../core/connector/secret-name.ts";
import { type BusinessId, type LegalEntityId, newId, type OwnerExceptionId, type RoleId } from "../../core/ids.ts";
import type { Instant } from "../../core/treasury/keys.ts";
import { CLOSING } from "../../core/ventures/lifecycle.ts";
import type { OwnerSession } from "../authority/authority.ts";
import { termsAllow } from "../research/terms.ts";

type Db = pg.ClientBase;
// `role` signs the events, and null is control itself.
export type Ctx = { entity: LegalEntityId; role: RoleId | null; at: Instant; session?: OwnerSession };
export type Outcome<T> = { ok: true; value: T } | { ok: false; reason: string; message?: string };
type Connector = { id: string; business: BusinessId; provider: string; state: ConnectorState; business_state: string };
const refuse = (reason: string, message?: string) => ({ ok: false as const, reason, ...(message ? { message } : {}) });

// Sandbox tests that failed this often revoke the connector.
const FAILURES = 3;
const REVOKERS: readonly RoleTitle[] = ["owner", "platform_lead", "compliance"];

// The secrets a provider's manifest names and how its access is taken away, read once. A provider with no manifest, such
// as gitlab-runner, has neither.
const access = new Map<string, { secrets: readonly string[]; revocation: string } | null>();
function accessOf(provider: string) {
	if (!access.has(provider)) {
		const raw = manifestFor(provider);
		const m = raw === undefined ? null : parseManifest(raw);
		if (m && !m.ok) throw new Error(`the ${provider} manifest: ${m.errors.join("; ")}`);
		access.set(provider, m ? { secrets: m.value.auth.secrets, revocation: m.value.revocation } : null);
	}
	return access.get(provider)!;
}

async function append(c: Db, x: Ctx, type: string, business: BusinessId, payload: object): Promise<string> {
	const id = newId("event");
	await c.query("select append_event($1, $2, $3, $4, (select id from policy_version where entity = $3 order by version desc limit 1), $5, $6)", [id, type, x.entity, business, payload, x.role]);
	return id;
}
const transition = (c: Db, x: Ctx, k: Pick<Connector, "id" | "business" | "provider">, from: ConnectorState | null, to: ConnectorState, more: object) =>
	append(c, x, "connector.transitioned", k.business, { connector: k.id, provider: k.provider, from, to, ...more, ...(x.session ? { session: x.session } : {}) });

async function lock(c: Db, x: Ctx, id: string): Promise<Connector | undefined> {
	return (await c.query("select k.id, k.business, k.provider, k.state, b.state as business_state from connector k join business b on b.id = k.business where k.id = $1 and b.entity = $2 for update of k", [id, x.entity])).rows[0];
}

// An owner exception about a connector, due in a week.
async function ask(c: Db, x: Ctx, k: Pick<Connector, "id" | "business">, act: string, more: object): Promise<void> {
	const ox = newId("owner_exception") as OwnerExceptionId;
	await c.query("insert into owner_exception (id, business, deadline, act) values ($1, $2, $3::timestamptz + interval '7 days', $4)", [ox, k.business, x.at, act]);
	await append(c, x, "owner.exception_opened", k.business, { owner_exception: ox, act, connector: k.id, ...more });
}

// The owner's clear of a connector's vault exception (L61 C), which records its bootstrap (L74).
const CLEARED = `select x.id from event o join event x on x.entity = o.entity and x.type = 'owner.exception_cleared' and x.payload ->> 'owner_exception' = o.payload ->> 'owner_exception'
	where o.entity = $1 and o.type = 'owner.exception_opened' and o.payload ->> 'connector' = $2 and o.payload ? 'secrets' and not (x.payload ? 'withdrawn') order by x.at, x.chain, x.seq limit 1`;

// The first call at a connector that landed: a capability call whose request executed with its effect, or a preview
// call whose revision the executor recorded as previewed.
const LANDED = `select p.id from event p where p.entity = $1 and p.type = 'provider.called' and p.payload ->> 'connector' = $2
	and (exists (select from event x where x.entity = $1 and x.type = 'action.executed' and x.payload ->> 'action_request' = p.payload ->> 'action_request' and x.payload ->> 'trigger' in ('effect_confirmed', 'effect_found'))
		or exists (select from event v where v.entity = $1 and v.type = 'release.previewed' and v.business = p.business and v.payload ->> 'revision' = p.payload ->> 'preview'))
	order by p.at, p.chain, p.seq limit 1`;

// Each move the lifecycle allows from `landed`, one event each, naming the same evidence. `cleared`: the owner's clear
// of the connector's vault exception, the evidence of a bootstrap provider's move to live (L74).
async function move(c: Db, x: Ctx, k: Pick<Connector, "id" | "business" | "provider" | "state">, landed: boolean, evidence: string, cleared?: string): Promise<ConnectorState> {
	let from = k.state;
	for (let to = nextMove(k.provider, from, landed, cleared !== undefined); to; to = nextMove(k.provider, from, landed, cleared !== undefined)) {
		await c.query("update connector set state = $2 where id = $1", [k.id, to]);
		await transition(c, x, k, from, to, { evidence: to === "live" && STEP_CONNECTORS[k.provider]?.bootstrap && cleared ? cleared : evidence });
		from = to;
	}
	return from;
}

// A done plan step made the business's connector of `provider`: it goes approved, unless the business has one that is
// past proposed and not revoked. A provider with no call of its own moves on at once. The executor loads the connector
// only once the vault holds every secret its manifest names, and only the owner puts them there, so one owner exception
// asks for them by the name each has in Key Vault (L61 C, L165). A connector the Platform lead approved before is asked for here too, once.
export async function approveFromStep(c: Db, x: Ctx, business: BusinessId, provider: string, evidence: string): Promise<void> {
	const had = (await c.query("select id, state from connector where business = $1 and provider = $2 and state <> 'revoked' order by state = 'proposed' limit 1 for update", [business, provider])).rows[0] as { id: string; state: ConnectorState } | undefined;
	const k = { id: had?.id ?? newId("connector"), business, provider, state: "approved" as const };
	if (!had || had.state === "proposed") {
		if (had) await c.query("update connector set state = 'approved' where id = $1", [k.id]);
		else await c.query("insert into connector (id, business, provider, state) values ($1, $2, $3, 'approved')", [k.id, business, provider]);
		await transition(c, x, k, "proposed", "approved", { evidence });
		await move(c, x, k, false, evidence);
	} else if (had.state !== "approved") return;
	const secrets = accessOf(provider)?.secrets ?? [];
	if (!secrets.length || (await c.query("select from event where entity = $1 and type = 'owner.exception_opened' and payload ->> 'connector' = $2 and payload ? 'secrets'", [x.entity, k.id])).rowCount) return;
	await ask(c, x, k, `${provider} connector ${k.id}: store its secrets in the executor's Key Vault, each tagged environment with this environment's name: ${secrets.map((ref) => secretName(k.id, ref)).join(", ")}.`, { secrets });
}

// control's minute: each approved or tested connector moves on from its first call that landed, and a proposal of a
// venture that closes is turned down. Safe to run again.
export async function moveLanded(c: Db, x: Ctx): Promise<{ connector: string; provider: string; to: ConnectorState }[]> {
	const stale = await c.query("select k.id from connector k join business b on b.id = k.business where b.entity = $1 and k.state = 'proposed' and b.state = any ($2) order by k.id", [x.entity, CLOSING]);
	for (const { id } of stale.rows) await revoke(c, x, id, "the venture is closing");
	const rows = (await c.query("select k.id, k.business, k.provider, k.state from connector k join business b on b.id = k.business where b.entity = $1 and k.provider = any($2) and k.state in ('approved', 'tested') order by k.id for update of k", [x.entity, Object.keys(STEP_CONNECTORS)])).rows as Connector[];
	const moved: { connector: string; provider: string; to: ConnectorState }[] = [];
	for (const k of rows) {
		const call = (await c.query(LANDED, [x.entity, k.id])).rows[0]?.id as string | undefined;
		if (!call) continue;
		const to = await move(c, x, k, true, call, (await c.query(CLEARED, [x.entity, k.id])).rows[0]?.id);
		if (to !== k.state) moved.push({ connector: k.id, provider: k.provider, to });
	}
	return moved;
}

// Proposing and deciding ----------------------------------------------------------------------------------------------

export type Proposal = { provider: string; purpose: string; hours_saved_month: number; saved_cents_month: number; projected_use: string; scopes: readonly string[] };
// A GM's proposal (docs/spec/08-connectors.md#finding-and-reusing-connectors). A provider the company already has an
// adapter for needs none: a plan step connects it.
export async function propose(c: Db, x: Ctx, business: BusinessId, p: Proposal): Promise<Outcome<{ connector: string }>> {
	if (Object.hasOwn(STEP_CONNECTORS, p.provider)) return refuse("made_by_a_plan_step", `the company has a ${p.provider} adapter: submit provisioning.plan with a ${STEP_CONNECTORS[p.provider]!.step} step whose connector is ${p.provider}`);
	if (manifestFor(p.provider) !== undefined) return refuse("company_account", `${p.provider} is the company's own account, which the executor uses for every venture`);
	if (p.hours_saved_month + p.saved_cents_month === 0) return refuse("saves_nothing", "state the hours or the dollars it saves a month");
	if (!p.scopes.length) return refuse("no_scopes", "name the least it must be allowed to do");
	const b = (await c.query("select state from business where id = $1 and entity = $2", [business, x.entity])).rows[0];
	if (!b) return refuse("unknown_business");
	if (CLOSING.includes(b.state)) return refuse("venture_closing");
	const had = (await c.query("select id, state from connector where business = $1 and provider = $2 and state <> 'revoked'", [business, p.provider])).rows[0];
	if (had) return refuse("already_connected", `${had.id} is ${had.state}`);
	const k = { id: newId("connector"), business, provider: p.provider };
	await c.query("insert into connector (id, business, provider, state) values ($1, $2, $3, 'proposed')", [k.id, business, p.provider]);
	const { provider: _, ...proposal } = p;
	await transition(c, x, k, null, "proposed", { proposal });
	return { ok: true, value: { connector: k.id } };
}

export type Compared = { provider: string; monthly_cents: number; source: string; note: string };
export type Approval = { comparison: readonly Compared[]; terms_case: string; request?: string };
// The Platform lead's approval of a proposal: its provider beside at least one other way, the vendor's terms as
// Compliance or the owner decided them, and the funding of what it costs.
export async function approve(c: Db, x: Ctx, id: string, a: Approval): Promise<Outcome<{ connector: string; state: ConnectorState }>> {
	const k = await lock(c, x, id);
	if (!k) return refuse("unknown_connector");
	if (k.state !== "proposed") return refuse("wrong_state", `it is ${k.state}`);
	const chosen = a.comparison.find((p) => p.provider === k.provider);
	if (!chosen || !a.comparison.some((p) => p.provider !== k.provider)) return refuse("not_compared", `compare ${k.provider} with at least one other way, and doing without counts as one, named none`);
	if (!(await termsAllow(c, x.entity, a.terms_case))) return refuse("terms_not_reviewed", "terms_case is a decided case with the reason vendor_terms that allows automated access, use by agents and commercial use");
	const funded = a.request
		? (await c.query("select from action_request q join task t on t.id = q.task where q.id = $1 and q.action ->> 'kind' = 'purchase' and q.action ->> 'business' = $2 and q.state in ('approved', 'ready', 'executing', 'succeeded', 'ambiguous')", [a.request, k.business])).rowCount
		: 0;
	if (chosen.monthly_cents > 0 && !funded) return refuse("not_funded", "request names the venture's approved purchase of it");
	await c.query("update connector set state = 'approved' where id = $1", [k.id]);
	await transition(c, x, k, "proposed", "approved", { comparison: a.comparison, terms_case: a.terms_case, ...(a.request ? { request: a.request } : {}) });
	return { ok: true, value: { connector: k.id, state: "approved" } };
}

// The Platform lead's word on the adapter's sandbox tests with synthetic data. An incubating venture's connector is
// tested by its first call that lands instead (L52), and one that needs no secret goes live with its step. A tested
// connector goes live once the owner has cleared its vault exception, before the test or after it.
export async function tested(c: Db, x: Ctx, id: string, passed: boolean, evidence: string): Promise<Outcome<{ connector: string; state: ConnectorState }>> {
	const k = await lock(c, x, id);
	if (!k) return refuse("unknown_connector");
	if (k.state !== "approved") return refuse("wrong_state", `it is ${k.state}`);
	if (STEP_CONNECTORS[k.provider]?.step !== "configure") return refuse("no_adapter", `the executor has no adapter for ${k.provider} that a sandbox test covers`);
	if (k.business_state === "incubating") return refuse("tested_by_its_first_call", "an incubating venture's launch tests test its connectors");
	if (!passed) {
		await transition(c, x, k, "approved", "approved", { failed: true, evidence });
		const { n } = (await c.query("select count(*)::int as n from event where entity = $1 and type = 'connector.transitioned' and payload ->> 'connector' = $2 and payload ? 'failed'", [x.entity, k.id])).rows[0];
		if (n >= FAILURES) return revoke(c, x, k.id, `its sandbox tests failed ${n} times`);
		return { ok: true, value: { connector: k.id, state: "approved" } };
	}
	await c.query("update connector set state = 'tested' where id = $1", [k.id]);
	const event = await transition(c, x, k, "approved", "tested", { tests: evidence });
	const cleared = (await c.query(CLEARED, [x.entity, k.id])).rows[0]?.id as string | undefined;
	return { ok: true, value: { connector: k.id, state: cleared ? await move(c, x, { ...k, state: "tested" }, true, event, cleared) : "tested" } };
}

// Revoking ------------------------------------------------------------------------------------------------------------

// From its commit no call goes through the connector: the executor reads the row again before each one. An open ask for
// its secrets is withdrawn. Where the owner had put them in the vault, one exception asks the owner to take the access
// away at the provider, which no agent can. `also` is what the plan's step says to remove with it.
export async function revoke(c: Db, x: Ctx, id: string, reason: string, also?: string): Promise<Outcome<{ connector: string; state: ConnectorState }>> {
	const k = await lock(c, x, id);
	if (!k) return refuse("unknown_connector");
	if (k.state === "revoked") return refuse("wrong_state", "it is revoked");
	if (x.role && !(await c.query("select from role where id = $1 and business is null and name = any ($2)", [x.role, REVOKERS])).rowCount) return refuse("not_yours");
	await c.query("update connector set state = 'revoked' where id = $1", [k.id]);
	await transition(c, x, k, k.state, "revoked", { reason });
	const open = await c.query(
		"update owner_exception o set cleared_at = $3 from event e where e.entity = $1 and e.type = 'owner.exception_opened' and e.payload ->> 'connector' = $2 and o.id = e.payload ->> 'owner_exception' and o.cleared_at is null returning o.id",
		[x.entity, k.id, x.at],
	);
	for (const o of open.rows) await append(c, x, "owner.exception_cleared", k.business, { owner_exception: o.id, withdrawn: true, connector: k.id });
	const a = accessOf(k.provider);
	if (a?.secrets.length && (await c.query(CLEARED, [x.entity, k.id])).rowCount)
		await ask(c, x, k, `${k.provider} connector ${k.id} is revoked. Take its access away at the provider (${a.revocation}), and delete its secrets from the vault: ${a.secrets.map((ref) => secretName(k.id, ref)).join(", ")}.${also ? ` The venture is closing, so also: ${also}.` : ""}`, { revoked: true });
	return { ok: true, value: { connector: k.id, state: "revoked" } };
}

// A plan step that made a connector comes down: its business's connectors of the provider are revoked, unless another
// step of the business still stands on one. True once no access is left for the owner to take away.
export async function retire(c: Db, x: Ctx, s: { business: BusinessId; provider: string; plan: string; step: string; teardown: string }): Promise<boolean> {
	const other = `select from provisioning_plan p join provisioning_step t on t.plan = p.id join lateral jsonb_array_elements(p.body -> 'steps') d on d ->> 'id' = t.step
		where p.business = $1 and d ->> 'connector' = $2 and t.state = 'done' and t.teardown <> 'done' and (p.id, t.step) <> ($3, $4)`;
	if ((await c.query(other, [s.business, s.provider, s.plan, s.step])).rowCount) return true;
	for (const { id } of (await c.query("select id from connector where business = $1 and provider = $2 and state <> 'revoked' order by id", [s.business, s.provider])).rows) await revoke(c, x, id, "its venture's teardown", s.teardown);
	const left = "select from connector k join event e on e.entity = $1 and e.type = 'owner.exception_opened' and e.payload ->> 'connector' = k.id and e.payload ? 'revoked' join owner_exception o on o.id = e.payload ->> 'owner_exception' and o.cleared_at is null where k.business = $2 and k.provider = $3";
	return !(await c.query(left, [x.entity, s.business, s.provider])).rowCount;
}

// What the owner may do to a connector from the console, with their session on its event.
export type ConnectorPort = { revoke(x: { connector: string; reason: string; at: Instant; session?: OwnerSession }): Promise<Outcome<{ connector: string; state: ConnectorState }>> };
export const connectorPort = (pool: pg.Pool, entity: LegalEntityId, owner: RoleId): ConnectorPort => ({
	revoke: async ({ connector, reason, at, session }) => {
		const c = await pool.connect();
		try {
			await c.query("begin");
			await c.query("select lock_chain_heads()");
			const r = await revoke(c, { entity, role: owner, at, ...(session ? { session } : {}) }, connector, reason);
			await c.query("commit");
			return r;
		} catch (e) {
			await c.query("rollback");
			throw e;
		} finally {
			c.release();
		}
	},
});

// The company's setup, which the operator runs once before control's first start (docs/runbooks/first-pilot.md). A new
// database holds no company, and a production control refuses to start until the owner signed a treasury policy and the
// owner decisions (G-31), which the console can only take from a control that runs. Three steps, so the owner's private
// key never meets the database:
//   DATABASE_URL=<control's URL> node packages/control/loop/setup.ts open "<legal name>" [--director] > records.json
//   node packages/control/loop/setup.ts sign records.json <owner private key PEM> > signed.json
//   DATABASE_URL=<control's URL> OWNER_PUBLIC_KEY=<pem> node packages/control/loop/setup.ts record signed.json
// Between the first and the second, the owner reads records.json and corrects each decision's answer and dates. Each
// step may run again: `open` adds only what is missing and drafts only what the owner has not signed, and `record`
// records nothing twice. --director adds the director role once the owner activates it.
import { createPrivateKey, createPublicKey, generateKeyPairSync, type KeyObject } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { DELEGATIONS_KEYS } from "../../core/authority/delegations.ts";
import type { RoleTitle } from "../../core/authority/kinds.ts";
import { type IsoDay, OWNER_DECISION_IDS, type OwnerDecisions, parseOwnerDecisions } from "../../core/authority/owner-decisions.ts";
import { signDocument } from "../../core/authority/signed.ts";
import { type LegalEntityId, newId } from "../../core/ids.ts";
import { parsePolicy } from "../../core/treasury/policy.ts";
import { authority } from "../authority/authority.ts";
import { deciders, nextOf } from "../authority/delegations.ts";
import { REPO } from "../tasks/load.ts";
import { openTreasury } from "../treasury/treasury.ts";

// Every role of docs/spec/04-authority.md#roles-at-launch that belongs to the company and is active at launch.
export const COMPANY_ROLES: readonly RoleTitle[] = ["owner", "ceo", "research_lead", "controller", "compliance", "independent_reviewer", "platform_lead"];

type Body = Record<string, unknown>;
// What the owner has still to sign. Null: signed already.
export type Records = { entity: LegalEntityId; policy: Body | null; decisions: Body | null; delegations: Body | null };
export type Signed = { entity: LegalEntityId; policy: string | null; decisions: string | null; delegations: string | null };

const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const isoDay = (y: number, m: number, d: number) => `${y}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}` as IsoDay;

// The charter's answers as a draft of the owner's record: each decision's text without its links, the day it says it was
// decided, else today, and a review a year from today.
export function charterDecisions(charter: string, today: IsoDay): OwnerDecisions {
	const review = isoDay(Number(today.slice(0, 4)) + 1, Number(today.slice(5, 7)), Math.min(28, Number(today.slice(8, 10))));
	const out: OwnerDecisions = {};
	for (const [, id, answer = ""] of charter.matchAll(/^\| (O-\d+) \|[^|]*\| decided[^|]*\| (.*) \|$/gm)) {
		const day = /decided(?: by the owner)?(?: on)? (\d{1,2}) ([A-Z][a-z]+) (\d{4})/i.exec(answer);
		const month = day ? MONTHS.indexOf(day[2] as string) + 1 : 0;
		out[id as keyof OwnerDecisions] = { answer: answer.replace(/\[([^\]]*)\]\([^)]*\)/g, "$1"), decided_on: month ? isoDay(Number(day?.[3]), month, Number(day?.[1])) : today, review_on: review };
	}
	return out;
}

// Open the company: its entity, its roles and its treasury, each only if missing. A database holds one company, since a
// company role belongs to no entity.
export async function openCompany(pool: pg.Pool, x: { name: string; director?: boolean }): Promise<LegalEntityId> {
	const c = await pool.connect();
	let entity: LegalEntityId;
	try {
		await c.query("begin");
		await c.query("select pg_advisory_xact_lock(hashtext('theoffice setup'))");
		const [have, other] = (await c.query("select id, name from entity order by id")).rows;
		if (other) throw new Error("this database holds more than one entity");
		if (have && have.name !== x.name) throw new Error(`this database's company is ${have.name}, not ${x.name}`);
		entity = have?.id ?? newId("legal_entity");
		if (!have) await c.query("insert into entity (id, name) values ($1, $2)", [entity, x.name]);
		const held = new Set((await c.query("select name from role where business is null")).rows.map((r) => r.name));
		for (const title of [...COMPANY_ROLES, ...(x.director ? ["director"] : [])]) if (!held.has(title)) await c.query("insert into role (id, business, name) values ($1, null, $2)", [newId("role"), title]);
		await c.query("commit");
	} catch (e) {
		await c.query("rollback");
		throw e;
	} finally {
		c.release();
	}
	await openTreasury(pool, entity);
	return entity;
}

// What the owner has still to sign, as the bodies the next step signs.
export async function draftRecords(pool: pg.Pool, entity: LegalEntityId, now: string, from: { policy: Body; charter: string }): Promise<Records> {
	const signed = async (table: "policy_version" | "owner_decision_record") => (await pool.query(`select from ${table} where entity = $1 limit 1`, [entity])).rowCount !== 0;
	const delegations = (await deciders(pool, entity)).flatMap((d) => nextOf(entity, d, d.waiting, false));
	return {
		entity,
		policy: (await signed("policy_version")) ? null : { editor: "owner", effective_at: now, policy: { ...from.policy, entity } },
		decisions: (await signed("owner_decision_record")) ? null : { decisions: charterDecisions(from.charter, now.slice(0, 10) as IsoDay), editor: "owner", effective_at: now },
		delegations: delegations.length ? { delegations, entity } : null,
	};
}

// Sign what the owner has still to sign, with the owner key. It checks each body first, so a slip in an edited file is
// named here and not after the key is put away.
export function signRecords(r: Records, key: KeyObject): Signed {
	const problems: string[] = [];
	if (r.policy) {
		const p = parsePolicy(r.policy.policy);
		if (!p.ok) problems.push(...p.errors.map((e) => `policy: ${e}`));
	}
	if (r.decisions) {
		const d = parseOwnerDecisions(r.decisions.decisions);
		if (!d.ok) problems.push(...d.errors.map((e) => `decisions: ${e}`));
		else problems.push(...OWNER_DECISION_IDS.filter((id) => !d.value[id]).map((id) => `decisions: ${id} is missing`));
	}
	if (r.delegations && Object.keys(r.delegations).sort().join() !== DELEGATIONS_KEYS.join()) problems.push(`delegations: must hold exactly ${DELEGATIONS_KEYS.join(", ")}`);
	if (problems.length) throw new Error(problems.join("\n"));
	const sign = (b: Body | null) => (b ? signDocument(b, key) : null);
	return { entity: r.entity, policy: sign(r.policy), decisions: sign(r.decisions), delegations: sign(r.delegations) };
}

// Record what the owner signed, through authority's own checks, and say what a production start would still refuse.
export async function recordSigned(pool: pg.Pool, s: Signed, ownerKey: KeyObject, today: IsoDay): Promise<{ recorded: string[]; refused: string[]; start: string[] }> {
	// Authority signs capabilities with this key, and setup issues none.
	const signingKey = generateKeyPairSync("ed25519").privateKey;
	const a = authority({ pool, entity: s.entity, ownerKey, signingKey, operating: JSON.parse(readFileSync(join(REPO, "spec/policy/operating.launch.json"), "utf8")), claims: async () => new Map() });
	const [recorded, refused]: [string[], string[]] = [[], []];
	const step = async (what: string, doc: string | null, had: Promise<pg.QueryResult> | null, run: (doc: string) => Promise<{ ok: true; value: unknown } | { ok: false; reason: string }>) => {
		if (doc === null || (await had)?.rowCount) return;
		const r = await run(doc);
		if (r.ok) recorded.push(what);
		else refused.push(`${what}: ${r.reason}`);
	};
	await step("policy", s.policy, s.policy ? pool.query("select from policy_version where entity = $1 and signature = $2", [s.entity, JSON.parse(s.policy).signature]) : null, (doc) => a.publishPolicy(doc));
	await step("decisions", s.decisions, s.decisions ? pool.query("select from owner_decision_record where entity = $1 and document = $2", [s.entity, s.decisions]) : null, (doc) => a.signOwnerDecisions(doc));
	await step("delegations", s.delegations, null, (doc) => a.delegate(doc));
	return { recorded, refused, start: await a.startRefusals("production", today) };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
	const [step, ...args] = process.argv.slice(2);
	const usage = () => {
		console.error('usage: setup.ts open "<legal name>" [--director] | sign <records.json> <owner private key PEM> | record <signed.json>');
		process.exit(2);
	};
	const text = (path: string | undefined) => (path ? readFileSync(path, "utf8") : usage()) as string;
	const db = async <T>(body: (pool: pg.Pool) => Promise<T>): Promise<T> => {
		if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is unset: give control's own URL");
		const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 2 });
		try {
			return await body(pool);
		} finally {
			await pool.end();
		}
	};
	const print = (v: unknown) => console.log(JSON.stringify(v, null, "\t"));
	try {
		if (step === "open") {
			const name = args.find((a) => !a.startsWith("--"));
			if (!name) usage();
			const now = new Date().toISOString();
			const out = await db(async (pool) => {
				const entity = await openCompany(pool, { name: name as string, director: args.includes("--director") });
				return draftRecords(pool, entity, now, { policy: JSON.parse(readFileSync(join(REPO, "spec/treasury/policy.launch.json"), "utf8")), charter: readFileSync(join(REPO, "docs/spec/01-charter.md"), "utf8") });
			});
			print(out);
			console.error(`ENTITY=${out.entity}`);
		} else if (step === "sign") {
			const records = JSON.parse(text(args[0])) as Records;
			print(signRecords(records, createPrivateKey(text(args[1]))));
		} else if (step === "record") {
			const signed = JSON.parse(text(args[0])) as Signed;
			const key = createPublicKey(text(process.env.OWNER_PUBLIC_KEY));
			const r = await db((pool) => recordSigned(pool, signed, key, new Date().toISOString().slice(0, 10) as IsoDay));
			print(r);
			if (r.refused.length || r.start.length) process.exitCode = 1;
		} else usage();
	} catch (e) {
		console.error(`setup: ${e instanceof Error ? e.message : String(e)}`);
		process.exitCode = 1;
	}
}

// Generate grants.sql from grants.json (gate G-21). migrate.ts applies it after the migrations on every run.
//   node packages/db/grants.ts          rewrite grants.sql
//   node packages/db/grants.ts --check  fail if the committed grants.sql is stale or the data disagrees with the spec
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const PRIVILEGES = ["SELECT", "INSERT", "UPDATE", "DELETE", "TRUNCATE"] as const;
export type Privilege = (typeof PRIVILEGES)[number];
export type Grant = { privilege: Privilege; columns: string[] | null };
export type Matrix = {
	owner: string;
	roles: string[];
	tables: Record<string, Record<string, string[]>>;
	functions: Record<string, string[]>;
	action_request_types: string[];
	event_types: Record<string, string[]>;
};

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "../..");
export const OUTPUT = join(here, "grants.sql");
const SECURITY = "docs/spec/07-security.md";
const CONSTRAINTS = new Set(["primary", "unique", "check", "foreign", "constraint", "exclude"]);
const PROCESS_TABLES = [
	["docs/spec/02-architecture.md", "| Process | Package | Postgres role | Writes |"],
	["docs/spec/07-security.md", "| Process | Network egress | Credentials | Can change |"],
] as const;
export const matrix: Matrix = JSON.parse(readFileSync(join(here, "grants.json"), "utf8"));
const operating = JSON.parse(readFileSync(join(root, "spec/policy/operating.launch.json"), "utf8"));
export const accountingTypes: string[] = operating.audit.accounting_event_types;
// The fan-out caps the task trigger enforces (0027): grants.sql writes them into fan_out_limit on every run.
const fanOut: { children_per_task: number; tree_depth: number } = operating.loop.fan_out;
// G-18's default limits, which the proposal trigger holds a default to (0040): grants.sql writes them into
// owner_capital_default on every run.
const ownerCapital: Record<"downside_limit_cents" | "concentration_limit_bps", number> = operating.ventures.owner_capital;

// Each table's columns, as the CREATE TABLE statements in the migrations declare them, one per line,
// then each ALTER TABLE ... ADD COLUMN in migration order.
export const schemaColumns: Record<string, string[]> = {};
for (const f of readdirSync(join(here, "migrations")).filter((f) => f.endsWith(".sql")).sort())
	for (const [, created = "", body = "", altered = "", column = ""] of readFileSync(join(here, "migrations", f), "utf8").matchAll(/^create table (\w+) \(\n([\s\S]*?)\n\);|^alter table (\w+) add column (\w+) /gm))
		if (created) schemaColumns[created] = [...body.matchAll(/^\t(\w+) /gm)].map((c) => c[1] ?? "").filter((c) => !CONSTRAINTS.has(c));
		else (schemaColumns[altered] ??= []).push(column);

// The writes each process role may make, derived from the "Who writes each table" rows of 07-security:
// the writer cell names the role, and its "only `a`, `b` and `c`" names the columns. A cell that names
// no process role is "nobody", the migrations, or a function. Anything else is an error.
export function specWrites(): { writes: Record<string, Record<string, string[]>>; errors: string[] } {
	const sec = readFileSync(join(root, SECURITY), "utf8").split("### Who writes each table\n")[1]?.split("\n## ")[0] ?? "";
	const writes: Record<string, Record<string, string[]>> = {};
	const errors: string[] = [];
	for (const row of sec.split("\n").filter((l) => /^\| `\w+` \|/.test(l))) {
		const [table = "", ...cells] = row.slice(2, -2).split(" | ").map((c) => c.trim());
		const name = table.replaceAll("`", "");
		const cell: Record<string, string[]> = (writes[name] = {});
		cells.forEach((text, i) => {
			const privilege = i === 0 ? "INSERT" : "UPDATE";
			const m = /^`(\w+)`(?:, only (`\w+`(?:(?:, | and )`\w+`)*))?(?:,|\.|$)/.exec(text);
			if (!m) {
				if (!/^(nobody\b|the migrations?\b|the migration runner\b|`\w+\(\)`)/.test(text)) errors.push(`${SECURITY}: cannot read the ${privilege} writer of ${name}: ${text}`);
				return;
			}
			const role = `office_${m[1]}`;
			if (!matrix.roles.includes(role)) return void errors.push(`${SECURITY}: ${name} names ${m[1]}, which is not a process role`);
			const columns = m[2] ? [...m[2].matchAll(/`(\w+)`/g)].map((c) => c[1]).join(", ") : "";
			(cell[role] ??= []).push(columns ? `${privilege} (${columns})` : privilege);
		});
	}
	return { writes, errors };
}

export function parseGrant(g: string): Grant | undefined {
	const m = /^(SELECT|INSERT|UPDATE|DELETE|TRUNCATE)(?: \(([a-z0-9_]+(?:, [a-z0-9_]+)*)\))?$/.exec(g);
	return m ? { privilege: m[1] as Privilege, columns: m[2]?.split(", ") ?? null } : undefined;
}

export const inserterOf = new Map(Object.entries(matrix.event_types).flatMap(([role, types]) => types.map((t) => [t, role] as const)));

export function problems(): string[] {
	const m = matrix;
	const out: string[] = [];
	const roles = new Set(m.roles);
	const spec = specWrites();
	out.push(...spec.errors);
	for (const table of new Set([...Object.keys(m.tables), ...Object.keys(spec.writes)])) {
		if (!m.tables[table]) out.push(`${table}: ${SECURITY} has a who-writes row, and grants.json has no table`);
		if (!spec.writes[table]) out.push(`${table}: in grants.json with no who-writes row in ${SECURITY}`);
		const cells = m.tables[table] ?? {};
		for (const [role, grants] of Object.entries(cells)) {
			if (!roles.has(role)) out.push(`${table}: unknown role ${role}`);
			for (const g of grants) {
				const p = parseGrant(g);
				if (!p) out.push(`${table}.${role}: unknown privilege ${g}`);
				for (const c of p?.columns ?? []) if (!schemaColumns[table]?.includes(c)) out.push(`${table}.${role}: ${g} names ${c}, which is not a column of ${table} in the migrations`);
			}
		}
		for (const role of roles) {
			const got = (cells[role] ?? []).filter((g) => parseGrant(g)?.privilege !== "SELECT").sort();
			const want = [...(spec.writes[table]?.[role] ?? [])].sort();
			if (got.join("; ") !== want.join("; ")) out.push(`${table}.${role}: grants.json writes [${got.join("; ")}], and the who-writes row says [${want.join("; ")}]`);
		}
	}
	for (const [doc, header] of PROCESS_TABLES) {
		const text = readFileSync(join(root, doc), "utf8");
		const rows = text.slice(text.indexOf(header)).split("\n\n")[0]?.split("\n") ?? [];
		for (const role of roles) {
			const row = rows.find((r) => r.startsWith(`| \`${role.replace("office_", "")}\` |`));
			const said = row?.slice(row.lastIndexOf(" | ", row.length - 3)).toLowerCase() ?? "";
			if (said.includes("#who-writes-each-table")) continue;
			for (const [table, cells] of Object.entries(spec.writes))
				if (cells[role] && !said.includes(table) && !said.includes(table.replaceAll("_", " "))) out.push(`${doc}: the ${role} row of its process table leaves out ${table}, which ${SECURITY} lets it write`);
		}
	}
	for (const f of readdirSync(join(root, "docs/spec")).filter((f) => f.endsWith(".md")))
		for (const [, table = "", column = ""] of readFileSync(join(root, "docs/spec", f), "utf8").matchAll(/`UPDATE (\w+) SET (\w+)/g))
			if (!schemaColumns[table]?.includes(column)) out.push(`docs/spec/${f}: UPDATE ${table} SET ${column} names no column of the migrations`);
	for (const role of [...Object.keys(m.event_types), ...Object.values(m.functions).flat()]) if (!roles.has(role)) out.push(`unknown role ${role}`);
	const listed = Object.values(m.event_types).flat();
	for (const t of new Set(listed.filter((t, i) => listed.indexOf(t) !== i))) out.push(`${t} maps to more than one role`);
	const doc = readFileSync(join(root, "docs/spec/03-domain-model.md"), "utf8");
	const launch = [...(doc.split("The launch event types:\n\n")[1]?.split("\n")[0] ?? "").matchAll(/`([a-z_.]+)`/g)].map((x) => x[1] ?? "");
	for (const t of launch) if (!inserterOf.has(t)) out.push(`launch event type ${t} has no inserting role`);
	for (const t of inserterOf.keys()) if (!launch.includes(t)) out.push(`${t} is not a launch event type in docs/spec/03-domain-model.md`);
	for (const t of accountingTypes) if (!inserterOf.has(t)) out.push(`accounting event type ${t} has no inserting role`);
	for (const k of ["children_per_task", "tree_depth"] as const) if (!Number.isInteger(fanOut[k]) || fanOut[k] < (k === "tree_depth" ? 1 : 0)) out.push(`loop.fan_out.${k} is not a count`);
	for (const t of m.action_request_types) if (!inserterOf.has(t) || accountingTypes.includes(t)) out.push(`action_request_types: ${t} is not an event type whose chain the money rail decides`);
	return out;
}

const list = (xs: Iterable<string>) => [...xs].sort().join(", ");

export function render(): string {
	const m = matrix;
	const lines = [
		"-- Generated by packages/db/grants.ts from packages/db/grants.json and spec/policy/operating.launch.json.",
		"do $$",
		"declare",
		`\troles text[] := array[${m.roles.map((r) => `'${r}'`).join(", ")}];`,
		"\tr text;",
		"\tm record;",
		"begin",
		"\tforeach r in array roles loop",
		"\t\tif not exists (select from pg_roles where rolname = r) then",
		"\t\t\texecute format('create role %I', r);",
		"\t\tend if;",
		"\t\texecute format('alter role %I login nocreatedb nocreaterole noinherit', r);",
		"\t\t-- Only a superuser may name these three, so a run names them only to take one away.",
		"\t\tif exists (select from pg_roles where rolname = r and (rolsuper or rolreplication or rolbypassrls)) then",
		"\t\t\texecute format('alter role %I nosuperuser noreplication nobypassrls', r);",
		"\t\tend if;",
		"\tend loop;",
		"\t-- Every membership in or of these roles goes but the migrating role's own: its ADMIN OPTION, and the membership",
		"\t-- migrate.ts gives it for the run when it is not a superuser. That includes the ADMIN OPTION PostgreSQL 16 gives a",
		"\t-- CREATEROLE role on a role it creates, which it records as granted by the bootstrap superuser, so only the role that",
		"\t-- migrates can grant itself office_owner. Each notice names a grant taken back, and migrate.ts prints it.",
		"\tfor m in select a.rolname as role, b.rolname as member, g.rolname as grantor",
		"\t\tfrom pg_auth_members x join pg_roles a on a.oid = x.roleid join pg_roles b on b.oid = x.member join pg_roles g on g.oid = x.grantor",
		`\t\twhere (a.rolname = any(roles || '${m.owner}'::text) or b.rolname = any(roles || '${m.owner}'::text)) and b.rolname <> current_user loop`,
		"\t\texecute format('revoke %I from %I granted by %I cascade', m.role, m.member, m.grantor);",
		"\t\traise notice 'took back % from %, granted by %', m.role, m.member, m.grantor;",
		"\tend loop;",
		"end $$;",
		`revoke create on schema public from public, ${list(m.roles)};`,
		`revoke all on all tables in schema public from public, ${list(m.roles)};`,
		`revoke all on all functions in schema public from public, ${list(m.roles)};`,
		`revoke all on all sequences in schema public from public, ${list(m.roles)};`,
		`do $$ begin execute format('revoke temporary on database %I from public, ${list(m.roles)}', current_database()); end $$;`,
		"grant execute on function is_id, canonical_json, event_json, event_hash to public;",
	];
	for (const [table, cells] of Object.entries(m.tables).sort(([a], [b]) => a.localeCompare(b)))
		for (const [role, grants] of Object.entries(cells).sort(([a], [b]) => a.localeCompare(b))) {
			const parsed = grants.map(parseGrant).filter((g): g is Grant => g !== undefined).sort((a, b) => PRIVILEGES.indexOf(a.privilege) - PRIVILEGES.indexOf(b.privilege));
			lines.push(`grant ${parsed.map((g) => g.privilege.toLowerCase() + (g.columns ? ` (${g.columns.join(", ")})` : "")).join(", ")} on table ${table} to ${role};`);
		}
	lines.push(`grant execute on function append_event to ${list(Object.keys(m.event_types))};`);
	for (const [fn, roles] of Object.entries(m.functions)) lines.push(`grant execute on function ${fn} to ${list(roles)};`);
	lines.push("insert into event_type (type, inserter, accounting, needs_action_request) values");
	const types = [...inserterOf].sort(([a], [b]) => (a < b ? -1 : 1));
	lines.push(types.map(([t, role]) => `\t('${t}', '${role}', ${accountingTypes.includes(t)}, ${m.action_request_types.includes(t)})`).join(",\n"));
	lines.push("on conflict (type) do update set inserter = excluded.inserter, accounting = excluded.accounting, needs_action_request = excluded.needs_action_request;");
	lines.push(`insert into fan_out_limit (id, children_per_task, tree_depth) values (true, ${fanOut.children_per_task}, ${fanOut.tree_depth})`);
	lines.push("on conflict (id) do update set children_per_task = excluded.children_per_task, tree_depth = excluded.tree_depth;");
	lines.push(`insert into owner_capital_default (field, value) values ('downside_limit_cents', ${ownerCapital.downside_limit_cents}), ('concentration_limit_bps', ${ownerCapital.concentration_limit_bps})`);
	lines.push("on conflict (field) do update set value = excluded.value;", "");
	return lines.join("\n");
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
	const errors = problems();
	const sql = render();
	if (process.argv.includes("--check")) {
		if (readFileSync(OUTPUT, "utf8") !== sql) errors.push("packages/db/grants.sql is stale: run node packages/db/grants.ts");
	} else if (!errors.length) writeFileSync(OUTPUT, sql);
	console.log(errors.length ? errors.join("\n") : `ok: ${Object.keys(matrix.tables).length} tables, ${inserterOf.size} event types`);
	process.exit(errors.length ? 1 : 0);
}

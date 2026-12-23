// Fail on something built that production never reaches.
//   node tools/check-wired.ts              self-test, then the tree
//   node tools/check-wired.ts --self-test  only the self-test
//
// 1. Operations. Every function a production file under packages/ exports, and every function in the object an exported
//    function returns, has a caller in a production file. A call from a test, a fixture, a mutation suite or the nightly
//    rehearsal does not count: those are how a whole feature stayed unreachable while every check passed. unwired.json
//    names each exception with its reason, and an exception that gained a caller, or that no longer exists, fails too.
// 2. Settings. Every environment variable a deployed process reads is in that process's step of the first pilot runbook,
//    so an operator who follows it leaves no feature off without knowing.
// 3. Secrets. Every secret the executor reads for itself is in a runbook by its name in Key Vault. A secret under
//    another name, or in no runbook, is one the operator never stores.
//
// The first check follows names through TypeScript's checker, version 6's: TypeScript 7.0 has no stable API. A call through an interface counts for every function that
// implements it, and one inside an operation nothing calls still counts, so it finds a feature's entry, not all of it.
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "@typescript/typescript6";
import { secretName } from "../packages/core/connector/secret-name.ts";

const TEST_ONLY = /\.(?:test|fake|compile|live)\.ts$|(?:^|\/)(?:soft-passkey|fake|db-test|harness|perf|plants|mutants|world|preview)[^/]*\.ts$|mutations\.ts$|fixtures?(?:\.ts$|\/)|(?:^|\/)live\/|^rehearsal\//;

function sources(root: string, dirs: readonly string[]): string[] {
	const out: string[] = [];
	const walk = (dir: string) => {
		for (const e of readdirSync(dir, { withFileTypes: true })) {
			if (e.name === "node_modules" || e.name.startsWith(".")) continue;
			const path = join(dir, e.name);
			if (e.isDirectory()) walk(path);
			else if (path.endsWith(".ts") && !path.endsWith(".d.ts") && !TEST_ONLY.test(relative(root, path))) out.push(path);
		}
	};
	for (const d of dirs) walk(join(root, d));
	return out;
}

type Operation = { id: string; node: ts.Node; aliases: ts.Node[] };
const exported = (n: ts.Node) => ts.canHaveModifiers(n) && (ts.getModifiers(n) ?? []).some((m) => m.kind === ts.SyntaxKind.ExportKeyword);
const isFunction = (n: ts.Node | undefined): n is ts.ArrowFunction | ts.FunctionExpression => n !== undefined && (ts.isArrowFunction(n) || ts.isFunctionExpression(n));

// The object literals a function returns itself, not those of functions inside it.
function returned(fn: ts.SignatureDeclaration & { body?: ts.Node }): ts.ObjectLiteralExpression[] {
	const out: ts.ObjectLiteralExpression[] = [];
	const bare = (e: ts.Expression): ts.Expression => (ts.isParenthesizedExpression(e) || ts.isSatisfiesExpression(e) || ts.isAsExpression(e) ? bare(e.expression) : e);
	const visit = (n: ts.Node) => {
		if (n !== fn.body && ts.isFunctionLike(n)) return;
		if (ts.isReturnStatement(n) && n.expression && ts.isObjectLiteralExpression(bare(n.expression))) out.push(bare(n.expression) as ts.ObjectLiteralExpression);
		ts.forEachChild(n, visit);
	};
	if (fn.body && ts.isBlock(fn.body)) visit(fn.body);
	else if (fn.body && ts.isObjectLiteralExpression(bare(fn.body as ts.Expression))) out.push(bare(fn.body as ts.Expression) as ts.ObjectLiteralExpression);
	return out;
}

export function unwired(root: string, dirs: readonly string[] = ["packages", "tools"]): string[] {
	const files = sources(root, dirs);
	const program = ts.createProgram(files, { allowImportingTsExtensions: true, noEmit: true, target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.NodeNext, moduleResolution: ts.ModuleResolutionKind.NodeNext, strict: true, skipLibCheck: true, types: ["node"], typeRoots: [join(root, "node_modules/@types")] });
	const checker = program.getTypeChecker();
	const operations: Operation[] = [];
	const used = new Set<ts.Node>();
	const given = new Set<ts.Node>();
	const real = (s: ts.Symbol | undefined) => (s && s.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(s) : s);
	const use = (s: ts.Symbol | undefined) => {
		for (const d of real(s)?.declarations ?? []) used.add(d);
	};

	const propertyOf = (t: ts.Type | undefined, key: string): ts.Node[] => (!t ? [] : t.isUnion() ? t.types.flatMap((x) => propertyOf(x, key)) : (checker.getPropertyOfType(t, key)?.declarations ?? []));

	for (const file of files) {
		const sf = program.getSourceFile(file);
		if (!sf) continue;
		const path = relative(root, file);
		const members = (name: string, fn: ts.SignatureDeclaration & { body?: ts.Node }) => {
			for (const o of returned(fn))
				for (const p of o.properties) {
					if (!p.name || ts.isComputedPropertyName(p.name)) continue;
					const key = ts.isStringLiteral(p.name) ? p.name.text : p.name.getText(sf);
					if (!checker.getTypeAtLocation(p.name).getCallSignatures().length) continue;
					// `return { x }` gives out a function of its own, which another function beside it may call.
					const value = ts.isShorthandPropertyAssignment(p) ? (real(checker.getShorthandAssignmentValueSymbol(p))?.declarations ?? []) : [];
					if (value.length) given.add(p);
					operations.push({ id: `${path} ${name}().${key}`, node: p, aliases: [...propertyOf(checker.getContextualType(o), key), ...value] });
				}
		};
		if (path.startsWith("packages/"))
			for (const st of sf.statements) {
				if (!exported(st)) continue;
				if (ts.isFunctionDeclaration(st) && st.name) {
					operations.push({ id: `${path} ${st.name.text}`, node: st, aliases: [] });
					members(st.name.text, st);
				} else if (ts.isVariableStatement(st))
					for (const d of st.declarationList.declarations)
						if (isFunction(d.initializer) && ts.isIdentifier(d.name)) {
							operations.push({ id: `${path} ${d.name.text}`, node: d, aliases: [] });
							members(d.name.text, d.initializer);
						}
			}
		// Every name this file uses, apart from imports, exports, its own declarations and a type's `typeof`.
		const visit = (n: ts.Node): void => {
			if (ts.isImportDeclaration(n) || ts.isExportDeclaration(n) || ts.isTypeQueryNode(n)) return;
			if (given.has(n)) return;
			if (ts.isShorthandPropertyAssignment(n)) use(checker.getShorthandAssignmentValueSymbol(n));
			else if (ts.isBindingElement(n) && ts.isObjectBindingPattern(n.parent)) {
				const name = n.propertyName ?? n.name;
				if (ts.isIdentifier(name) || ts.isStringLiteral(name)) use(checker.getTypeAtLocation(n.parent).getProperty(name.text));
			} else if (ts.isElementAccessExpression(n)) {
				const key = checker.getTypeAtLocation(n.argumentExpression);
				for (const k of key.isUnion() ? key.types : [key]) if (k.isStringLiteral()) use(checker.getTypeAtLocation(n.expression).getProperty(k.value));
			} else if (ts.isIdentifier(n)) {
				const s = checker.getSymbolAtLocation(n);
				// A shorthand property names itself: the first branch counts the value it reads, and nothing calls it here.
				const own = (n.parent as { name?: ts.Node }).name === n && !ts.isPropertyAccessExpression(n.parent);
				if (!own) use(s);
			}
			ts.forEachChild(n, visit);
		};
		visit(sf);
	}
	// A returned object handed to an interface's place, such as a clock given as an argument: its functions are called
	// through the interface's names, and through those of the next interface it is handed to.
	const handed: [from: ts.Node, to: ts.Node][] = [];
	for (const file of files) {
		const hand = (n: ts.Node): void => {
			if (ts.isImportDeclaration(n) || ts.isTypeNode(n)) return;
			if ((ts.isIdentifier(n) && !(ts.isPropertyAccessExpression(n.parent) && n.parent.name === n)) || ts.isCallExpression(n) || ts.isAwaitExpression(n)) {
				// `x = on ? port() : null` hands it to the type the whole choice has, which may be another member's.
				let choice: ts.Node = n;
				while (ts.isConditionalExpression(choice.parent) && choice.parent.condition !== choice) choice = choice.parent;
				const to = ts.isSpreadAssignment(n.parent) ? checker.getContextualType(n.parent.parent) : (checker.getContextualType(n as ts.Expression) ?? (choice === n ? undefined : checker.getTypeAtLocation(choice)));
				if (to)
					for (const p of checker.getTypeAtLocation(n).getProperties())
						for (const d of p.declarations ?? []) for (const t of propertyOf(to, p.name)) if (t !== d) handed.push([d, t]);
			}
			ts.forEachChild(n, hand);
		};
		const sf = program.getSourceFile(file);
		if (sf) hand(sf);
	}
	for (let grew = true; grew; ) {
		grew = false;
		for (const [from, to] of handed) if (used.has(to) && !used.has(from)) grew = Boolean(used.add(from));
	}
	return operations.filter((o) => ![o.node, ...o.aliases].some((d) => used.has(d))).map((o) => o.id).sort();
}

export function checkOperations(found: readonly string[], excused: Readonly<Record<string, string>>): string[] {
	const seen = new Set(found);
	return [
		...found.filter((id) => !(id in excused)).map((id) => `FAIL ${id} has no caller in production. Call it, delete it, or give tools/unwired.json the reason`),
		...Object.keys(excused).filter((id) => !seen.has(id)).map((id) => `FAIL tools/unwired.json excuses ${id}, which has a caller or is gone. Delete the entry`),
		...Object.entries(excused).filter(([, why]) => why.trim().length < 20).map(([id]) => `FAIL tools/unwired.json gives no reason for ${id}`),
	];
}

// Each deployed process: its entry, the runbook step that lists its settings, and what it reads elsewhere. The two
// IDENTITY_ variables come from Container Apps, and the clock file is the rehearsal's.
const PROCESSES = [
	{ entry: "packages/control/loop/main.ts", step: "Control's settings", also: ["AZURE_CLIENT_ID"] },
	{ entry: "packages/executor/main.ts", step: "The executor's settings", also: ["AZURE_CLIENT_ID"] },
	{ entry: "packages/runner/main.ts", step: "The runner app", also: ["AZURE_CLIENT_ID"] },
	{ entry: "packages/console/main.ts", step: "The console's own process", also: [] },
] as const;
const RUNBOOK = "docs/runbooks/first-pilot.md";
const NOT_SET_BY_HAND = new Set(["IDENTITY_ENDPOINT", "IDENTITY_HEADER", "OFFICE_CLOCK_FILE"]);

// The variables an entry's source reads from its environment: `e.NAME`, `process.env.NAME`, `need("NAME")`, and the
// names of the list the console's entry requires.
export const settingsOf = (source: string): string[] =>
	[...new Set([...source.matchAll(/(?:\be|\bprocess\.env)\??\.([A-Z][A-Z0-9_]{2,})\b|\bneed\("([A-Z][A-Z0-9_]+)"\)/g)].map((m) => (m[1] ?? m[2]) as string).concat([...source.matchAll(/= \[((?:"[A-Z][A-Z0-9_]+"(?:, )?)+)\] as const/g)].flatMap((m) => [...(m[1] as string).matchAll(/"([A-Z0-9_]+)"/g)].map((x) => x[1] as string))))].filter((n) => !NOT_SET_BY_HAND.has(n)).sort();

export function checkSettings(runbook: string, step: string, names: readonly string[]): string[] {
	const start = runbook.indexOf(`- **${step}`);
	if (start < 0) return [`FAIL ${RUNBOOK} has no step "${step}"`];
	const rest = runbook.slice(start + 1);
	const text = rest.slice(0, /\n {0,2}- (?:\*\*|\[)|\n#/.exec(rest)?.index ?? rest.length);
	return names.filter((n) => !text.includes(`\`${n}\``) && !text.includes(`\`${n}=`)).map((n) => `FAIL ${RUNBOOK}'s step "${step}" does not name the setting ${n}`);
}

// The scopes the executor reads its own secrets from (packages/executor/vault.ts), and the one reference it takes from
// another file as an argument: the library group's token.
const SCOPES: Readonly<Record<string, string>> = { PROCESS_SCOPE: "executor", PLATFORM_SCOPE: "platform" };
const READ_ELSEWHERE = [["PROCESS_SCOPE", "LIBRARY_SECRET"]] as const;

// Each secret `source` reads from one of SCOPES, by its Key Vault name: `own(NAME)` and `vault(SCOPE, NAME)`, where NAME
// is a constant whose text `constants` holds. A name with no text is a failure, never a secret the check passes over.
export function secretsOf(source: string, constants: string): { names: string[]; failures: string[] } {
	const read = [...source.matchAll(/\bown\(([A-Z][A-Z0-9_]+)\)|\bvault\((P[A-Z]+_SCOPE), ([A-Z][A-Z0-9_]+)\)/g)].map((m) => [m[2] ?? "PROCESS_SCOPE", (m[1] ?? m[3]) as string] as const);
	const text = new Map([...constants.matchAll(/^export const ([A-Z][A-Z0-9_]+) = "([^"]+)"/gm)].map((m) => [m[1] as string, m[2] as string]));
	const out = { names: [] as string[], failures: [] as string[] };
	for (const [scope, name] of [...read, ...READ_ELSEWHERE]) {
		const [s, ref] = [SCOPES[scope], text.get(name)];
		if (s && ref) out.names.push(secretName(s, ref));
		else out.failures.push(`FAIL the executor reads the secret ${name} from ${scope}, which this check cannot resolve`);
	}
	return { names: [...new Set(out.names)].sort(), failures: [...new Set(out.failures)] };
}

export const checkSecrets = (runbooks: string, names: readonly string[]): string[] =>
	names.filter((n) => !new RegExp(`(?<![\\w-])${n}(?![\\w-])`).test(runbooks)).map((n) => `FAIL no runbook names the executor's secret ${n}, so nobody stores it`);

function selfTest(): string[] {
	const failures: string[] = [];
	const dir = mkdtempSync(join(tmpdir(), "check-wired-self-test-"));
	const write = (path: string, text: string) => (mkdirSync(dirname(join(dir, path)), { recursive: true }), writeFileSync(join(dir, path), text));
	try {
		write("packages/a/ops.ts", 'export type Port = { send(): void };\nexport function office() {\n\tconst inner = () => 1;\n\treturn { called: () => inner(), unpacked: () => 2, chosen: () => 3, onlyTested: () => 4, count: 5 };\n}\nexport function short() {\n\tconst shown = () => 1;\n\tconst hidden = () => 2;\n\tconst beside = () => 3;\n\tconst uses = () => beside();\n\treturn { shown, hidden, beside, uses };\n}\nexport function port(): Port {\n\treturn { send: () => {} };\n}\nexport const lost = () => 1;\nexport function typed() {\n\treturn 1;\n}\nexport const clock = () => ({ now: () => 1, spare: () => 2 });\nexport function vault() {\n\treturn { held: () => 2, never: () => 3 };\n}\n');
		write("packages/a/main.ts", 'import { clock, lost, office, port, type Port, short, typed, vault } from "./ops.ts";\nexport { lost };\nconst o = office();\no.called();\nshort().shown();\nshort().uses();\nconst { unpacked } = o;\nunpacked();\nconst k = "chosen" as const;\no[k]();\nconst p: Port = port();\np.send();\nexport type T = ReturnType<typeof typed>;\nconst run = (c: { now: () => number }) => c.now();\nrun(clock());\nconst either = k ? { held: () => 1 } : vault();\neither.held();\n');
		write("packages/a/ops.test.ts", 'import { lost, office } from "./ops.ts";\nlost();\noffice().onlyTested();\n');
		write("rehearsal/night.ts", 'import { lost } from "../packages/a/ops.ts";\nlost();\n');
		const found = unwired(dir, ["packages"]);
		const want = ["packages/a/ops.ts clock().spare", "packages/a/ops.ts lost", "packages/a/ops.ts office().onlyTested", "packages/a/ops.ts short().hidden", "packages/a/ops.ts typed", "packages/a/ops.ts vault().never"];
		if (JSON.stringify(found) !== JSON.stringify(want)) failures.push(`FAIL self-test: the planted tree gave ${JSON.stringify(found)}, not ${JSON.stringify(want)}`);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
	const long = "a reason long enough to read";
	const cases: [string, string[], number][] = [
		["an operation with no caller", checkOperations(["a x"], {}), 1],
		["an excused one", checkOperations(["a x"], { "a x": long }), 0],
		["a stale excuse", checkOperations([], { "a x": long }), 1],
		["an excuse with no reason", checkOperations(["a x"], { "a x": "later" }), 1],
		["a setting the runbook leaves out", checkSettings("- [ ] **Do.**\n  - **App.** Set `A_B` and `D_E=x`.\n  - **Other.** `C_D`.\n", "App", ["A_B", "C_D", "D_E"]), 1],
		["a step that is gone", checkSettings("nothing", "App", []), 1],
		["a secret no runbook names", checkSecrets("Store `a--b` and `a--c-d`.", ["a--b", "a--c"]), 1],
	];
	for (const [label, got, n] of cases) if (got.length !== n) failures.push(`FAIL self-test: ${label} gave ${JSON.stringify(got)}`);
	const read = settingsOf('const e = process.env;\nneed("A_KEY"); e.B_URL; process.env.C_DIR; env.D_INNER; e.OFFICE_CLOCK_FILE;\nconst NAMES = ["E_ONE", "PORT"] as const;');
	if (read.join() !== "A_KEY,B_URL,C_DIR,E_ONE,PORT") failures.push(`FAIL self-test: the planted entry's settings read as ${read.join()}`);
	const held = secretsOf("await own(A_KEY).catch(x); own(A_KEY); vault(PLATFORM_SCOPE, B_CA); vault(PROCESS_SCOPE, ref); own(LOST);", 'export const A_KEY = "executor/a-key";\nexport const B_CA = "b-ca";\nexport const LIBRARY_SECRET = "platform/lib";\n');
	if (held.names.join() !== "executor--executor-a-key,executor--platform-lib,platform--b-ca" || held.failures.length !== 1) failures.push(`FAIL self-test: the planted executor's secrets read as ${JSON.stringify(held)}`);
	return failures;
}

const failures = selfTest();
let done = "ok: self-test caught 13 planted defects";
if (!process.argv.includes("--self-test") && !failures.length) {
	const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
	const excused = JSON.parse(readFileSync(join(root, "tools/unwired.json"), "utf8")) as Record<string, string>;
	failures.push(...checkOperations(unwired(root), excused));
	const runbook = readFileSync(join(root, RUNBOOK), "utf8");
	let settings = 0;
	for (const p of PROCESSES) {
		const names = [...new Set([...settingsOf(readFileSync(join(root, p.entry), "utf8")), ...p.also])];
		settings += names.length;
		failures.push(...checkSettings(runbook, p.step, names));
	}
	const secrets = secretsOf(readFileSync(join(root, "packages/executor/main.ts"), "utf8"), sources(root, ["packages"]).map((f) => readFileSync(f, "utf8")).join("\n"));
	const runbooks = join(root, "docs/runbooks");
	failures.push(...secrets.failures, ...checkSecrets(readdirSync(runbooks).filter((f) => f.endsWith(".md")).map((f) => readFileSync(join(runbooks, f), "utf8")).join("\n"), secrets.names));
	done = `ok: production reaches every operation but the ${Object.keys(excused).length} tools/unwired.json excuses, the runbook names all ${settings} settings, and the runbooks name the executor's ${secrets.names.length} secrets`;
}
for (const f of failures) console.log(f);
if (!failures.length) console.log(done);
process.exit(failures.length ? 1 : 0);

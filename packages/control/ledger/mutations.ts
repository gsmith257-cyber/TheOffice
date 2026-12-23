// Break one ledger rule at a time in a temporary copy, and fail unless the tests catch each break.
//   DATABASE_URL=postgresql://postgres@localhost:5432/postgres node packages/control/ledger/mutations.ts
// The URL's user must be a superuser. Each mutant's database tests create and drop their own database.
import { execFile } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import ts from "@typescript/typescript6";
import { answerCheck, caught, type Failure, failsSuite, failure, judged, unmutatedFails } from "../../core/mutants.ts";

const run = promisify(execFile);
const repo = fileURLToPath(new URL("../../..", import.meta.url));
const LEDGER = "packages/control/ledger";
const TREASURY = "packages/control/treasury";
const MIGRATION = "packages/db/migrations/0005_ledger.sql";
// The processor's postings are tested by the processor connector's suite, so their mutants run it instead.
const POSTINGS = `${LEDGER}/processor.ts`;
const LEDGER_TESTS = ["statement.test.ts", "match.test.ts", "ledger.test.ts"].map((f) => `${LEDGER}/${f}`);
const POSTINGS_TESTS = ["packages/connectors/processor/processor.db.test.ts"];
// The automatic bank feed and the suspense task, with the fake Mercury.
const FEED = `${LEDGER}/feed.ts`;
const OPENER = `${LEDGER}/suspense.ts`;
const DEPOSIT = `${LEDGER}/deposit.ts`;
const FEED_TESTS = [`${LEDGER}/feed.db.test.ts`];
// What runs on an API key cost.
const INFERENCE = `${LEDGER}/inference.ts`;
const INFERENCE_TESTS = [`${LEDGER}/inference.db.test.ts`];
const testsFor = (file: string) => (file === POSTINGS ? POSTINGS_TESTS : file === INFERENCE ? INFERENCE_TESTS : file === FEED || file === OPENER || file === DEPOSIT ? FEED_TESTS : LEDGER_TESTS);

// name, file, then [from, to] pairs applied in order. Each from must occur exactly once.
type Mutation = [name: string, file: string, ...edits: [from: string, to: string][]];

const mutations: Mutation[] = [
	["a credit can match a purchase", `${LEDGER}/match.ts`, ["CHAINS.filter((c) => c.direction === direction)", "CHAINS"]],
	["an ambiguous line matches its first candidate", `${LEDGER}/match.ts`, ['if (found.length > 1) return { kind: "unmatched", reason: "ambiguous" };', ""]],
	["a chain with a missing step still matches", `${LEDGER}/match.ts`, ["if (prev?.step !== step) return undefined;\n\t\tlinks.unshift(prev);", "if (prev) links.unshift(prev);"]],
	["a line matches without carrying the record's reference", `${LEDGER}/match.ts`, ['if (!carries(line.description, record.reference ?? "") || !record.on) return false;', "if (!record.on) return false;"]],
	["a reference matches inside a word", `${LEDGER}/match.ts`, ["`(?:^| )${spelled}(?: |$)`", "spelled"]],
	["a reference of one letter identifies a record", `${LEDGER}/match.ts`, ['join("").length >= 3', 'join("").length >= 1']],
	["financing matches a deposit on any day", `${LEDGER}/match.ts`, ["credit: OWNER_FINANCING, window: { before: 1, after: 5 }", "credit: OWNER_FINANCING, window: { before: 1e9, after: 1e9 }"]],
	["a financing record without its day still matches", `${LEDGER}/match.ts`, [" || !record.on) return false;", ") return false;\n\tif (!record.on) return true;"]],
	["a line matches outside the chain's window", `${LEDGER}/match.ts`, ["return days(record.from ?? record.on) >= -chain.window.before && days(record.on) <= chain.window.after;", "return true;"]],
	// A purchase the owner makes by hand.
	["a charge from before the owner's answer goes to suspense", `${LEDGER}/match.ts`, ["days(record.from ?? record.on)", "days(record.on)"]],
	["a purchase the owner made has no invoice", `${LEDGER}/ledger.ts`, ["e.payload ->> 'trigger' = 'owner_did'", "e.payload ->> 'trigger' = 'owner_buys'"]],
	["a charge that comes before the owner says it was bought goes to suspense", `${LEDGER}/ledger.ts`, ["and e.payload ->> 'by_hand' = q.id and o.cleared_at is null", "and e.payload ->> 'by_hand' = q.id and false"]],
	["a withdrawn item's charge still matches", `${LEDGER}/ledger.ts`, ["and e.payload ->> 'by_hand' = q.id and o.cleared_at is null", "and e.payload ->> 'by_hand' = q.id"]],
	["a commitment with no ledger account still matches", `${LEDGER}/match.ts`, ["if (!debit || !credit) return undefined;", ""]],
	["identical lines in one file share a key", `${LEDGER}/statement.ts`, ["seen.set(same, ordinal + 1);", ""]],
	["a pending line is imported", `${LEDGER}/statement.ts`, ["if (mapping.cleared && !mapping.cleared", "if (false && mapping.cleared && !mapping.cleared"]],
	// The owner's record of a deposit.
	["a role other than the owner records a deposit", DEPOSIT, ["where id = $1 and name = 'owner'", "where id = $1"]],
	["a deposit is recorded for a day far off", DEPOSIT, ["> FAR_DAYS * DAY_MS", "> 9_999 * DAY_MS"]],
	["a deposit's day may be one no calendar holds", DEPOSIT, [" && new Date(s).toISOString().startsWith(s)", ""]],
	["two waiting deposits fit one line", DEPOSIT, ["if (twice) {", "if (false as boolean) {"]],
	["a deposit recorded from another day hides an ambiguous one", DEPOSIT, ["<= (WINDOW.before + WINDOW.after) * DAY_MS", "<= 0"]],
	["a corrected sender's name is refused as recorded", DEPOSIT, [" && (carries(d.reference, reference) || carries(reference, d.reference))", ""]],
	["a deposit no line came for waits for good", DEPOSIT, ["(WINDOW.after + 1) * DAY_MS", "999 * DAY_MS"]],
	["a deposit is posted on the sender's name with its spaces", DEPOSIT, ['String(x.reference ?? "").trim()', 'String(x.reference ?? "")']],
	// The owner's upload imports as the Controller, and a line uploaded again records nothing.
	["an upload imports as a role other than the Controller", `${LEDGER}/upload.ts`, ["role: cfg.controller };", "role: cfg.owner };"]],
	["a second upload of a line records again", `${LEDGER}/statement.ts`, ["sha256([...content, ordinal])", "sha256([...content, ordinal, Math.random()])"]],
	["an amount may have three decimals", `${LEDGER}/statement.ts`, ["(?:\\.(\\d{1,2}))?$/", "(?:\\.(\\d{1,3}))?$/"]],
	["a doubled quote closes a quoted field", `${LEDGER}/statement.ts`, ["else if (src.charAt(i + 1) !== '\"') state = \"closed\";", 'else if (true) state = "closed";']],
	["a bank reference does not key its line", `${LEDGER}/statement.ts`, ["key: reference ? referenceKey(bank, reference) : sha256([...content, ordinal])", "key: sha256([...content, ordinal])"]],
	["a matched record can match the next line too", `${LEDGER}/ledger.ts`, ["(exists (select from statement_line s where s.reservation = r.id)\n\tor exists", "(false\n\tor exists"]],
	["a line matches another entity's reservation", `${LEDGER}/ledger.ts`, ["where b.entity = $1 and not ${TAKEN}", "where $1::text is not null and not ${TAKEN}"]],
	[
		"a reservation's entity comes from its task's business",
		`${LEDGER}/ledger.ts`,
		["\t\tjoin business b on b.id = r.business\n\t\tleft join lateral", "\t\tjoin task t on t.id = q.task\n\t\tjoin business b on b.id = t.business\n\t\tleft join lateral"],
	],
	// A company hosting line goes to suspense, and the Controller's clearing names the reservation it covers.
	["a clearing never settles a company reservation", `${LEDGER}/ledger.ts`, ['where r.id = $1 and coalesce(r.entity, b.entity) = $2",', 'where r.id = $1 and b.entity = $2",']],
	["recordFinancing takes a reference too short to identify a deposit", `${LEDGER}/ledger.ts`, ["if (!identifies(reference)) throw", "if (false) throw"]],
	["a closed December rolls into January of the same year", `${LEDGER}/ledger.ts`, ["`${year + 1}-01-01`", "`${year}-01-01`"]],
	["the import holds a settled reservation before the chain heads", `${LEDGER}/ledger.ts`, ['} else await db.query("select lock_chain_heads()");', "}"]],
	["a match is not confirmed under the lock", `${LEDGER}/ledger.ts`, ["if (settled === null || (settled !== amount && !named)) throw new Stale(", "if (false) throw new Stale("]],
	["a reservation another bank line took takes this one too", `${LEDGER}/ledger.ts`, ["if (h?.taken) throw new Stale(", "if (false) throw new Stale("]],
	[
		"the import locks the entity's treasury row before the chain heads",
		`${LEDGER}/ledger.ts`,
		["\tconst posted = m.kind === \"matched\" && on === line.postedOn ? m : null;", '\tawait db.query("select from treasury where entity = $1 for update", [ctx.entity]);\n\tconst posted = m.kind === "matched" && on === line.postedOn ? m : null;'],
	],
	["a matched credit records no deposit", `${LEDGER}/ledger.ts`, ['if (line.amount > 0) await record(db, ctx, { type: "deposit.cleared", ...cashOf(line) });', "if (line.amount > 0) void 0;"]],
	["a debit that matches a settled reservation is unmatched cash", `${LEDGER}/ledger.ts`, ['} else await db.query("select lock_chain_heads()");', '} else await record(db, ctx, { type: "debit.unmatched", id, amount, at });']],
	["an unmatched debit is unmatched cash at import", `${LEDGER}/ledger.ts`, ["\t\tconst cause = await record(", '\t\tif (line.amount < 0) await record(db, ctx, { type: "debit.unmatched", ...cashOf(line) });\n\t\tconst cause = await record(']],
	["an unmatched credit is a deposit at import", `${LEDGER}/ledger.ts`, ["\t\tconst cause = await record(", '\t\tif (line.amount > 0) await record(db, ctx, { type: "deposit.cleared", ...cashOf(line) });\n\t\tconst cause = await record(']],
	["an open reservation's bank line does not settle it", `${LEDGER}/ledger.ts`, ['if (r.state === "open") {', "if (false) {"]],
	["an open reservation settles under a key other than the line's", `${LEDGER}/ledger.ts`, ["await t.settle({ key: id, reservation, amount, at })", 'await t.settle({ key: newId("event"), reservation, amount, at })']],
	["a subscription's month settles as a one-off", `${LEDGER}/ledger.ts`, ["r.subscription ? await t.charge(", "false ? await t.charge("]],
	["a reservation the Controller named takes a later line", `${LEDGER}/ledger.ts`, ["{ cause: cleared as EventId, ...(reservation ? { reservation } : {}) }", "{ cause: cleared as EventId }"]],
	["a named reservation's different bank line records no difference", `${LEDGER}/ledger.ts`, ["\tif (settled !== amount) await record(db, ctx, {", "\tif (false) await record(db, ctx, {"]],
	["a bank line above its settlement raises cleared cash", `${LEDGER}/ledger.ts`, ['type: amount > settled ? "debit.unmatched" : "deposit.cleared"', 'type: amount < settled ? "debit.unmatched" : "deposit.cleared"']],
	["a named reservation's different bank line is a cash input in full", `${LEDGER}/ledger.ts`, ["amount: Math.abs(amount - settled), at });", "amount, at });"]],
	["a match takes a settled reservation for another amount", `${LEDGER}/ledger.ts`, ["(settled !== amount && !named)", "(false)"]],
	["a clearing that names a reservation records an unmatched debit", `${LEDGER}/ledger.ts`, ["if (reservation) await settleCharge(db, ctx, reservation, line, true);", 'if (reservation) await record(db, ctx, { type: "debit.unmatched", ...cashOf(line) });']],
	["a debit cleared to an account records no cash input", `${LEDGER}/ledger.ts`, ['else if (line.amount < 0) await record(db, ctx, { type: "debit.unmatched", ...cashOf(line) });', ""]],
	["a credit cleared to a liability is a deposit", `${LEDGER}/ledger.ts`, ["else if (!LIABILITIES.includes(account))", "else if (true)"]],
	["a credit cleared to revenue records no cash input", `${LEDGER}/ledger.ts`, ["else if (!LIABILITIES.includes(account))", "else if (false)"]],
	["an export time after the database clock syncs the feed", `${LEDGER}/ledger.ts`, [" && at <= now)", ")"]],
	["an export time before the last line syncs the feed", `${LEDGER}/ledger.ts`, ["at >= Math.max(...lines.map((l) => Date.parse(l.postedOn))) && ", ""]],
	["a treasury input the ledger records names no role", `${TREASURY}/treasury.ts`, ["{ ...payload, ...extra }, this.actor]", "{ ...payload, ...extra }, null]"]],
	["a nested treasury input takes the chain heads inside its savepoint", `${TREASURY}/treasury.ts`, ['"select lock_chain_heads(); savepoint treasury"', '"savepoint treasury"']],
	["a re-import syncs the feed again", `${LEDGER}/ledger.ts`, ["const synced = `feed.synced/${asOf}` as EventKey;", 'const synced = `feed.synced/${asOf}/${newId("event")}` as EventKey;']],
	["a charge's rejected forward month records nothing", `${TREASURY}/treasury.ts`, ['if (ro.kind === "rejected") tx.then.push([rejection(', 'if (false) tx.then.push([rejection(']],
	["the import's feed sync reserves no missing month", `${LEDGER}/ledger.ts`, ["await t.renew(synced, asOf);", ""]],
	["an older export still retries renewals", `${LEDGER}/ledger.ts`, ["if (!later.rowCount) return;", "if (!later.rowCount) return await t.renew(synced, asOf);"]],
	["a clearing reserves no missing month", `${LEDGER}/ledger.ts`, ["await t.renew(clearing, dayOf(on));", ""]],
	["a renewal reserves one month past the horizon", `${TREASURY}/treasury.ts`, ["filter (where r.state = 'settled'), 0)\", \"$2\")", "filter (where r.state = 'settled'), 0)\", \"$2 + 1\")"]],
	["a renewal reserves a month for a subscription whose months were released", `${TREASURY}/treasury.ts`, [" and l.state <> 'released'", ""]],
	["a renewal reads before the chain heads", `${TREASURY}/treasury.ts`, ['\tawait c.query("select lock_chain_heads()");\n\tconst { policy } = await loadPolicy(c, entity);', "\tconst { policy } = await loadPolicy(c, entity);"]],
	["an older export moves the feed time back", `${LEDGER}/ledger.ts`, ["(feed_as_of is null or feed_as_of < $2)", "true"]],
	["a clearing settles another entity's reservation", `${LEDGER}/ledger.ts`, ['where r.id = $1 and coalesce(r.entity, b.entity) = $2",', 'where r.id = $1 and $2::text is not null",']],
	["a clearing names a reservation for a credit", `${LEDGER}/ledger.ts`, ["if (reservation && line.amount > 0) throw", "if (false) throw"]],
	["a line clears to cash or suspense", `${LEDGER}/ledger.ts`, ["if (account === CASH || account === SUSPENSE) throw", "if (false) throw"]],
	["deferred revenue is no liability", `${LEDGER}/chart.ts`, ['"2200", "2300"]', '"2200"]']],
	["a treasury key spent by another import is not a lost race", `${LEDGER}/ledger.ts`, ['if (outcome.kind === "duplicate") throw new Stale(', 'if (false) throw new Stale(']],
	["clearing leaves the treasury's suspense item open", `${TREASURY}/treasury.ts`, ["type in ('suspense.opened', 'suspense.cleared')", "type in ('suspense.opened')"]],
	["the import does not retry a lost race", `${LEDGER}/ledger.ts`, ["if (!raced || attempt === 3) throw e;", "throw e;"]],
	["closePeriodIn commits the caller's transaction", `${LEDGER}/ledger.ts`, ["[ctx.entity, period, event]);\n\treturn event;", '[ctx.entity, period, event]);\n\tawait db.query("commit");\n\treturn event;']],
	["the import does not retry a period closed under it", `${LEDGER}/ledger.ts`, [' || (code === "55000" && table === "closed_period")', ""]],
	["a line dated in a closed period posts on its own day", `${LEDGER}/ledger.ts`, ["const on = await firstOpenDay(db, ctx.entity, line.postedOn);", "const on = line.postedOn;"]],
	["a line dated in a closed period still matches", `${LEDGER}/ledger.ts`, ['m.kind === "matched" && on === line.postedOn ? m : null', 'm.kind === "matched" ? m : null']],
	["an unmatched credit posts as a debit", `${LEDGER}/ledger.ts`, ["const legs = line.amount < 0 ? pair(SUSPENSE, CASH, size) : pair(CASH, SUSPENSE, size);", "const legs = pair(SUSPENSE, CASH, size);"]],
	["journal.posted leaves out the postings", `${LEDGER}/ledger.ts`, ["memo: draft.memo, postings, ...links }", "memo: draft.memo, ...links }"]],
	[
		"an unmatched line opens no suspense item",
		`${LEDGER}/ledger.ts`,
		['const cause = await record(db, ctx, { type: "suspense.opened", id: `${item}/suspense.opened` as EventKey, item, amount: size, at: dayOf(line.postedOn), ...suspense });', "const cause = undefined;"],
	],
	["a suspense item has no deadline field", `${LEDGER}/ledger.ts`, ["at: dayOf(line.postedOn), ...suspense });", "at: dayOf(line.postedOn), owner: suspense.owner, due: suspense.deadline });"]],
	["any control role clears a suspense item", `${LEDGER}/ledger.ts`, ["if (owner !== ctx.role) throw", "if (false) throw"]],
	["a suspense item clears twice", `${LEDGER}/ledger.ts`, ['if (outcome.kind !== "applied" || !cleared) throw', "if (false) throw"]],
	["a correction reverses another entity's entry", `${LEDGER}/ledger.ts`, ["where p.entry = $1 and j.entity = $2 order by p.line", "where p.entry = $1 and $2::text is not null order by p.line"]],
	["a correction needs no approving decision", `${LEDGER}/ledger.ts`, ["if (!reviewer) throw new Refused(", "if (false) throw new Refused("]],
	// Not the outcome alone: decision's check constraint ties expires_at to an approval, so a rejected decision never
	// passes the expiry test, and dropping only the outcome test is an equivalent mutant.
	["a decision that is not an unexpired approval approves a correction", `${LEDGER}/ledger.ts`, ["d.outcome = 'approved' and d.expires_at > now()", "true"]],
	["an approval of another role's request approves the correction", `${LEDGER}/ledger.ts`, ["and d.requester = $2", "and $2::text is not null"]],
	["an approval of another replacement approves the correction", `${LEDGER}/ledger.ts`, ["q.action -> 'replacement' = $4::jsonb", "$4::jsonb is not null"]],
	[
		"a correction does not record its reviewer",
		`${LEDGER}/ledger.ts`,
		["{ reverses: original, reviewer, decision }", "{ reverses: original, decision }"],
		["writeEntry(db, ctx, replacement, { reviewer, decision })", "writeEntry(db, ctx, replacement, { decision })"],
	],
	["a closed period takes postings", MIGRATION, ["if exists (select from public.closed_period c", "if false and exists (select from public.closed_period c"]],
	["a posted entry takes more postings", MIGRATION, ["if not fresh then", "if false then"]],
	["an entry written in a savepoint cannot take its postings", MIGRATION, ["fresh := pg_xact_status((top + ahead)::text::xid8) = 'in progress';", "fresh := ahead = 0;"]],
	["an entry committed after the transaction began takes its postings", MIGRATION, ["fresh := pg_xact_status((top + ahead)::text::xid8) = 'in progress';", "fresh := true;"]],
	["an entry may name a period other than its date's", MIGRATION, ["alter table journal_entry add constraint period_of_effective_on check (period = to_char(effective_on, 'YYYY-MM'));", ""]],
	["an entry can be reversed twice", MIGRATION, ["reverses text unique references", "reverses text references"]],
	["a posting may name any account", MIGRATION, ["alter table posting add foreign key (account) references account;", ""]],
	["a statement line can be imported twice", MIGRATION, ["\tprimary key (entity, key),\n", ""]],
	["a reservation can match two lines", MIGRATION, ["reservation text unique references reservation", "reservation text references reservation"]],
	["a financing record can match two lines", MIGRATION, ["financing text unique references event", "financing text references event"]],
	["a sale posts to revenue as a debit", POSTINGS, ['pair(CLEARING, "4000", amount, e.business)', 'pair("4000", CLEARING, amount, e.business)']],
	["a second post of an event posts it again", POSTINGS, ["if ((await db.query(\"select from processor_posting where connector = $1 and event = $2\", [e.connector, e.id])).rowCount) return false;", ""]],
	["a refund total posts in full, not what it adds", POSTINGS, ["const added = amount - (await refundedOf(db, e.connector, e.charge));", "const added = amount;"]],
	["a refund leaves the refund holdback whole", POSTINGS, ["await shrinkRefundHoldback(db, ctx, e, amount, at, offerOf, p);", ""]],
	["a sale refunded in full holds no dispute fee", POSTINGS, ["\telse await openHoldback(db, ctx, e.connector, h.sale, await feeOnly(h, offerOf, p), at, `/${e.id}`);", ""]],
	["a sale refunded in full before it posts holds no dispute fee", POSTINGS, ["\t\t\telse await openHoldback(db, ctx, e.connector, e.id, await feeOnly(e, offerOf, p), at);", ""]],
	["a sale refunded before it posts holds its whole refund holdback", POSTINGS, ["const left = Math.min(h.amount_cents, amount - (await refundedOf(db, e.connector, e.charge)));", "const left = h.amount_cents;"]],
	["a sale outside the checkout countries opens no case", POSTINGS, ['if (!e.country || !CHECKOUT_COUNTRIES.includes(e.country)) await openChargeCase(db, ctx, e, { reason: "billing_country_outside_checkout_countries"', 'if (false) await openChargeCase(db, ctx, e, { reason: "billing_country_outside_checkout_countries"']],
	["a dispute opens no case for the Controller", POSTINGS, ['await openChargeCase(db, ctx, e, { reason: "dispute", dispute: e.id, amount_cents: amount, answered_by: "controller" });', ""]],
	["a dispute holds nothing", POSTINGS, ["await holdDispute(db, ctx, e, at, p);", ""]],
	["a dispute leaves the sale's own holdbacks open beside its own", POSTINGS, ["\tfor (const h of open.rows) {\n", "\tfor (const h of open.rows.slice(open.rows.length)) {\n"]],
	["a dispute holds no dispute fee", POSTINGS, ["amount_cents: Number(e.amount_cents) + DISPUTE_FEE_CENTS, releases_at", "amount_cents: Number(e.amount_cents), releases_at"]],
	["G-14 checks the repository manifest's window, not the one it is given", POSTINGS, ["{ ...PARSED.disputes, window_days: disputeDays }", "PARSED.disputes"]],
	["releaseHoldbacks checks G-14 against the repository manifest's window", POSTINGS, ["policyOf(db, ctx.entity, disputeDays);\n\tconst due", "policyOf(db, ctx.entity, PARSED.disputes!.window_days);\n\tconst due"]],
	["a sale's refund holdback ignores its offer's window", POSTINGS, ["=> offerOf({ business: sale.business, offer: sale.offer, order: sale.order_ref });", "=> offerOf({ business: sale.business, offer: null, order: sale.order_ref });"]],
	["a payout's fees are not posted", POSTINGS, ["if (fees > 0) entry = await writeEntry(", "if (false) entry = await writeEntry("]],
	["a released refund holdback opens no dispute holdback", POSTINGS, ['if (h.kind !== "refund") return;', "return;"]],
	["the dispute holdback ignores the sale's refunds", POSTINGS, ["const left = Number(s.amount_cents) - (await refundedOf(db, h.connector, s.charge));", "const left = Number(s.amount_cents);"]],
	["a holdback opens under a policy shorter than the dispute window", POSTINGS, ["if (short) throw new Error(`entity ${entity}'s policy: ${short}`);", ""]],
	["a payout matches without its sales posted", POSTINGS, ["sales.every((i) => sold.has(i.source))", "true"]],
	["a payout matches without its refunds posted", POSTINGS, ["if (total > (posted.get(k) ?? 0)) ok = false;", ""]],
	["a payout matches an amount its items do not explain", POSTINGS, ["&& net === amount;", ";"]],
	["a payout with an unexplained item matches", POSTINGS, ['items.every((i) => i.type !== "other") && ', ""]],
	["a payout a bank line took offers its chain again", POSTINGS, ["\n\t\tand not exists (select from statement_line l where l.entity = $1 and l.payout = e.payout)", ""]],
	["production takes an upload of the made-up test bank", `${LEDGER}/upload.ts`, ['BANKS.filter((b) => b !== "synthetic")', "BANKS"]],
	// The automatic bank feed posts only lines that add up to the bank's balance, and suspense opens one task.
	["the feed posts lines that do not add up to the bank's balance", FEED, ["if (total !== got.balance_cents) return", "if (false) return"]],
	["the feed compares only its new lines with the bank's balance", FEED, ["[...known.values(), ...lines.map((l) => l.amount)]", "[...lines.map((l) => l.amount)]"]],
	["the feed counts a line on file twice", FEED, ["\n\t\t\t\t.filter((l) => !known.has(l.key));", ";"]],
	["the feed's event does not name the bank's balance", FEED, ["as_of: asOf, balance_cents: got.balance_cents, lines:", "as_of: asOf, lines:"]],
	["a read that fails counts as a read", FEED, ["if (!got.ok) return { read: false,", "if (!got.ok) return { read: true,"]],
	["a second suspense task opens while one is unfinished", OPENER, ["(t.state in ('open', 'claimed', 'waiting') or (", "(false or ("]],
	["a suspense task that ended opens again at once", OPENER, ["t.input ->> 'newest' = $3 and t.input ->> 'day' = $4", "$3::text is null and $4::text is null"]],
	["a line still open the next day opens no task", OPENER, ["and t.input ->> 'day' = $4", "and $4::text is not null"]],
	// Paid inference: the hold, the daily booking and the bank line.
	["a provider's charge must equal what treasury holds", `${LEDGER}/match.ts`, ["(l.upTo ? Math.abs(line.amount) <= l.amount : l.amount === Math.abs(line.amount))", "l.amount === Math.abs(line.amount)"]],
	["a provider's charge past what treasury holds is paid", `${LEDGER}/match.ts`, ["(l.upTo ? Math.abs(line.amount) <= l.amount : ", "(l.upTo ? true : "]],
	["the month's cap is held in full or not at all", INFERENCE, ["Math.min(wanted, Math.max(0, free - promised))", "(free - promised >= wanted ? wanted : 0)"]],
	["the hold leaves out what the books owe a provider", INFERENCE, ["(Number(x.owed) - inBooks) * MICROS_PER_CENT + ", ""]],
	["the hold leaves out runs that have not ended", INFERENCE, [" + Number(x.cost) + Number(x.going)", " + Number(x.cost)"]],
	["a lost run holds money for good", INFERENCE, ["u.cost_micros is null and u.reserved_at >= least($2::timestamptz, $4::timestamptz - interval '1 day')", "u.cost_micros is null and $4::timestamptz is not null"]],
	["a booking posts every cost again", INFERENCE, [" - centsOf(before[r.business ?? \"company\"] ?? 0)", ""]],
	["a run counts in the UTC day, not the books' own", INFERENCE, ["at time zone $3) group", "at time zone (case when $3 = '' then $3 else 'UTC' end)) group"]],
	["a part payment lets the rest of the hold go", INFERENCE, ["if (rest > 0) await open(db", "if (false as boolean) await open(db"]],
];

// Every file the tests reach: their imports, resolved as Node resolves them, and each file they read through
// `new URL(..., import.meta.url)`. TypeScript's scanner reads the imports, so it finds `import`, `export ... from` and
// `import("...")` and never takes the text of a string or template, such as SQL's `as "from"`, for a module path.
// A workspace package reached is copied whole and any other file alone, so the copy follows the packages' imports and
// needs no list kept by hand.
function reached(tests: readonly string[]): string[] {
	const seen = new Set<string>();
	const todo = tests.map((t) => join(repo, t));
	for (let file = todo.pop(); file !== undefined; file = todo.pop()) {
		if (seen.has(file)) continue;
		seen.add(file);
		if (!file.endsWith(".ts")) continue;
		const src = readFileSync(file, "utf8");
		const from = createRequire(file);
		for (const { fileName: spec } of ts.preProcessFile(src, true, false).importedFiles) {
			if (spec.startsWith("node:")) continue;
			const path = realpathSync(from.resolve(spec));
			if (!relative(repo, path).split("/").includes("node_modules")) todo.push(path);
		}
		for (const [, rel] of src.matchAll(/new URL\("([^"]+)", import\.meta\.url\)/g)) {
			const path = fileURLToPath(new URL(rel as string, pathToFileURL(file)));
			if (existsSync(path) && statSync(path).isFile()) todo.push(path);
		}
	}
	return [...seen];
}

// The workspace package a file belongs to, or null for a file outside every package.
function packageOf(file: string): string | null {
	for (let dir = dirname(file); dir.startsWith(join(repo, "packages")); dir = dirname(dir)) if (existsSync(join(dir, "package.json"))) return dir;
	return null;
}

// The processor suite checks capability_operation against every connector's manifest.json, which it lists with
// readdirSync, so reached() cannot see them: the copy holds each connector package that has one. The processor's modules
// also load the compliance playbooks, by a folder's URL.
const MANIFESTS = readdirSync(join(repo, "packages/connectors")).map((d) => join(repo, "packages/connectors", d, "manifest.json")).filter((f) => existsSync(f));
const COPIED = [...new Set([...reached([...LEDGER_TESTS, ...POSTINGS_TESTS, ...FEED_TESTS, ...INFERENCE_TESTS]), ...MANIFESTS, join(repo, "playbooks")].map((f) => packageOf(f) ?? f))].map((p) => relative(repo, p)).sort();

function copy(): string {
	const tmp = mkdtempSync(join(tmpdir(), "ledger-mutant-"));
	for (const path of COPIED) {
		mkdirSync(join(tmp, dirname(path)), { recursive: true });
		cpSync(join(repo, path), join(tmp, path), { recursive: true, verbatimSymlinks: true });
	}
	symlinkSync(join(repo, "node_modules"), join(tmp, "node_modules"));
	return tmp;
}

async function suite(tmp: string, tests: readonly string[]): Promise<Failure | null> {
	try {
		await run(process.execPath, ["--test", "--test-concurrency=1", "--test-reporter=tap", ...tests], { cwd: tmp, maxBuffer: 1 << 26 });
		return null;
	} catch (e) {
		return failure(e);
	}
}

async function mutant([name, file, ...edits]: Mutation): Promise<string> {
	let source = readFileSync(join(repo, file), "utf8");
	for (const [from, to] of edits) {
		const n = source.split(from).length - 1;
		if (n !== 1) return `FAIL ${name}: the target text appears ${n} times in ${file}, not once`;
		source = source.replace(from, () => to);
	}
	const tmp = copy();
	try {
		writeFileSync(join(tmp, file), source);
		const failed = await judged(() => suite(tmp, testsFor(file)));
		return failed ? caught(name, failed) : `FAIL ${name}: the tests still pass`;
	} finally {
		rmSync(tmp, { recursive: true, force: true });
	}
}

answerCheck(repo, mutations.map(([name, file, ...edits]) => ({ name, file, edits })));
const started = performance.now();
const baseline = copy();
const broken = await suite(baseline, [...LEDGER_TESTS, ...POSTINGS_TESTS, ...FEED_TESTS, ...INFERENCE_TESTS]);
rmSync(baseline, { recursive: true, force: true });
if (broken) {
	console.log(unmutatedFails(broken));
	process.exit(1);
}
// One mutant at a time: migrations alter cluster-wide roles, and two at once collide.
// Names on the command line run only the mutations whose names contain one of them.
const names = process.argv.slice(2);
const chosen = names.length ? mutations.filter(([name]) => names.some((n) => name.includes(n))) : mutations;
const lines: string[] = [];
for (const m of chosen) lines.push(await mutant(m));
console.log(lines.join("\n"));
const failed = lines.filter(failsSuite).length;
const seconds = ((performance.now() - started) / 1000).toFixed(1);
console.log(failed ? `${failed} of ${chosen.length} mutations survived or broke the copy` : `all ${chosen.length} mutations caught in ${seconds}s`);
process.exit(failed ? 1 : 0);

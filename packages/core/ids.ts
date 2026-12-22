import type { Parsed } from "./parse.ts";

export const ID_PREFIXES = {
	ent: "legal_entity",
	biz: "business",
	env: "environment",
	role: "role",
	dlg: "delegation",
	pol: "policy_version",
	task: "task",
	req: "action_request",
	dec: "decision",
	cap: "capability",
	res: "reservation",
	cel: "ceiling",
	obl: "obligation",
	txn: "external_transaction",
	rcp: "receipt",
	jnl: "journal_entry",
	case: "compliance_case",
	hold: "hold",
	con: "connector",
	clm: "memory_claim",
	exp: "experiment",
	evl: "evaluation",
	ox: "owner_exception",
	sta: "standing_authorization",
	tty: "task_type",
	cyc: "cycle_run",
	imp: "improvement_item",
	stf: "staffing_request",
	obj: "objective",
	kr: "key_result",
	tkt: "ticket",
	chg: "change_plan",
	fup: "follow_up",
	lib: "library_item",
	prv: "provisioning_plan",
	sub: "subscription",
	run: "agent_run",
	evt: "event",
	idea: "idea",
	fct: "forecast",
	card: "idea_card",
	pat: "pattern_card",
	evp: "evidence_pack",
	mdl: "model_record",
	sim: "simulation_run",
	srp: "simulation_report",
	cust: "customer",
	cst: "consult",
	web: "web_read",
} as const;

export type IdPrefix = keyof typeof ID_PREFIXES;
export type IdKind = (typeof ID_PREFIXES)[IdPrefix];

declare const idBrand: unique symbol;
export type Id<K extends IdKind> = string & { readonly [idBrand]: K };

export type LegalEntityId = Id<"legal_entity">;
export type BusinessId = Id<"business">;
export type EnvironmentId = Id<"environment">;
export type RoleId = Id<"role">;
export type DelegationId = Id<"delegation">;
export type PolicyVersionId = Id<"policy_version">;
export type TaskId = Id<"task">;
export type ActionRequestId = Id<"action_request">;
export type DecisionId = Id<"decision">;
export type CapabilityId = Id<"capability">;
export type ReservationId = Id<"reservation">;
export type CeilingId = Id<"ceiling">;
export type ObligationId = Id<"obligation">;
export type ExternalTransactionId = Id<"external_transaction">;
export type ReceiptId = Id<"receipt">;
export type JournalEntryId = Id<"journal_entry">;
export type ComplianceCaseId = Id<"compliance_case">;
export type HoldId = Id<"hold">;
export type ConnectorId = Id<"connector">;
export type MemoryClaimId = Id<"memory_claim">;
export type ExperimentId = Id<"experiment">;
export type EvaluationId = Id<"evaluation">;
export type OwnerExceptionId = Id<"owner_exception">;
export type StandingAuthorizationId = Id<"standing_authorization">;
export type TaskTypeId = Id<"task_type">;
export type CycleRunId = Id<"cycle_run">;
export type ImprovementItemId = Id<"improvement_item">;
export type StaffingRequestId = Id<"staffing_request">;
export type ObjectiveId = Id<"objective">;
export type KeyResultId = Id<"key_result">;
export type TicketId = Id<"ticket">;
export type ChangePlanId = Id<"change_plan">;
export type FollowUpId = Id<"follow_up">;
export type LibraryItemId = Id<"library_item">;
export type ProvisioningPlanId = Id<"provisioning_plan">;
export type SubscriptionId = Id<"subscription">;
export type AgentRunId = Id<"agent_run">;
export type EventId = Id<"event">;
export type IdeaId = Id<"idea">;
export type ForecastId = Id<"forecast">;
export type IdeaCardId = Id<"idea_card">;
export type PatternCardId = Id<"pattern_card">;
export type EvidencePackId = Id<"evidence_pack">;
export type ModelRecordId = Id<"model_record">;
export type SimulationRunId = Id<"simulation_run">;
export type SimulationReportId = Id<"simulation_report">;
export type CustomerId = Id<"customer">;

const PREFIX_OF = Object.fromEntries(Object.entries(ID_PREFIXES).map(([prefix, kind]) => [kind, prefix])) as Record<IdKind, IdPrefix>;

const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const ULID = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;

export function ulid(now: number = Date.now(), random: Uint8Array = crypto.getRandomValues(new Uint8Array(10))): string {
	let time = "";
	for (let t = now, i = 0; i < 10; i++, t = Math.floor(t / 32)) time = CROCKFORD.charAt(t % 32) + time;
	let rest = "";
	let bits = 0;
	let acc = 0;
	for (const byte of random) {
		acc = (acc << 8) | byte;
		bits += 8;
		while (bits >= 5) {
			bits -= 5;
			rest += CROCKFORD.charAt((acc >> bits) & 31);
		}
		acc &= (1 << bits) - 1;
	}
	return time + rest;
}

// Where new ids come from instead of the clock and the random source, while this answers. control's trials set it, so a
// call done again names the same ids (packages/control/tools/trial.ts).
let source: (() => { now: number; random: Uint8Array } | null) | null = null;
export const idsFrom = (f: typeof source): void => void (source = f);

export function newId<K extends IdKind>(kind: K): Id<K> {
	const s = source?.();
	return `${PREFIX_OF[kind]}_${s ? ulid(s.now, s.random) : ulid()}` as Id<K>;
}

export function parseId<K extends IdKind>(kind: K, raw: unknown, path: string = `${kind} id`): Parsed<Id<K>> {
	const prefix = `${PREFIX_OF[kind]}_`;
	if (typeof raw !== "string") return { ok: false, errors: [`${path} must be a string`] };
	if (!raw.startsWith(prefix)) return { ok: false, errors: [`${path} must start with ${prefix}`] };
	if (!ULID.test(raw.slice(prefix.length))) return { ok: false, errors: [`${path} must end in a 26-character uppercase ULID`] };
	return { ok: true, value: raw as Id<K> };
}

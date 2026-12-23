// The launch chart of accounts from docs/spec/05-treasury.md. Migration 0005 seeds the same rows
// into `account`, 0085 adds 2400, and a posting's foreign key refuses any other code.
export const CHART = {
	"1000": "Operating cash",
	"1100": "Processor clearing",
	"1900": "Suspense",
	"2000": "Accounts payable",
	"2100": "Refunds payable",
	"2200": "Sales tax payable",
	"2300": "Deferred revenue",
	"2400": "Inference payable",
	"3000": "Owner financing",
	"4000": "Revenue",
	"4900": "Refunds and discounts",
	"5000": "Fulfillment",
	"5100": "Payment fees",
	"5200": "Acquisition",
	"5300": "Inference",
	"5400": "Tools and infrastructure",
	"6000": "Shared overhead",
} as const;

export type AccountCode = keyof typeof CHART;

export const isAccountCode = (raw: unknown): raw is AccountCode => typeof raw === "string" && Object.hasOwn(CHART, raw);

export const CASH: AccountCode = "1000";
export const SUSPENSE: AccountCode = "1900";
export const OWNER_FINANCING: AccountCode = "3000";
// The liabilities: money the entity owes or holds for others, which cleared cash excludes. 2400 is not among them: cleared
// cash counts a provider's refund, because treasury holds what the entity owes there as an obligation (inference.ts).
export const LIABILITIES: readonly AccountCode[] = ["2000", "2100", "2200", "2300"];

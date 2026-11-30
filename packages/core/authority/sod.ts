// Gate G-22: each separation-of-duties rule of docs/spec/04-authority.md#separation-of-duties has an id, and each id
// has a test whose name carries it. sod.test.ts fails on an id with no test. A rule whose enforcing PR has not landed
// names it in `pending`, and the check fails once that PR's plan entry is landed and the id still has no test.
export const SOD = {
	"SOD-01": { rule: "Each act has one named decider: a wind-down is the CEO's after a challenge, a hold release Compliance's or the Controller's by class" },
	"SOD-02": { rule: "An approver is never the requester" },
	"SOD-03": { rule: "The role whose request a hold blocks cannot release it" },
	"SOD-04": { rule: "A budget approval cannot release a hold" },
	"SOD-05": { rule: "The executor cannot mark its own exception resolved" },
	"SOD-06": { rule: "A claim's author cannot verify it", pending: "PR-13" },
	"SOD-07": { rule: "An investment proposer cannot grade its own result", pending: "PR-15" },
	"SOD-08": { rule: "A connector author cannot grant its own production scopes" },
	"SOD-09": { rule: "A CEO staffing decision cites the Controller's input", pending: "PR-12c" },
	"SOD-10": { rule: "A change plan's requester never approves it", pending: "PR-09b" },
	"SOD-11": { rule: "A developer never verifies its own fix", pending: "PR-12d" },
	"SOD-12": { rule: "A card action needs both the CEO and the Controller, and neither requests it" },
	"SOD-13": { rule: "Only an owner signature changes policy" },
} as const satisfies Record<string, { rule: string; pending?: string }>;

export type SodId = keyof typeof SOD;

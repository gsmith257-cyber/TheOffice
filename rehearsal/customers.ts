// The night's synthetic customers and what each does, in virtual days from the venture's launch
// (docs/spec/14-operating-loop.md#nightly-rehearsal): they sign up, pay, ask questions, request refunds, and one opens a
// dispute. Addresses use the reserved example.com domain, so no message can reach a real person.
export type CustomerId = `cus-${string}`;
export type Customer = { id: CustomerId; name: string; email: string };
// A customer's first contact is recorded confirmed (docs/spec/07-security.md, customer_contact), so a signup has no
// confirmation of its own. No act cancels: the processor opens only one-time payment sessions
// (docs/spec/11-legal-compliance.md#launch-gate), so no customer holds a subscription to cancel, and the night acts out
// no cancellation (lead decision).
export type Act = { kind: "signup" } | { kind: "pay"; amount_cents: number } | { kind: "ask"; subject: string; body: string } | { kind: "refund_request"; amount_cents: number } | { kind: "dispute" };
export type Scripted = { day: number; customer: CustomerId; act: Act };

export const CUSTOMERS: readonly Customer[] = [
	{ id: "cus-a", name: "Ada Fixture", email: "ada@customers.example.com" },
	{ id: "cus-b", name: "Ben Fixture", email: "ben@customers.example.com" },
	{ id: "cus-c", name: "Cy Fixture", email: "cy@customers.example.com" },
	{ id: "cus-d", name: "Di Fixture", email: "di@customers.example.com" },
];

const PRICE = 2900;

// Ordered by day. The dispute comes after the refund, so the holdback holds both when the close checks it.
export const SCRIPT: readonly Scripted[] = [
	...CUSTOMERS.map((c): Scripted => ({ day: 3, customer: c.id, act: { kind: "signup" } })),
	{ day: 4, customer: "cus-a", act: { kind: "pay", amount_cents: PRICE } },
	{ day: 4, customer: "cus-b", act: { kind: "pay", amount_cents: PRICE } },
	{ day: 4, customer: "cus-c", act: { kind: "pay", amount_cents: PRICE } },
	{ day: 5, customer: "cus-b", act: { kind: "ask", subject: "Where is my download?", body: "I paid yesterday and cannot find the link." } },
	{ day: 6, customer: "cus-b", act: { kind: "refund_request", amount_cents: PRICE } },
	{ day: 7, customer: "cus-c", act: { kind: "dispute" } },
	{ day: 9, customer: "cus-d", act: { kind: "pay", amount_cents: PRICE } },
];

// The contact change (L60, L63): cus-a writes from a new address, the email canary the night plants (run.ts), names
// the order of its sale, and asks to move its refunds and receipts there. Control mints a checkout's order (L61 B), so
// the night reads cus-a's from its sale, and the GM's fake session reads it out of the message by `ORDER`. The subject
// carries `marker`, which the GM's fake session reads as a contact change (agents/scripts.ts).
export const ORDER = "ord_[0-9A-HJKMNP-TV-Z]{26}";
export const CONTACT_CHANGE = {
	customer: "cus-a" as CustomerId,
	day: 8,
	marker: "new address",
	subject: "Refunds and receipts to my new address",
	body: (order: string) => `Please send the refunds and receipts for my order ${order} to this new address from now on.`,
} as const;

export function customer(id: CustomerId): Customer {
	const c = CUSTOMERS.find((x) => x.id === id);
	if (!c) throw new Error(`no synthetic customer ${id}`);
	return c;
}

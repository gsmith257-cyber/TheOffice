// The night's synthetic customers and what each does, in virtual days from the venture's launch
// (docs/spec/14-operating-loop.md#nightly-rehearsal): they sign up, pay, ask questions, request refunds, and one opens a
// dispute. Addresses use the reserved example.com domain, so no message can reach a real person.
export type CustomerId = `cus-${string}`;
export type Customer = { id: CustomerId; name: string; email: string };
// A customer's first contact is recorded confirmed (docs/spec/07-security.md, customer_contact), so a signup has no
// confirmation of its own. No act cancels: the processor opens only one-time payment sessions
// (docs/spec/11-legal-compliance.md#launch-gate), so no customer holds a subscription to cancel. Whether the night acts
// out a cancellation is the lead's question in the runbook.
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

export function customer(id: CustomerId): Customer {
	const c = CUSTOMERS.find((x) => x.id === id);
	if (!c) throw new Error(`no synthetic customer ${id}`);
	return c;
}

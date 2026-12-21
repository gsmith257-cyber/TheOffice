// What the executor's bank feed hands control (docs/spec/05-treasury.md#bank-feed): the account's settled transactions,
// each once, and the balance they add up to. It names no account or routing number, counterparty id or card.
import type { Instant } from "../treasury/keys.ts";

// amount_cents is signed from the account's side: a credit into the account is positive.
export type BankTransaction = { id: string; posted_at: Instant; amount_cents: number; description: string };
export type BankStatement = { ok: true; bank: string; balance_cents: number; transactions: BankTransaction[] };
// no_token: the executor's vault holds no bank feed token, so nothing was read.
export type BankRead = BankStatement | { ok: false; reason: "no_token" };

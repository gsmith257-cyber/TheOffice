import type { Cents } from "./cents.ts";

declare function takesCents(amount: Cents): void;
declare const amount: Cents;

takesCents(amount);
// @ts-expect-error
takesCents(100);

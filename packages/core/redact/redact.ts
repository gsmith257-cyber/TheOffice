export type RuleKind = "secret" | "card" | "personal";

export interface Rule {
	kind: RuleKind;
	name: string;
	pattern: RegExp;
	replacement: string | ((match: string) => string);
}

export const PROFILES = {
	store: ["secret", "card", "personal"],
	transcript: ["secret", "card"],
} as const satisfies Record<string, readonly RuleKind[]>;

export type Profile = keyof typeof PROFILES;

function luhn(digits: string): boolean {
	let sum = 0;
	for (let i = 0; i < digits.length; i++) {
		const d = Number(digits[digits.length - 1 - i]) * (i % 2 === 1 ? 2 : 1);
		sum += d > 9 ? d - 9 : d;
	}
	return sum % 10 === 0;
}

interface DigitGroup {
	digits: string;
	start: number;
	end: number;
}

function cardEnd(groups: readonly DigitGroup[]): DigitGroup | undefined {
	let digits = "";
	let end: DigitGroup | undefined;
	for (const group of groups) {
		digits += group.digits;
		if (digits.length > 19) break;
		if (digits.length >= 13 && luhn(digits)) end = group;
	}
	return end;
}

function redactCards(run: string): string {
	const groups = [...run.matchAll(/\d+/g)].map((m) => ({ digits: m[0], start: m.index, end: m.index + m[0].length }));
	let out = "";
	let emitted = 0;
	for (const [i, first] of groups.entries()) {
		if (first.start < emitted) continue;
		// A card number has at most 19 digits, so at most 19 groups.
		const last = cardEnd(groups.slice(i, i + 19));
		if (!last) continue;
		out += run.slice(emitted, first.start) + "[redacted:card]";
		emitted = last.end;
	}
	return out + run.slice(emitted);
}

export const RULES: readonly Rule[] = [
	{ kind: "secret", name: "private-key", pattern: /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, replacement: "[redacted:private-key]" },
	{ kind: "secret", name: "url-credentials", pattern: /\b([a-z][a-z0-9+.-]*:\/\/[^\s:/@]+:)[^\s@/]+@/gi, replacement: "$1[redacted:password]@" },
	{ kind: "secret", name: "authorization-header", pattern: /\b(authorization["']?\s*[:=]\s*["']?[A-Za-z][A-Za-z0-9._-]*\s+)[^\s"',;]+/gi, replacement: "$1[redacted:token]" },
	{ kind: "secret", name: "authorization", pattern: /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/-]{16,}=*/gi, replacement: "$1 [redacted:token]" },
	{ kind: "secret", name: "jwt", pattern: /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g, replacement: "[redacted:jwt]" },
	{ kind: "secret", name: "github-token", pattern: /\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{60,})\b/g, replacement: "[redacted:github-token]" },
	{ kind: "secret", name: "aws-access-key", pattern: /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g, replacement: "[redacted:aws-key]" },
	{ kind: "secret", name: "api-key", pattern: /\b(?:sk-(?:ant-|proj-)?[A-Za-z0-9_-]{20,}|[rs]k_(?:live|test)_[A-Za-z0-9]{16,}|xox[abprs]-[A-Za-z0-9-]{10,})/g, replacement: "[redacted:api-key]" },
	{ kind: "secret", name: "sas-signature", pattern: /([?&]sig=)[^&\s"'#]{16,}/gi, replacement: "$1[redacted:secret]" },
	{ kind: "secret", name: "assignment", pattern: /\b([A-Za-z0-9_-]*(?:password|passwd|pwd|secret|token(?!s)|api[_-]?key|access[_-]?key|account[_-]?key|credential)[A-Za-z0-9_-]*["']?\s*[:=]\s*["']?)[^\s"',;]{6,}/gi, replacement: "$1[redacted:secret]" },
	// A whole SHA-256 or git commit id is matched first and kept when it holds a letter: about one in 230 holds a run of
	// digits that passes Luhn by chance, and a card number has at most 19 digits and no letter.
	{ kind: "card", name: "card-number", pattern: /\b(?:[0-9a-f]{64}|[0-9a-f]{40})\b|(?<!\d)\d(?:[ -]?\d){12,}(?!\d)/g, replacement: (m) => (/[a-f]/.test(m) ? m : redactCards(m)) },
	{ kind: "card", name: "card-security-code", pattern: /\b(cvv2?|cvc2?|csc|security code)(\s*[:=]?\s*)\d{3,4}\b/gi, replacement: "$1$2[redacted:cvc]" },
	{ kind: "card", name: "card-expiry", pattern: /\b(exp(?:iry|iration)?(?: date)?)(\s*[:=]?\s*)(?:0[1-9]|1[0-2])\s*\/\s*(?:\d{4}|\d{2})\b/gi, replacement: "$1$2[redacted:expiry]" },
	{ kind: "personal", name: "email", pattern: /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}\b/g, replacement: "[redacted:email]" },
	{ kind: "personal", name: "phone", pattern: /(?:\+[1-9]\d{0,2}[ .-]?)?(?:\(\d{3}\)|\b\d{3})[ .-]\d{3}[ .-]\d{4}\b/g, replacement: "[redacted:phone]" },
	{ kind: "personal", name: "e164-phone", pattern: /(?<![\w+])\+[1-9](?:[ .-]?\d){7,14}(?!\d)/g, replacement: "[redacted:phone]" },
	{ kind: "personal", name: "us-ssn", pattern: /\b\d{3}-\d{2}-\d{4}\b/g, replacement: "[redacted:ssn]" },
];

export function redact(text: string, profile: Profile, rules: readonly Rule[] = RULES): string {
	const kinds: readonly RuleKind[] = PROFILES[profile];
	let out = text;
	for (const { kind, pattern, replacement } of rules) {
		if (!kinds.includes(kind)) continue;
		out = typeof replacement === "string" ? out.replace(pattern, replacement) : out.replace(pattern, replacement);
	}
	return out;
}

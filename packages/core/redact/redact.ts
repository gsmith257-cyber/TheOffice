export type RuleKind = "secret" | "card" | "personal";

export interface Rule {
	kind: RuleKind;
	name: string;
	pattern: RegExp;
	replacement: string;
	accept?: (match: string) => boolean;
}

export const PROFILES = {
	store: ["secret", "card", "personal"],
	transcript: ["secret", "card"],
} as const satisfies Record<string, readonly RuleKind[]>;

export type Profile = keyof typeof PROFILES;

function luhn(match: string): boolean {
	const digits = match.replace(/\D/g, "");
	let sum = 0;
	for (let i = 0; i < digits.length; i++) {
		const d = Number(digits[digits.length - 1 - i]) * (i % 2 === 1 ? 2 : 1);
		sum += d > 9 ? d - 9 : d;
	}
	return sum % 10 === 0;
}

export const RULES: readonly Rule[] = [
	{ kind: "secret", name: "private-key", pattern: /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, replacement: "[redacted:private-key]" },
	{ kind: "secret", name: "url-credentials", pattern: /\b([a-z][a-z0-9+.-]*:\/\/[^\s:/@]+:)[^\s@/]+@/gi, replacement: "$1[redacted:password]@" },
	{ kind: "secret", name: "authorization", pattern: /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/-]{16,}=*/g, replacement: "$1 [redacted:token]" },
	{ kind: "secret", name: "jwt", pattern: /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g, replacement: "[redacted:jwt]" },
	{ kind: "secret", name: "github-token", pattern: /\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{60,})\b/g, replacement: "[redacted:github-token]" },
	{ kind: "secret", name: "aws-access-key", pattern: /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g, replacement: "[redacted:aws-key]" },
	{ kind: "secret", name: "api-key", pattern: /\b(?:sk-(?:ant-|proj-)?[A-Za-z0-9_-]{20,}|[rs]k_(?:live|test)_[A-Za-z0-9]{16,}|xox[abprs]-[A-Za-z0-9-]{10,})/g, replacement: "[redacted:api-key]" },
	{ kind: "secret", name: "assignment", pattern: /\b((?:password|passwd|pwd|secret|client[_-]?secret|api[_-]?key|access[_-]?token|account[_-]?key|shared[_-]?access[_-]?key)["']?\s*[:=]\s*["']?)[^\s"',;]{6,}/gi, replacement: "$1[redacted:secret]" },
	{ kind: "card", name: "card-number", pattern: /(?<!\d)\d(?:[ -]?\d){12,18}(?!\d)/g, replacement: "[redacted:card]", accept: luhn },
	{ kind: "card", name: "card-security-code", pattern: /\b(cvv2?|cvc2?|csc|security code)(\s*[:=]?\s*)\d{3,4}\b/gi, replacement: "$1$2[redacted:cvc]" },
	{ kind: "card", name: "card-expiry", pattern: /\b(exp(?:iry|iration)?(?: date)?)(\s*[:=]?\s*)(?:0[1-9]|1[0-2])\s*\/\s*(?:\d{4}|\d{2})\b/gi, replacement: "$1$2[redacted:expiry]" },
	{ kind: "personal", name: "email", pattern: /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}\b/g, replacement: "[redacted:email]" },
	{ kind: "personal", name: "phone", pattern: /(?:\+[1-9]\d{0,2}[ .-]?)?(?:\(\d{3}\)|\b\d{3})[ .-]\d{3}[ .-]\d{4}\b/g, replacement: "[redacted:phone]" },
	{ kind: "personal", name: "us-ssn", pattern: /\b\d{3}-\d{2}-\d{4}\b/g, replacement: "[redacted:ssn]" },
];

export function redact(text: string, profile: Profile, rules: readonly Rule[] = RULES): string {
	const kinds: readonly RuleKind[] = PROFILES[profile];
	let out = text;
	for (const rule of rules) {
		if (!kinds.includes(rule.kind)) continue;
		out = out.replace(rule.pattern, (match: string, ...rest: unknown[]) => {
			if (rule.accept && !rule.accept(match)) return match;
			const groups = rest.slice(0, -2);
			return rule.replacement.replace(/\$(\d)/g, (_, n: string) => String(groups[Number(n) - 1] ?? ""));
		});
	}
	return out;
}

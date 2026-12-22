// The Permissions page (docs/spec/04-authority.md#what-the-owner-delegates): what each role may decide for the company,
// which it may only once the owner signed it, and the forms that open the document the owner signs.
import type { PermissionKind } from "../core/authority/kinds.ts";
import type { Decider } from "../control/authority/delegations.ts";
import { csrfField, type Html, h, role } from "./page.ts";

const MAY: Record<Exclude<PermissionKind, "policy">, string> = {
	spend: "spending, within treasury's limits",
	data: "mail to customers and other uses of their data",
	scope: "what a connector may reach",
	"hold.release": "releasing a hold",
	consult: "asking a specialist",
	infra: "releases and infrastructure changes",
	staff: "hiring, within its allowance",
};
const may = (k: PermissionKind) => MAY[k as keyof typeof MAY];
const line = (k: PermissionKind) => may(k).charAt(0).toUpperCase() + may(k).slice(1);
export const nameOf = (d: Pick<Decider, "title" | "skill" | "business">) => `${d.title === "worker" && d.skill ? role(d.skill) : role(d.title)}${d.business ? ` of ${d.business}` : ""}`;

// What the document says, in one sentence per role, above the document the owner signs.
export const says = (acts: readonly { of: Decider; kinds: readonly PermissionKind[] }[], revoked: boolean): Html =>
	h`<ul class="says">${acts.map((a) => h`<li>The ${nameOf(a.of)} ${revoked ? "may no longer decide" : "may decide"} ${a.kinds.map(may).join("; ")}.</li>`)}</ul>`;

const act = (csrf: string, of: string, what: "grant" | "withdraw", label: string, about: string, primary = false): Html =>
	h`<form method="post" action="/permissions/preview">${csrfField(csrf)}<input type="hidden" name="role" value="${of}"><button name="act" value="${what}"${primary ? h` class="primary"` : null} aria-label="${label} ${about}">${label}</button></form>`;

const row = (d: Decider, csrf: string): Html => {
	const open = [...d.waiting, ...d.withdrawn];
	return h`<tr><td class="name" data-label="Role">${nameOf(d)}</td>
<td data-label="May decide">${d.held.length ? h`<ul class="plain">${d.held.map((k) => h`<li>${line(k)}</li>`)}</ul>` : "Nothing yet"}</td>
<td data-label="Not signed">${open.length ? h`<ul class="plain">${open.map((k) => h`<li>${line(k)}${d.withdrawn.includes(k) ? h` <span class="sub">you took it back</span>` : null}</li>`)}</ul>` : "Nothing"}</td>
<td class="acts">${open.length ? act(csrf, d.role, "grant", "Review and sign", `what the ${nameOf(d)} may decide`) : null}${d.held.length ? act(csrf, d.role, "withdraw", "Take back", `what the ${nameOf(d)} may decide`) : null}</td></tr>`;
};

export function permissionsPage(deciders: Decider[], csrf: string): Html {
	if (!deciders.length) return h`<p class="empty">The company has no role that decides anything yet.</p>`;
	const waiting = deciders.filter((d) => d.waiting.length);
	return h`<p>${waiting.length ? `${waiting.length} of ${deciders.length} roles ${waiting.length === 1 ? "waits" : "wait"} on your signature.` : "You signed for every role."} A role decides only what you sign here, and treasury's limits and the review board still apply to it.</p>
<p class="meta">A new venture's general manager waits here until you sign. Take a permission back at any time: it stops at once, and the role's open requests wait.</p>
${waiting.length > 1 ? h`<div class="sign-all">${act(csrf, "", "grant", `Review and sign all ${waiting.length}`, "roles that wait", true)}</div>` : null}
<div class="table-wrap"><table class="permissions"><thead><tr><th scope="col">Role</th><th scope="col">May decide</th><th scope="col">Not signed</th><th scope="col"><span class="sr">Change</span></th></tr></thead><tbody>${deciders.map((d) => row(d, csrf))}</tbody></table></div>`;
}

// What the Approvals page says of the roles that wait on the owner's signature.
export function waitingRoles(deciders: Decider[]): Html | null {
	const waiting = deciders.filter((d) => d.waiting.length);
	if (!waiting.length) return null;
	return h`<p class="warn"><a href="/permissions">Sign what ${waiting.length === 1 ? `the ${nameOf(waiting[0] as Decider)}` : `${waiting.length} roles`} may decide</a>. Until you do, the requests that go to ${waiting.length === 1 ? "it" : "them"} wait.</p>`;
}

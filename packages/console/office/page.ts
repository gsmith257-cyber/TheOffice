// The office page (build plan PR-16): the building, the selected desk, the timeline table and the handoffs. Server
// rendered like every console page: each value goes through the console's h`` template, which escapes it. The live
// endpoint sends the same regions, so the browser never builds markup from data.
import { createHash } from "node:crypto";
import type { Instant } from "../../core/treasury/keys.ts";
import { h, type Html } from "../page.ts";
import { type AvatarState, type Desk, formatCursor, type HandoffView, type Office, type OfficeType, type Room, type TaskView } from "./project.ts";

const STATE: Record<AvatarState, string> = { working: "Working", waiting: "Waiting", held: "Held", offline: "Offline", idle: "Idle" };
const LAST: Partial<Record<OfficeType, string>> = {
	"task.created": "Created",
	"task.claimed": "Claimed",
	"task.waiting": "Waiting on an answer",
	"agent_run.started": "Run started",
	"agent_run.finished": "Run finished",
	"action.requested": "Requested an action",
	"approval.requested": "Approval requested",
	"approval.decided": "Approval decided",
};
const title = (name: string) => (["gm", "ceo"].includes(name) ? name.toUpperCase() : name.charAt(0).toUpperCase() + name.slice(1).replaceAll("-", " ").replaceAll("_", " "));
const lastText = (t: TaskView) => (t.last.from ? `Handed over by ${title(t.last.from)}` : (LAST[t.last.type] ?? t.last.type));
// A time of day, with its date when it is not today.
const time = (iso: Instant, now: Instant) => h`<time datetime="${iso}">${iso.slice(0, 10) === now.slice(0, 10) ? iso.slice(11, 19) : `${iso.slice(0, 10)} ${iso.slice(11, 16)}`}</time>`;
const day = (iso: Instant) => `${iso.slice(0, 10)} ${iso.slice(11, 16)} UTC`;
export const deskId = (key: string) => `desk-${key.replace(/[^A-Za-z0-9_-]/g, "-")}`;
const deskHref = (key: string) => `/office?desk=${encodeURIComponent(key)}`;
const notAvailable = (why: string) => h`<span class="na">Not available</span> <span class="sub">${why}</span>`;

function deskTile(d: Desk, selected: string | null): Html {
	const n = d.tasks.length;
	const tasks = `${n === 1 ? "Task" : `${n} tasks`}: ${d.tasks.slice(0, 5).map((t) => t.type).join(", ")}${n > 5 ? `, and ${n - 5} more` : ""}`;
	return h`<li class="desk s-${d.state}" id="${deskId(d.key)}" data-desk-box="${d.key}"><a href="${deskHref(d.key)}" data-desk="${d.key}" id="${deskId(d.key)}-link"${selected === d.key ? h` aria-current="true"` : ""} aria-label="${`${title(d.roleName)}: ${STATE[d.state]}. ${tasks}.`}">
<span class="avatar" aria-hidden="true"></span><span class="ident"><span class="role">${title(d.roleName)}</span><span class="state">${STATE[d.state]}</span></span></a>
<ul class="chips">${d.tasks.map((t) => h`<li class="chip s-${t.state}" data-task="${t.id}"><span class="dot" aria-hidden="true"></span>${t.type}</li>`)}</ul></li>`;
}

function roomBlock(r: Room, selected: string | null): Html {
	return h`<section class="room${r.shared ? " shared" : ""}" aria-labelledby="${`room-${r.key}`}" data-room="${r.key}"><h3 id="${`room-${r.key}`}">${r.name}</h3>
${r.desks.length ? h`<ul class="desks">${r.desks.map((d) => deskTile(d, selected))}</ul>` : h`<p class="empty">No open tasks.</p>`}</section>`;
}

export function building(o: Office, selected: string | null): Html {
	const ventures = o.rooms.filter((r) => !r.shared);
	const shared = o.rooms.filter((r) => r.shared);
	return h`${ventures.length ? h`<div class="floors">${ventures.map((r) => roomBlock(r, selected))}</div>` : h`<p class="empty">No ventures yet. Each one gets a floor here.</p>`}
<div class="ground">${shared.map((r) => roomBlock(r, selected))}</div>`;
}

function taskFacts(t: TaskView, now: Instant): Html {
	const pending = t.requests.filter((q) => q.outcome === null);
	const toOwner = pending.filter((q) => q.approvers.includes("owner"));
	const hours = t.deadline ? Math.round((Date.parse(t.deadline) - Date.parse(now)) / 3_600_000) : 0;
	return h`<dl class="facts">
<div><dt>State</dt><dd>${STATE[t.state]} since ${day(t.since)}. ${lastText(t)}.</dd></div>
<div><dt>Requested decision</dt><dd>${pending.length ? pending.map((q, i) => h`${i ? "; " : ""}${q.kind}, waiting on ${q.approvers.length ? q.approvers.join(", ") : "routing"}`) : "None recorded."}</dd></div>
<div><dt>Evidence</dt><dd>${toOwner.length ? toOwner.map((q) => h`<a href="${`/approvals#${q.id}`}">${q.kind} request in Approvals</a> `) : notAvailable("No event names an artifact or receipt for the task yet.")}</dd></div>
<div><dt>Current spend</dt><dd>${notAvailable("No event ties a reservation to its task yet.")}</dd></div>
<div><dt>Remaining authority</dt><dd>${notAvailable("No event carries a role's remaining authority.")}</dd></div>
<div><dt>Dependency</dt><dd>${t.parent ? h`Follows task <code>${t.parent}</code>.` : pending.length ? "Its pending request." : "None recorded."}</dd></div>
<div><dt>Next deadline</dt><dd>${t.deadline ? `${day(t.deadline)}, ${hours >= 0 ? `in ${hours} h` : `${-hours} h overdue`}` : "None recorded."}</dd></div>
<div><dt>Last heartbeat</dt><dd>${notAvailable("No event records a run heartbeat yet.")}</dd></div></dl>`;
}

export function panel(o: Office, selected: string | null, now: Instant): Html {
	const d = selected ? o.rooms.flatMap((r) => r.desks).find((x) => x.key === selected) : undefined;
	if (!d) return h`<h2 id="desk-title" tabindex="-1">Desk</h2><p class="empty">${selected ? "That desk has no open task now." : "Select a desk on the map or a row in the timeline to see its work."}</p>`;
	const room = o.rooms.find((r) => r.key === d.room);
	return h`<h2 id="desk-title" tabindex="-1">${title(d.roleName)}, ${room?.name ?? ""}</h2><p class="meta"><span class="pill s-${d.state}">${STATE[d.state]}</span> ${d.tasks.length} open ${d.tasks.length === 1 ? "task" : "tasks"}</p>
${d.tasks.map((t) => h`<section class="task" data-task="${t.id}"><h3>${t.type} <code class="sub">${t.id}</code></h3>${taskFacts(t, now)}</section>`)}
<h3>Owner controls</h3><ul class="controls"><li><a href="/approvals">Approvals</a></li><li><a href="/">Stop or resume on Cash</a></li><li><a href="/batch">Weekly batch</a></li><li><a href="/policy">Policy</a></li></ul>
<p class="sub">Revoking a connector and the vault page are not in the console yet.</p>`;
}

export function timeline(o: Office, selected: string | null, now: Instant): Html {
	const name = (t: TaskView) => title(o.rooms.flatMap((r) => r.desks).find((d) => d.key === t.desk)?.roleName ?? "");
	const room = (t: TaskView) => o.rooms.find((r) => r.key === t.room)?.name ?? "";
	if (!o.tasks.length) return h`<p class="empty">No open tasks. A task appears here with its first event.</p>`;
	return h`<table class="timeline"><thead><tr><th scope="col">Since</th><th scope="col">Room</th><th scope="col">Desk</th><th scope="col">Task</th><th scope="col">State</th><th scope="col">Last event</th></tr></thead><tbody>
${o.tasks.map((t) => h`<tr data-task="${t.id}" class="s-${t.state}${selected === t.desk ? " selected" : ""}"><td data-label="Since">${time(t.since, now)}</td><td data-label="Room">${room(t)}</td><td data-label="Desk">${name(t)}</td><td data-label="Task"><a href="${deskHref(t.desk)}" data-desk="${t.desk}" id="${`row-${t.id}`}">${t.type}</a></td><td data-label="State"><span class="pill s-${t.state}">${STATE[t.state]}</span></td><td data-label="Last event">${lastText(t)}</td></tr>`)}</tbody></table>`;
}

// A handoff as the live endpoint sends it: the desks the baton travels between, the task type it carries, and the words
// the page announces. The page sets each as text.
export const liveHandoff = (x: HandoffView) => ({ event: x.event, from: deskId(x.fromDesk), to: deskId(x.toDesk), type: x.taskType, text: `${x.taskType} handed from ${title(x.fromName)} to ${title(x.toName)}` });

export function handoffList(hs: readonly HandoffView[], now: Instant): Html {
	if (!hs.length) return h`<p class="empty">No handoffs yet. One appears when a task is claimed by a role other than its last claimant.</p>`;
	return h`<ol class="handoffs">${hs.map((x) => h`<li data-handoff="${x.event}" data-task="${x.task}">${time(x.at, now)} <strong>${x.taskType}</strong> from ${title(x.fromName)} to ${title(x.toName)}${x.room ? `, ${x.room}` : ""}</li>`)}</ol>`;
}

function counts(o: Office): Html {
	const desks = o.rooms.reduce((n, r) => n + r.desks.length, 0);
	return h`${o.tasks.length} open ${o.tasks.length === 1 ? "task" : "tasks"} at ${desks} ${desks === 1 ? "desk" : "desks"}.`;
}

// The parts of the page that change, each with a hash of its markup. A poll sends back the hashes its page shows, and
// the live endpoint sends only the regions whose markup differs.
export const REGIONS = ["counts", "building", "panel", "timeline", "handoffs"] as const;
export type Region = (typeof REGIONS)[number];
export type Rendered = Record<Region, { html: string; hash: string }>;
export function regions(o: Office, selected: string | null, now: Instant): Rendered {
	const html: Record<Region, string> = { counts: counts(o).html, building: building(o, selected).html, panel: panel(o, selected, now).html, timeline: timeline(o, selected, now).html, handoffs: handoffList(o.handoffs, now).html };
	const hashed = (k: Region) => ({ html: html[k], hash: createHash("sha256").update(html[k]).digest("base64url").slice(0, 16) });
	return Object.fromEntries(REGIONS.map((k) => [k, hashed(k)])) as Rendered;
}

export function officePage(o: Office, r: Rendered, selected: string | null, now: Instant): Html {
	const region = (k: Region) => h`data-region="${k}" data-hash="${r[k].hash}">${{ html: r[k].html }}`;
	return h`<p class="meta" id="office-status"><span id="office-counts" ${region("counts")}</span> <span id="office-updated">Updated ${time(now, now)} UTC.</span></p>
<div class="office" id="office" data-cursor="${formatCursor(o.cursor)}" data-desk="${selected ?? ""}">
<section class="building" aria-labelledby="map-title"><h2 id="map-title" class="sr">Room map</h2><div id="office-building" ${region("building")}</div></section>
<aside class="desk-panel" id="desk-panel" aria-labelledby="desk-title" ${region("panel")}</aside></div>
<section class="panel" aria-labelledby="timeline-title"><h2 id="timeline-title">Timeline</h2><p class="meta">Every open task on the map, the latest change first.</p><div id="office-timeline" ${region("timeline")}</div></section>
<section class="panel" aria-labelledby="handoffs-title"><h2 id="handoffs-title">Handoffs</h2><div id="office-handoffs" ${region("handoffs")}</div></section>
<div class="sr" aria-live="polite" id="office-announce"></div>`;
}

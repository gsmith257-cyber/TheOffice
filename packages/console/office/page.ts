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

// A keyed list: a container with data-list whose children each carry data-key. In a region's markup the list is a
// marker that part() fills with its items, so the live endpoint can send a changed row, desk or chip on its own.
type Item = { key: string; html: string; hash: string };
type Lists = Map<string, Item[]>;
const digest = (s: string, n: number) => createHash("sha256").update(s).digest("base64url").slice(0, n);
function keyed(lists: Lists, id: string, items: [key: string, html: Html][]): Html {
	lists.set(id, items.map(([key, x]) => ({ key, html: x.html, hash: digest(x.html, 12) })));
	return { html: `<!--list:${id}-->` };
}

// A desk's chips are a list of their own, so a task joining a desk sends its chip and the desk's head, not every chip.
function deskTile(d: Desk, selected: string | null, lists: Lists): [string, Html] {
	const n = d.tasks.length;
	const tasks = `${n === 1 ? "Task" : `${n} tasks`}: ${d.tasks.slice(0, 5).map((t) => t.type).join(", ")}${n > 5 ? `, and ${n - 5} more` : ""}`;
	const chips = `chips-${deskId(d.key)}`;
	return [d.key, h`<li class="desk s-${d.state}" id="${deskId(d.key)}" data-key="${d.key}" data-desk-box="${d.key}"><a href="${deskHref(d.key)}" data-desk="${d.key}" id="${deskId(d.key)}-link"${selected === d.key ? h` aria-current="true"` : ""} aria-label="${`${title(d.roleName)}: ${STATE[d.state]}. ${tasks}.`}">
<span class="avatar" aria-hidden="true"></span><span class="ident"><span class="role">${title(d.roleName)}</span><span class="state">${STATE[d.state]}</span></span></a>
<ul class="chips" data-list="${chips}">${keyed(lists, chips, d.tasks.map((t) => [t.id, h`<li class="chip s-${t.state}" data-task="${t.id}" data-key="${t.id}"><span class="dot" aria-hidden="true"></span>${t.type}</li>`]))}</ul></li>`];
}

function roomBlock(r: Room, selected: string | null, lists: Lists): Html {
	const desks = `desks-${deskId(r.key)}`;
	return h`<section class="room${r.shared ? " shared" : ""}" aria-labelledby="${`room-${r.key}`}" data-room="${r.key}"><h3 id="${`room-${r.key}`}">${r.name}</h3>
${r.desks.length ? h`<ul class="desks" data-list="${desks}">${keyed(lists, desks, r.desks.map((d) => deskTile(d, selected, lists)))}</ul>` : h`<p class="empty">No open tasks.</p>`}</section>`;
}

function building(o: Office, selected: string | null, lists: Lists): Html {
	const ventures = o.rooms.filter((r) => !r.shared);
	const shared = o.rooms.filter((r) => r.shared);
	return h`${ventures.length ? h`<div class="floors">${ventures.map((r) => roomBlock(r, selected, lists))}</div>` : h`<p class="empty">No ventures yet. Each one gets a floor here.</p>`}
<div class="ground">${shared.map((r) => roomBlock(r, selected, lists))}</div>`;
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

function panel(o: Office, selected: string | null, now: Instant, lists: Lists): Html {
	const d = selected ? o.rooms.flatMap((r) => r.desks).find((x) => x.key === selected) : undefined;
	if (!d) return h`<h2 id="desk-title" tabindex="-1">Desk</h2><p class="empty">${selected ? "That desk has no open task now." : "Select a desk on the map or a row in the timeline to see its work."}</p>`;
	const room = o.rooms.find((r) => r.key === d.room);
	return h`<h2 id="desk-title" tabindex="-1">${title(d.roleName)}, ${room?.name ?? ""}</h2><p class="meta"><span class="pill s-${d.state}">${STATE[d.state]}</span> ${d.tasks.length} open ${d.tasks.length === 1 ? "task" : "tasks"}</p>
<div data-list="tasks">${keyed(lists, "tasks", d.tasks.map((t) => [t.id, h`<section class="task" data-task="${t.id}" data-key="${t.id}"><h3>${t.type} <code class="sub">${t.id}</code></h3>${taskFacts(t, now)}</section>`]))}</div>
<h3>Owner controls</h3><ul class="controls"><li><a href="/approvals">Approvals</a></li><li><a href="/">Stop or resume on Cash</a></li><li><a href="/batch">Weekly batch</a></li><li><a href="/policy">Policy</a></li></ul>
<p class="sub">Revoking a connector and the vault page are not in the console yet.</p>`;
}

function timeline(o: Office, selected: string | null, now: Instant, lists: Lists): Html {
	const name = (t: TaskView) => title(o.rooms.flatMap((r) => r.desks).find((d) => d.key === t.desk)?.roleName ?? "");
	const room = (t: TaskView) => o.rooms.find((r) => r.key === t.room)?.name ?? "";
	if (!o.tasks.length) return h`<p class="empty">No open tasks. A task appears here with its first event.</p>`;
	return h`<table class="timeline"><thead><tr><th scope="col">Since</th><th scope="col">Room</th><th scope="col">Desk</th><th scope="col">Task</th><th scope="col">State</th><th scope="col">Last event</th></tr></thead><tbody data-list="rows">
${keyed(lists, "rows", o.tasks.map((t) => [t.id, h`<tr data-task="${t.id}" data-key="${t.id}" class="s-${t.state}${selected === t.desk ? " selected" : ""}"><td data-label="Since">${time(t.since, now)}</td><td data-label="Room">${room(t)}</td><td data-label="Desk">${name(t)}</td><td data-label="Task"><a href="${deskHref(t.desk)}" data-desk="${t.desk}" id="${`row-${t.id}`}">${t.type}</a></td><td data-label="State"><span class="pill s-${t.state}">${STATE[t.state]}</span></td><td data-label="Last event">${lastText(t)}</td></tr>`]))}</tbody></table>`;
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
// the live endpoint sends only the regions whose markup differs, as little of each as the page needs (delta()).
export const REGIONS = ["counts", "building", "panel", "timeline", "handoffs"] as const;
export type Region = (typeof REGIONS)[number];
// A region: its markup and its hash; its shell, the hash of its markup with a marker in place of each keyed list; and
// each list's items, parents before the lists inside their items.
export type Part = { html: string; hash: string; shell: string; lists: Lists };
export type Rendered = Record<Region, Part>;
function part(render: (lists: Lists) => Html): Part {
	const lists: Lists = new Map();
	const shell = render(lists).html;
	const order: Lists = new Map();
	const fill = (s: string): string =>
		s.replace(/<!--list:([\w-]+)-->/g, (_, id: string) => {
			const items = lists.get(id) ?? [];
			order.set(id, items);
			return items.map((i) => fill(i.html)).join("");
		});
	const html = fill(shell);
	return { html, hash: digest(html, 16), shell: digest(shell, 16), lists: order };
}
export function regions(o: Office, selected: string | null, now: Instant): Rendered {
	return {
		counts: part(() => counts(o)),
		building: part((l) => building(o, selected, l)),
		panel: part((l) => panel(o, selected, now, l)),
		timeline: part((l) => timeline(o, selected, now, l)),
		handoffs: part(() => handoffList(o.handoffs, now)),
	};
}

// What the server remembers of a region it rendered, to answer a page that shows it: the shell and each list's item
// hashes by key, in order.
export type Known = { shell: string; lists: Map<string, Map<string, string>> };
export const known = (p: Part): Known => ({ shell: p.shell, lists: new Map([...p.lists].map(([id, items]) => [id, new Map(items.map((i) => [i.key, i.hash]))])) });
// What a region sends a page that shows `had`. The whole markup when the server does not know what the page shows or
// the shell changed. Otherwise each list whose items or order changed: its keys in order when the order changed, else
// null, and the markup of each item the page lacks.
export type Sent = { hash: string; html: string } | { hash: string; lists: [id: string, order: string[] | null, items: [key: string, html: string][]][] };
export function delta(had: Known | undefined, now: Part): Sent {
	if (!had || had.shell !== now.shell) return { hash: now.hash, html: now.html };
	const lists: [string, string[] | null, [string, string][]][] = [];
	for (const [id, items] of now.lists) {
		const was = had.lists.get(id) ?? new Map<string, string>();
		const keys = [...was.keys()];
		const moved = keys.length !== items.length || items.some((i, n) => i.key !== keys[n]);
		const fresh = items.filter((i) => was.get(i.key) !== i.hash).map((i): [string, string] => [i.key, i.html]);
		if (moved || fresh.length) lists.push([id, moved ? items.map((i) => i.key) : null, fresh]);
	}
	return { hash: now.hash, lists };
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

// The `hosting` view (L153): what a role needs to write a change plan (docs/spec/18-venture-infrastructure.md). Where a
// new resource goes, the resources the company's applied plans left standing with the plan that last changed each, and the
// standard stack's dated prices. A role reads its own businesses' resources, and a company role every one.
import { readFileSync } from "node:fs";
import type pg from "pg";
import type { BusinessId, LegalEntityId } from "../../core/ids.ts";

// control's settings of the same names as the executor's: the ventures' apps as `<subscription id>/<resource group>`, the
// company GitLab's VM by its resource id with its region, and the region of the ventures' apps.
export type Hosting = { VENTURE_APPS?: string; VENTURE_LOCATION?: string; GITLAB_VM?: string; GITLAB_LOCATION?: string };
type Place = { region: string; ids: Readonly<Record<string, string>> };

const PRICES = JSON.parse(readFileSync(new URL("../../../spec/provisioning/prices.json", import.meta.url), "utf8"));

// A venture's runner job, as packages/executor/infra/runners.ts names it.
const jobOf = (business: BusinessId | null) => (business ? `job-${business.slice(business.indexOf("_") + 1).toLowerCase()}` : "job-<the business id after biz_, in lower case>");

// A half-given place is refused at start: a session would write plans against a group or a region nobody set.
export function hostingRefusals(h: Hosting): string[] {
	const pair = (a: string | undefined, shape: RegExp, b: string | undefined, name: string) => (a === undefined && b === undefined ? [] : a !== undefined && shape.test(a) && b !== undefined && /^[a-z0-9]{2,40}$/.test(b) ? [] : [name]);
	return [
		...pair(h.VENTURE_APPS, /^[0-9a-f-]{36}\/[A-Za-z0-9._()-]{1,90}$/i, h.VENTURE_LOCATION, "venture_apps_invalid"),
		...pair(h.GITLAB_VM, /^\/subscriptions\/[0-9a-f-]{36}\/resourceGroups\/[^/]+\/providers\/Microsoft\.Compute\/virtualMachines\/[^/]+$/i, h.GITLAB_LOCATION, "gitlab_vm_invalid"),
	];
}

function places(h: Hosting, business: BusinessId | null): { ventures: Place | null; gitlab: Place | null } {
	const [subscription, group] = (h.VENTURE_APPS ?? "").split("/");
	const at = `/subscriptions/${subscription}/resourceGroups/${group}/providers`;
	const vm = h.GITLAB_VM;
	const near = vm?.slice(0, vm.toLowerCase().indexOf("/providers/"));
	return {
		ventures: h.VENTURE_APPS && h.VENTURE_LOCATION ? { region: h.VENTURE_LOCATION, ids: { app: `${at}/Microsoft.App/containerApps/<the app's name>`, domain: `${at}/Microsoft.DomainRegistration/domains/<the domain>`, dns_zone: `${at}/Microsoft.Network/dnszones/<the domain>` } } : null,
		gitlab: vm && h.GITLAB_LOCATION ? { region: h.GITLAB_LOCATION, ids: { runner_job: `${near}/providers/Microsoft.App/jobs/${jobOf(business)}`, gitlab_vm: vm } } : null,
	};
}

// `may` holds the businesses the reader may see, or null for every one and the company's own.
export async function hostingView(db: pg.PoolClient | pg.Pool, h: Hosting, r: { entity: LegalEntityId; business: BusinessId | null; may: readonly string[] | null }): Promise<unknown> {
	return {
		places: places(h, r.business),
		// The last change of each resource that took effect, but for a removal.
		resources: (
			await db.query(
				`select * from (
					select distinct on (lower(c.resource)) c.resource, c.change, c.applied_at, p.id as change_plan, p.business, x.size, p.body ->> 'region' as region, x.template, p.body -> 'cost' -> 'terms' as terms, p.body -> 'lifetime' as lifetime, p.body -> 'data' as data, p.body -> 'network' as network
					from change_result c join change_plan p on p.id = c.plan
					cross join lateral (select e ->> 'size' as size, e -> 'template' as template from jsonb_array_elements(p.body -> 'resources') e where lower(e ->> 'id') = lower(c.resource) limit 1) x
					where p.entity = $1 and c.outcome = 'succeeded' and ($2::text[] is null or p.business = any ($2)) order by lower(c.resource), c.applied_at desc, p.id desc
				) last where change <> 'remove' order by business nulls first, resource limit 200`,
				[r.entity, r.may],
			)
		).rows,
		prices: PRICES,
	};
}

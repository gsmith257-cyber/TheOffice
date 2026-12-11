// The one read of a metric's value that the improvement backlog makes: a metric of PR-15b's registry
// (packages/core/metrics, G-44) over the range [from, to), for an item's business, or for the entity's whole company
// when the item has none. The registry computes the value from its records, so no reading is typed or stored for it.
import { metricNamed, type Queryable, readMetric } from "../../core/metrics/registry.ts";

export type Reading = { value: number; from: string; as_of: string };

export const registered = (metric: string): boolean => metricNamed(metric) !== undefined;

export async function metricValue(q: Queryable, x: { metric: string; entity: string; business: string | null; from: string; to: string }): Promise<Reading> {
	const r = await readMetric(q, x.metric, { entity: x.entity, business: x.business }, x.from, x.to);
	return { value: r.value, from: x.from, as_of: x.to };
}

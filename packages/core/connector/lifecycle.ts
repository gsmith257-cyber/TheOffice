// The connector lifecycle (docs/spec/03-domain-model.md#connector-lifecycle) for the connectors a venture's
// provisioning plan makes. control writes the business's connector `approved` when the plan step that names it is done,
// moves it to `tested` on its first call that landed, and to `live` when its provider needs no owner bootstrap.
import { NEW_MESSAGE_PROVIDER, NO_EFFECTS_FEED, RUNNER_PROVIDER } from "./manifest.ts";

export const CONNECTOR_STATES = ["proposed", "approved", "tested", "live", "revoked"] as const;
export type ConnectorState = (typeof CONNECTOR_STATES)[number];

// The provider a step may name, the step kind that makes its connector, and whether it goes live only after the owner's
// bootstrap. A venture's hosting and runner come by change plan, and its setup inside the company's own processor and
// sending accounts by a configure step: none of them needs the owner. The venture's app in the owner's Microsoft 365
// tenant does. Any other provider joins this table by a code change, with its manifest and adapter.
export const STEP_CONNECTORS: Readonly<Record<string, { step: "change_plan" | "configure"; bootstrap: boolean }>> = {
	"azure-containerapps": { step: "change_plan", bootstrap: false },
	[RUNNER_PROVIDER]: { step: "change_plan", bootstrap: false },
	stripe: { step: "configure", bootstrap: false },
	[NEW_MESSAGE_PROVIDER]: { step: "configure", bootstrap: false },
	"m365-mail": { step: "configure", bootstrap: true },
};

// The move a step-made connector takes next, or null while it waits. `landed`: a call through it landed. A provider no
// call goes through is tested by its step's own completion. A connector that needs the owner's bootstrap waits in
// `tested` until `bootstrapped`: the owner cleared the connector's own vault exception, which records it (L74).
export function nextMove(provider: string, state: ConnectorState, landed: boolean, bootstrapped = false): ConnectorState | null {
	const rule = STEP_CONNECTORS[provider];
	if (!rule) return null;
	if (state === "approved") return landed || Object.hasOwn(NO_EFFECTS_FEED, provider) ? "tested" : null;
	if (state === "tested") return rule.bootstrap && !bootstrapped ? null : "live";
	return null;
}

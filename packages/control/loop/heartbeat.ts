// The heartbeats the dead-man's switch reads (docs/spec/14-operating-loop.md#dead-mans-switch). The watchdog writes
// `watchdog` after each pass, and the daily venture review writes `daily-report` after each completed run, each as a
// blob in the heartbeat container of infra/deadman/. The alert there fires when a blob has had no write for its
// window, so the switch needs nothing from the control plane but these writes.
//
// The write is Put Blob on the Blob service REST API with a Microsoft Entra token for https://storage.azure.com/
// (https://learn.microsoft.com/rest/api/storageservices/put-blob and
// https://learn.microsoft.com/rest/api/storageservices/authorize-with-azure-active-directory, read 7 December 2026).
// control's managed identity holds Storage Blob Data Contributor on that one container and nothing else there.
import type { Instant } from "../../core/treasury/keys.ts";

export const HEARTBEATS = ["watchdog", "daily-report"] as const;
export type Heartbeat = (typeof HEARTBEATS)[number];

export type Fetch = (url: string, init: { method: string; headers: Record<string, string>; body: string }) => Promise<{ status: number }>;

// The Blob service version the write names; Entra authorization needs 2017-11-09 or later.
export const STORAGE_VERSION = "2025-01-05";

// `container` is the heartbeat container's URL, such as https://<account>.blob.core.windows.net/heartbeats. `token`
// gives a current Entra access token for the storage audience.
export function heartbeats(f: Fetch, container: string, token: () => Promise<string>) {
	return async (beat: Heartbeat, at: Instant): Promise<void> => {
		const body = JSON.stringify({ beat, at });
		const r = await f(`${container}/${beat}`, {
			method: "PUT",
			headers: { authorization: `Bearer ${await token()}`, "x-ms-version": STORAGE_VERSION, "x-ms-blob-type": "BlockBlob", "content-type": "application/json" },
			body,
		});
		if (r.status !== 201) throw new Error(`heartbeat ${beat}: Put Blob answered ${r.status}`);
	};
}

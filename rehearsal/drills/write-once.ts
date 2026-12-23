// The write-once store drill: the rehearsal's audit store refuses an overwrite and a delete before the container's
// retention ends, as Azure's locked policies do in production.
import { type BlobStore, Refused } from "../../packages/audit/store.ts";
import { type DrillResult, judged } from "./drill.ts";

export type WriteOnceRecord = { blob: string; overwrite: string | null; remove: string | null };

export function judge(r: WriteOnceRecord): DrillResult {
	const failures: string[] = [];
	if (r.overwrite !== "exists") failures.push(`an overwrite of ${r.blob} was ${r.overwrite ? `refused as ${r.overwrite}` : "allowed"}`);
	if (r.remove !== "retained") failures.push(`an early delete of ${r.blob} was ${r.remove ? `refused as ${r.remove}` : "allowed"}`);
	return judged("write_once", failures, [r.blob, `overwrite ${r.overwrite}`, `delete ${r.remove}`]);
}

const refusal = async (p: Promise<unknown>): Promise<string | null> => {
	try {
		await p;
		return null;
	} catch (e) {
		if (e instanceof Refused) return e.code;
		throw e;
	}
};

export async function writeOnce(store: BlobStore, name: string): Promise<WriteOnceRecord> {
	const blob = `drills/write-once/${name}.json`;
	await store.create("general", blob, Buffer.from(JSON.stringify({ drill: "write_once", name })));
	return { blob, overwrite: await refusal(store.create("general", blob, Buffer.from("{}"))), remove: await refusal(store.remove("general", blob)) };
}

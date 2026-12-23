// The transcript-store interface, and the local write-once store of development and the rehearsal. The deployed runner
// writes to Azure's version-level immutable container, through packages/audit's blobTranscripts
// (docs/spec/17-audit-and-transcripts.md#agent-transcripts, G-72). A store takes one
// transcript per run, as it streams, and answers its SHA-256 and size when it closes. The local store creates each file
// exclusively and makes it read-only when it closes, so a second write for the same run fails.
import { createHash } from "node:crypto";
import { chmod, type FileHandle, open, unlink } from "node:fs/promises";
import { join } from "node:path";

export type Stored = { sha256: string; bytes: number };

export interface TranscriptWriter {
	write(chunk: string): Promise<void>;
	// Closes the transcript for good. Throws when it did not store, and then the run fails.
	finish(): Promise<Stored>;
}

export interface TranscriptStore {
	open(run: string): Promise<TranscriptWriter>;
}

export function localStore(dir: string): TranscriptStore {
	return {
		async open(run) {
			if (!/^run_[0-9A-HJKMNP-TV-Z]{26}$/.test(run)) throw new Error(`${run} is not a run id`);
			const path = join(dir, `${run}.jsonl`);
			const fh: FileHandle = await open(path, "wx", 0o600);
			const hash = createHash("sha256");
			let bytes = 0;
			let failed: unknown = null;
			return {
				async write(chunk) {
					const b = Buffer.from(chunk, "utf8");
					try {
						await fh.write(b);
					} catch (e) {
						failed ??= e;
						throw e;
					}
					hash.update(b);
					bytes += b.length;
				},
				async finish() {
					try {
						if (failed) throw failed;
						await fh.sync();
						await fh.close();
						await chmod(path, 0o444);
						return { sha256: hash.digest("hex"), bytes };
					} catch (e) {
						await fh.close().catch(() => {});
						await unlink(path).catch(() => {});
						throw e;
					}
				},
			};
		},
	};
}

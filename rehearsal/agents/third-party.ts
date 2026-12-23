// The image's pinned third-party copies (L29). Production's image build fetches each pin at its commit with
// packages/runner/third-party.ts --install, which needs the network the night lacks, so the night makes a fake copy of
// each at start, in the same <root>/<name>/<commit>/<path> folder. Its CLI is a fake and never loads a plugin.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PINS, pinDir } from "../../packages/runner/third-party.ts";

export function fakePins(root: string): void {
	for (const p of PINS) {
		const dir = join(pinDir(root, p), p.path);
		mkdirSync(dir, { recursive: true });
		writeFileSync(join(dir, "README.md"), `# The night's fake copy of ${p.name}\n\nThe rehearsal made this folder at start in place of ${p.source} at ${p.commit}. The night's CLIs are fakes and never load it.\n`);
	}
}

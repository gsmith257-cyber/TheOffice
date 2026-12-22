// The tar format, as far as a venture's image build needs it (docs/spec/18-venture-infrastructure.md, L141): the entries
// of the archive GitLab makes of a commit, that archive with one more file at its root, and an archive made from a set
// of files, which the fake GitLab answers. POSIX ustar, with pax's path and size records and GNU's long names read.
const BLOCK = 512;
export type Entry = { path: string; type: string; body: Buffer };
export class BadTar extends Error {}

const text = (b: Buffer): string => {
	const end = b.indexOf(0);
	return b.subarray(0, end < 0 ? b.length : end).toString("utf8");
};
const octal = (b: Buffer): number => {
	const s = text(b).trim();
	if (!/^[0-7]*$/.test(s)) throw new BadTar("a header's number is not octal");
	return s ? Number.parseInt(s, 8) : 0;
};
const sumOf = (h: Buffer): number => h.reduce((s, x, i) => s + (i >= 148 && i < 156 ? 32 : x), 0);
const padded = (n: number): number => Math.ceil(n / BLOCK) * BLOCK;

// pax's records, `<length> <key>=<value>\n`, the length its own digits and newline included.
function pax(b: Buffer): Map<string, string> {
	const out = new Map<string, string>();
	for (let at = 0; at < b.length; ) {
		const space = b.indexOf(32, at);
		const n = Number(b.subarray(at, space).toString("latin1"));
		if (space < 0 || !Number.isSafeInteger(n) || n <= space - at || at + n > b.length) throw new BadTar("a pax record is malformed");
		const [key, ...value] = b.subarray(space + 1, at + n - 1).toString("utf8").split("=");
		out.set(key!, value.join("="));
		at += n;
	}
	return out;
}

// Every entry in order, and where the last one ends: the end-of-archive blocks start there.
export function read(tar: Buffer): { entries: Entry[]; end: number } {
	const entries: Entry[] = [];
	let at = 0;
	let next: { path?: string | undefined; size?: number | undefined } = {};
	while (at + BLOCK <= tar.length) {
		const h = tar.subarray(at, at + BLOCK);
		if (h.every((x) => x === 0)) break;
		if (octal(h.subarray(148, 156)) !== sumOf(h)) throw new BadTar(`the header at byte ${at} fails its checksum`);
		const type = String.fromCharCode(h[156]!) === "\0" ? "0" : String.fromCharCode(h[156]!);
		// Only a pax or GNU header of its own sizes itself; the entry after it takes the size pax gave.
		const own = "xgLK".includes(type);
		const size = own ? octal(h.subarray(124, 136)) : (next.size ?? octal(h.subarray(124, 136)));
		const body = tar.subarray(at + BLOCK, at + BLOCK + size);
		if (body.length !== size) throw new BadTar("the archive ends inside a file");
		at += BLOCK + padded(size);
		if (type === "x") {
			const p = pax(body);
			next = { path: p.get("path") ?? next.path, size: p.has("size") ? Number(p.get("size")) : undefined };
		} else if (type === "L") next = { ...next, path: text(body) };
		else if (!own) {
			const prefix = text(h.subarray(345, 500));
			entries.push({ path: next.path ?? `${prefix ? `${prefix}/` : ""}${text(h.subarray(0, 100))}`, type, body });
			next = {};
		}
	}
	return { entries, end: at };
}

function header(path: string, size: number): Buffer {
	const h = Buffer.alloc(BLOCK);
	const name = Buffer.from(path, "utf8");
	// A name over 100 bytes splits at a slash, its folders in the prefix.
	let cut = 0;
	if (name.length > 100) {
		cut = name.indexOf(47, name.length - 101);
		if (cut <= 0 || cut > 155) throw new BadTar(`${path} is too long for a tar header`);
		name.copy(h, 345, 0, cut);
		cut++;
	}
	name.copy(h, 0, cut);
	h.write("0000644\0", 100, "latin1");
	h.write("0000000\0", 108, "latin1");
	h.write("0000000\0", 116, "latin1");
	h.write(`${size.toString(8).padStart(11, "0")}\0`, 124, "latin1");
	h.write("00000000000\0", 136, "latin1");
	h.write("0", 156, "latin1");
	h.write("ustar\0" + "00", 257, "latin1");
	h.write(`${sumOf(h).toString(8).padStart(6, "0")}\0 `, 148, "latin1");
	return h;
}
const file = (path: string, body: Buffer): Buffer[] => [header(path, body.length), body, Buffer.alloc(padded(body.length) - body.length)];
const END = Buffer.alloc(2 * BLOCK);

export const pack = (files: Readonly<Record<string, string>>): Buffer => Buffer.concat([...Object.entries(files).flatMap(([path, body]) => file(path, Buffer.from(body, "utf8"))), END]);

// An archive whose files all sit in one folder, with `path` added beside that folder, and the folder's name. The added
// file is the root's only one, so nothing in the archive takes its place.
export function beside(tar: Buffer, path: string, body: string): { folder: string; tar: Buffer } {
	const { entries, end } = read(tar);
	const folder = entries[0]?.path.split("/")[0] ?? "";
	if (!folder || folder === path) throw new BadTar("the archive holds no folder");
	for (const e of entries) {
		const parts = e.path.split("/");
		if (parts.length === 1 && e.type !== "5") throw new BadTar(`${e.path} is in no folder`);
		if (parts[0] !== folder || parts.includes("..")) throw new BadTar(`${e.path} is not in ${folder}`);
	}
	return { folder, tar: Buffer.concat([tar.subarray(0, end), pack({ [path]: body })]) };
}

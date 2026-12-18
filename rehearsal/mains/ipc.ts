// A rehearsal main's side of the driver's questions (run.ts startMain with `ipc`): each message is {id, cmd, args},
// and each answer is {id, ok, value} or {id, ok: false, error}. A main started without the channel answers nothing.
export type Handlers = Readonly<Record<string, (args: Record<string, unknown>) => Promise<unknown>>>;

export function answer(handlers: Handlers): void {
	const send = process.send?.bind(process);
	if (!send) return;
	process.on("message", (m: { id: number; cmd: string; args?: Record<string, unknown> }) => {
		const h = handlers[m.cmd];
		void (h ? h(m.args ?? {}) : Promise.reject(new Error(`no command ${m.cmd}`))).then(
			(value) => send({ id: m.id, ok: true, value }),
			(e: unknown) => send({ id: m.id, ok: false, error: e instanceof Error ? e.message : String(e) }),
		);
	});
}

export function need(k: string): string {
	const v = process.env[k];
	if (!v) {
		console.error(`${k} is unset`);
		process.exit(2);
	}
	return v;
}

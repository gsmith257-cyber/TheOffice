// The managed settings of a developer, designer or QA sandbox: a PreToolUse hook that records every built-in call
// through control before it runs (packages/control/tools/hook.ts), and that user and project settings cannot add to or
// turn off. The sandbox image installs them at Claude Code's managed-settings path, /etc/claude-code/managed-settings.json
// on Linux (code.claude.com/docs/en/settings.md); PR-12e builds that image.
//
// From code.claude.com/docs/en/hooks.md, read 7 December 2026: only exit code 2 blocks a call. Any other non-zero exit,
// a hook that cannot start, a timeout or output that does not parse is a failure, and the call goes ahead unless the
// handler sets "onFailure": "block" (Claude Code 2.1.295 and later). So PreToolUse sets it, and a hook that is missing,
// crashes or hangs blocks the call too. A subagent starts through the Agent tool, so this PreToolUse hook gates it like
// any other call. SubagentStart cannot block ("the session or subagent proceeds"), so it only records which subagent
// started; a refusal there stops nothing, and the Agent call before it is the gate.
//   node packages/runner/sandbox.ts HOOK_COMMAND   print the file for the image
export const managedSettings = (hook: string) => ({
	allowManagedHooksOnly: true,
	hooks: {
		PreToolUse: [{ matcher: "*", hooks: [{ type: "command", command: hook, timeout: 15, onFailure: "block" }] }],
		SubagentStart: [{ hooks: [{ type: "command", command: hook, timeout: 15 }] }],
	},
});

if (import.meta.main) {
	const hook = process.argv[2];
	if (!hook) {
		process.stderr.write("usage: node sandbox.ts HOOK_COMMAND\n");
		process.exit(1);
	}
	process.stdout.write(`${JSON.stringify(managedSettings(hook), null, "\t")}\n`);
}

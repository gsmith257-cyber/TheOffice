// The managed settings of a developer, designer or QA sandbox: PreToolUse and SubagentStart hooks that record every
// built-in call and every subagent through control before it runs (packages/control/tools/hook.ts), and that user and
// project settings cannot add to or turn off. The sandbox image installs them at Claude Code's managed-settings path,
// /etc/claude-code/managed-settings.json on Linux (code.claude.com/docs/en/settings.md); PR-12e builds that image.
//   node packages/runner/sandbox.ts HOOK_COMMAND   print the file for the image
export const managedSettings = (hook: string) => ({
	allowManagedHooksOnly: true,
	hooks: {
		PreToolUse: [{ matcher: "*", hooks: [{ type: "command", command: hook, timeout: 15 }] }],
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

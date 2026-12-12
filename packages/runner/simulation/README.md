# The simulation runner

Build plan PR-15c, gate G-65 ([simulations are reproducible code](../../../docs/spec/10-research-and-ventures.md#the-research-team)).
The simulation analyst submits a run through `control` (`submitSimulation` in
[`packages/control/research`](../../control/research/README.md#the-research-team)). This runner, as `office_runner`,
reads the run and its model record by id, runs the simulation in a sandbox, and records the outcome once. It never
starts an agent CLI.

| File | Holds |
|---|---|
| `subscription.ts` | the subscription simulation: `spec/research/simulate.ts`, the reference model, with holdbacks added to the cash path. Plain seeded code with no I/O. |
| `child.ts` | the sandboxed process: inputs as JSON on stdin, the result and its CPU time as JSON on stdout |
| `sandbox.ts` | starts a file of this folder in the sandbox, after checking that the host can make it, and reads `child.ts`'s outcome |
| `run.ts` | `runSubmitted`: builds the inputs from the model record, runs them, and records the run |
| `probe.ts` | a process the sandbox test runs in place of `child.ts`, which tries each way out |

```sh
node --test packages/runner/simulation/simulation.unit.test.ts   # the code against the reference, holdbacks, the sandbox, Perf
DATABASE_URL=postgresql://postgres@localhost:5432/office node --test packages/runner/simulation/simulation.db.test.ts
```

## A run

- **Inputs from the record.** `inputsOf` reads the model record's `simulation` block: cents become dollars and basis
  points become shares. A base run draws the acquisition cost from the record's low, base and high. A sensitivity run
  holds one assumption at its low or high, and every other at its base. The run's seed, run count and CPU cap come from
  the run row, which `control` filled from policy or copied from the run it repeats.
- **Holdbacks.** The share of each payment held until the refund window closes, and the dispute share until
  `dispute_days`, come from the treasury's holdback policy in force, which `control` stores on the run. The refund window
  and the dispute fee per payment come from the model record, since the treasury policy names no fee. A payment refunded
  in full holds the fee alone for the dispute window from its last refund on, as the treasury's rule says, and the
  model takes a first-month refund at the end of that month, the latest it can fall. Each holdback rounds up to the
  cent, as the treasury's does. The expected loss is measured on this cash path, so the Simulate rule
  sees the cash the test really ties up. With no holdbacks the code returns exactly what the reference returns, which
  `simulation.unit.test.ts` checks to the bit over 25 input sets, and it passes the reference's `--check` cases.
- **Code version.** The SHA-256 of `child.ts` and `subscription.ts`, the files the sandboxed process loads, and the
  Node version that runs them, the runner's own. A rerun reproduces its run only under the same code version.
- **The record.** One update from `submitted` to `succeeded`, with the code version, the inputs as run, the CPU time
  and the result, or to `failed`, with the failure. A trigger refuses any later change, so a second runner that reaches
  the same run records nothing. The run's `simulation.finished` event names the submitter's role as its actor, so the
  event reads `<submitter role>@office_runner`.

A run fails with one of these:

| Failure | When |
|---|---|
| `sandbox_unavailable` | the host could not build the sandbox, checked before each run with the run's own setup. The run never starts unsandboxed. |
| `cpu_cap` | the process reached the run's CPU cap, and the kernel stopped it: the shell exits 128 plus SIGXCPU, or 128 plus SIGKILL after the process used at least the cap in CPU time, as the shell's `times` reads it |
| `wall_cap` | the process ran past twice its CPU cap plus 10 seconds of wall time |
| `crashed` | the process exited with an error, killed itself, or ran out of its 256 MiB heap or 512 MiB data limit |
| `bad_output` | the output is over 1 MiB, or is not JSON holding a result, with every field a finite number, and its CPU time |

## The sandbox

Each run is a separate process:

- `prlimit --cpu=N:N+1` sets the CPU limit, `research_team.simulation.cpu_seconds_max`. At N CPU seconds the kernel
  sends SIGXCPU, and at N+1 SIGKILL. The limit counts CPU time, not wall time, so a busy machine does not fail a run that
  is within its cap. `--data` limits the process's memory to 512 MiB, buffers included, and Node's heap is limited to
  256 MiB. 20,000 runs use about 64 MiB.
- `unshare --user --map-root-user --net --mount --pid --fork --kill-child` runs the process as the runner's own uid,
  mapped to root inside its own user namespace, in new network, mount and process-id namespaces. The network namespace
  has no interface but a loopback that is down. No process outside the process-id namespace is visible or can be
  signalled from inside, and when the runner stops a run, the kernel kills every process inside.
- In the mount namespace a shell builds a new root on an empty file system: read-only binds of `/usr`, Node's folder
  and this folder at `/run/sim`, with `/bin`, `/lib`, `/lib64` and `/sbin` as the host has them. It moves into that root
  with `pivot_root`, detaches the old root and makes the new one read-only. Node 22's permission model does not cover
  Unix sockets, so this is what closes them: no socket outside those folders can be reached, under `/tmp`, `/var/tmp`,
  `/dev/shm`, a home folder or anywhere else, and with nothing writable no socket file can be made. The shell stays the
  namespace's first process and runs Node as its child, since the first process of a process-id namespace ignores
  SIGXCPU.
- `node --permission --allow-fs-read=/run/sim --no-experimental-sqlite`: Node's permission model refuses every file
  write, every read by a path outside this folder, child processes and workers. It does not cover `node:sqlite`, so
  that module is not loaded. It checks the path only, and Node follows a symlink inside this folder. In the new root
  such a link can reach only `/usr` and Node's folder, and placing one takes write access to the checkout.
- The environment holds only `PATH`, and the process starts in `/run/sim`.

Before each run, `sandbox.ts` starts the same wrapper around `node --version`, which builds the same root, Node's folder
included. If that fails, the run is recorded failed as `sandbox_unavailable`. Each setup step, each pass of the loop over
`/bin`, `/lib`, `/lib64` and `/sbin` included, must succeed, or the shell exits before Node starts. The old root can
hold mounts stacked on one another, so the shell unmounts `/old` until nothing is mounted there. A unit test stacks a
mount on it inside the sandbox's own namespace and checks that the run still starts. A kernel setting or an AppArmor rule can turn unprivileged user namespaces off at any time, so
the runner checks every run rather than once. `sandboxed` is the one path that starts a sandboxed process: a run's
`child.ts` and the sandbox test's `probe.ts` both take it.

### What the host needs (an operator step for production)

The runner's production host must provide all of these, or every simulation fails `sandbox_unavailable`:

- Linux with util-linux's `prlimit`, `unshare`, `mount`, `umount` and `pivot_root` in `/usr/bin`, `/bin`, `/usr/sbin`
  or `/sbin`, and Node in its own folder or under `/usr`.
- Unprivileged user namespaces, with network, mount and process-id namespaces inside one, and tmpfs, proc and bind
  mounts and `pivot_root` in its mount namespace. Some distributions restrict them. Ubuntu 24.04,
  for example, does so through AppArmor unless a profile or the `kernel.apparmor_restrict_unprivileged_userns` setting
  allows them. A container host may also refuse them through its seccomp profile.
- Node.js 22.18 or later, whose permission model the sandbox uses.

Before the first live research cycle, the operator runs `simulation.unit.test.ts` on the runner's host. Its sandbox,
CPU cap and Perf tests pass only where the host makes the sandbox.

CI's Workspace tests and Database schema jobs run on ubuntu-24.04, so each sets
`kernel.apparmor_restrict_unprivileged_userns=0` before its tests, where the setting exists. The owner approved that
step on 12 December 2026.

The host is a risk. Spec 02 places processes on Azure Container Apps, and Microsoft Learn, read on 11 December 2026,
says two things against it:

- Azure Container Apps does not allow privileged containers
  ([limitations](https://learn.microsoft.com/azure/container-apps/containers#limitations)).
- The containerd default seccomp profile blocks `unshare` of new namespaces except `--user`, and `umount` and
  `umount2` ([seccomp profile options](https://learn.microsoft.com/azure/aks/secure-container-access#seccomp-security-profile-options)).

So on Container Apps the runner may fail every run `sandbox_unavailable`. That is inferred, not tested. Build plan
PR-18 must pick a host where the sandbox test passes.

## Perf

20,000 runs of the digest example finish in the sandbox in under 5 seconds (`simulation.unit.test.ts`, "Perf"). The
test prints the wall time, the CPU time in the sandbox and the load average.

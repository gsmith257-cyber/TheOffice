# Third-party notices

TheOffice is under the [MIT License](LICENSE). These parts are not, or come from somebody else.

| What | Where | License |
|---|---|---|
| A patch to [libfaketime](https://github.com/wolfcw/libfaketime), which the nightly rehearsal applies when it builds its Postgres image | [`rehearsal/postgres/signal-safe.patch`](rehearsal/postgres/signal-safe.patch) | GPL-2.0, as libfaketime is. The library is downloaded at build time and used only in the rehearsal. |
| The lettering in the logo and the README's chart, drawn from the [Inter](https://github.com/rsms/inter) typeface | [`assets/`](assets/) | The font is under the SIL Open Font License 1.1. The font files are not in this repository. |
| pstack, a set of agent skills | pinned in [`roles/third-party.json`](roles/third-party.json), downloaded into the runner's image | MIT |
| impeccable, a design skill | pinned in [`roles/third-party.json`](roles/third-party.json), downloaded into the runner's image | Apache-2.0 |

npm and Python packages are installed from their registries, never copied here. Each keeps its own license.

The names of Stripe, Microsoft, Azure, SendGrid, Mercury, GitLab, Anthropic, Claude, OpenAI and Codex belong to their owners. TheOffice is not affiliated with any of them, or with the television series of a similar name.

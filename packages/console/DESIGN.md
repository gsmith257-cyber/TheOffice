# Design: the owner console

Mode: Operate. The owner comes to finish a task, so the layout, navigation and controls are the standard ones: a side rail, tables, buttons and forms. The world lends four things only.

| Element | Choice | Why |
|---|---|---|
| Type | The platform sans (Segoe UI on Windows), one family, tabular figures everywhere | Operate mode permits the platform face, and money in columns has to line up. Nothing downloads a font. |
| Palette | A pale sage ground tinted from the rail's green, an ink-green rail, ink text. Reserve blue, committed amber, free green. Red only for a stop and a refusal. | A ledger read in daylight at a desk; the ground takes the rail's hue rather than a stock warm off-white. Colour marks money's state and the stop, nothing else. |
| Density | Compact tables, 15 px base, generous space between sections | The inbox holds hundreds of rows. |
| Signature move | The cash strip: cleared cash as one bar split into reserve, committed and free, with the four figures keyed to it below | Free cash is cleared minus reserve minus committed. The strip shows that rule at a glance. |

## Tokens

The tokens are CSS custom properties at the top of `static/console.css`: `--paper`, `--panel`, `--ink`, `--ink-2`, `--line`, `--rail`, `--accent`, `--reserve`, `--committed`, `--free`, `--stop`, `--warn`. Colours are OKLCH.

`--clear` (0.6rem, 9 px) is the gap round a button. Every button, and link drawn as one, keeps at least 8 px from its neighbours and from the card or table edge around it, and no page is wider than the window. `live/pages.live.ts` measures both at 1280 and 390 px.

## States

- A stop in force puts a red banner on every page.
- Control's refusal comes back as a red banner naming the reason. A completed command shows a green one.
- Every list has an empty state that says what lands there.
- Changed figures in the policy preview are bold in the accent colour.
- On the Results page a field of a class the console may not show the owner is named with its class in muted text, never shown. Reject opens a reason box under the result; Accept needs no second step.
- Below 760 px the rail becomes a top bar, and a table that does not fit stacks each row into a card. A cell that loses its column header there names itself.

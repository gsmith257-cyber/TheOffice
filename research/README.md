# Research memos

This folder holds the R-01 research memos, one file per idea. A memo records an idea's screen, its model-stage numbers
and the cheapest test that could disprove it. `control` imports each memo with `importMemo`, build plan PR-15, and files
the idea in Screen or archives it with the memo's forecast. Research is graded on forecast accuracy, including for
ideas it recommended against, so a memo that rejects an idea is as useful as one that backs it. The
[build plan](../docs/spec/13-build-plan.md#r-01-research-track) asks for at least 10 screened ideas and 3 modeled ideas
with registered tests by the time the nightly rehearsal passes.

## Run screening

Screening spends no cash. Until the `runner` exists, the owner runs the research loop in sessions the owner starts and
directs, as the [operating loop](../docs/spec/14-operating-loop.md#research-starts-before-the-platform) says. These are
builder-style sessions on the owner's plan accounts, and [ADR 0004](../docs/spec/adr/0004-runtime-on-plan-usage.md)
covers the terms risk. The owner can run each specialty of the
[research team](../docs/spec/10-research-and-ventures.md#the-research-team) as its own session.

1. Name the file `research/<idea>.md`. The name starts with a letter or a digit and holds only letters, digits, `.`,
   `_` and `-`. The importer refuses any other path.
2. Do the Screen and Model work in the
   [pipeline stages](../docs/spec/10-research-and-ventures.md#pipeline-stages) table, and write the prose for people.
   Keep forecast figures, observed results and claims nobody can verify apart.
3. Copy the [template](#the-template) into the file and fill every field.
4. Compute the test's [error rates](#compute-the-error-rates) and copy them into the memo.
5. Run the [check](#check-the-memos), then commit the memo.

Never edit a memo after `control` has imported it. Its forecast is archived, so the importer refuses a changed file at
an imported path as `memo_changed`. Write a revised idea as a new file.

## A "no" archives the idea

An idea with any "no" on the
[agent-operability test](../docs/spec/10-research-and-ventures.md#the-agent-operability-test) is archived with the
reason. The importer files a memo with a "no" on any operability line, or with `launch_constraints.passes` false, as
archived. The reason is the first "no" line with its evidence, or else the launch-constraint notes. Keep that memo in
this folder. Its archived forecast
is how research is graded on an idea it turned down.

Fill every field of such a memo too. The importer needs every field, and the check holds every memo's test to the
error-rate limits.

Screen also archives an idea that needs more than an hour of owner time a month, unless the CEO argues for it. The
importer files that memo in Screen, and `control` refuses its move out of Screen without the CEO's override.

## The template

Copy the `research-memo` block below into your memo, from its opening fence to its closing fence, at the left margin.
In this README it sits inside a `~~~markdown` fence. The importer reads only a top-level memo block, so it finds no
memo here. The [memo format](../packages/control/research/README.md#the-memo-format) gives that rule and every other
rule the importer applies.

Each `null` is a field to fill. A memo with a field left `null` is refused, and the refusal names the field.

~~~markdown
```research-memo
{
	"memo": 1,
	"buyer": null,
	"substitute": null,
	"purchase_trigger": null,
	"channel": null,
	"delivery": null,
	"launch_constraints": { "passes": null, "notes": null },
	"operability": {
		"recurring_operations": { "answer": null, "evidence": null },
		"no_person": { "answer": null, "evidence": null },
		"partners_api": { "answer": null, "evidence": null },
		"stack_path": { "answer": null, "evidence": null },
		"obligations_priced": { "answer": null, "evidence": null },
		"compliance_path": { "answer": null, "evidence": null }
	},
	"owner_minutes_per_month": null,
	"model": { "good_cac_cents": null, "bad_cac_cents": null },
	"test": {
		"hypothesis": null,
		"metric": "paid_acquisition",
		"spend_ceiling_cents": null,
		"pass_at_least": null,
		"window_days": null,
		"refund_policy": null,
		"false_fail": null,
		"false_pass": null
	}
}
```
~~~

Fill the fields as follows. The memo format's table gives each field's type, and
[`data-digest.md`](../packages/control/research/fixtures/data-digest.md) is a complete memo.

- `buyer`, `substitute`, `purchase_trigger`, `channel` and `delivery` are text, one line each.
- `launch_constraints.passes` is `true` or `false` against the [charter](../docs/spec/01-charter.md)'s launch
  constraints, and `notes` says why.
- Each `operability` line takes `"yes"` or `"no"` as its `answer` and the evidence for it as text.
- `owner_minutes_per_month` is the estimated owner touches a month, in whole minutes.
- `model.good_cac_cents` and `model.bad_cac_cents` are the good and bad acquisition costs from the model stage, in
  cents. Other model numbers, such as `price_cents`, may sit beside them.
- `test` is the cheapest test that could disprove the idea. `paid_acquisition` is the one metric with a power function.
  The hypothesis is one sentence, the spend ceiling is in cents, `pass_at_least` counts paid orders, and the window is
  in days.

## Compute the error rates

`test.false_fail` and `test.false_pass` are the rates that `spec/research/power.ts` prints for the test. The script
takes dollars, so divide the spend ceiling and both acquisition costs by 100:

```sh
node spec/research/power.ts <spend_ceiling_dollars> <pass_at_least> <good_cac_dollars> <bad_cac_dollars>
```

For the data digest's test, `node spec/research/power.ts 280 6 30 90` prints `false fail 9.7%, false pass 9.6%`. Copy
each rate as the script prints it, with its `%`. The importer computes both rates again and refuses a memo whose rates
differ (`rate_mismatch`).

Each rate must be at most 20%, the launch limits `experiments.max_false_fail_bps` and `experiments.max_false_pass_bps`
in [`spec/policy/operating.launch.json`](../spec/policy/operating.launch.json). Registration refuses a test above
either limit. The check compares the exact rate, so a rate printed as `20.0%` can still be above the limit. A test
that cannot tell a good offer from a bad one at its spend ceiling is not worth its spend. Change the ceiling, the pass
rule, the channel or the offer first.

## Check the memos

Run this from the repository root:

```sh
node --test packages/control/research/memos.unit.test.ts
```

It reads every `research/*.md` file except this README with the importer's parser. It fails on any file the importer
would refuse and on any test with a rate above either limit. `pnpm test` runs it too, so CI checks every memo on each
pull request. The check skips this README by name, and it also checks that the importer finds no memo block here.

# Playbook: report a simulation

Task type `research.simulation_report`, run by a simulation analyst for an idea in Simulate ([the research team](../../docs/spec/10-research-and-ventures.md#the-research-team)).

1. Call `query` with the `idea` view and read the model record the task names. Never copy its values anywhere.
2. Submit the base run with `submit`, naming the model record. A record has one base run: `control` refuses another unless the runner recorded the first one failed. The simulation runner reads the record by id, records the seed and the code version, adds holdbacks and stops a run at `research_team.simulation.cpu_seconds_max`.
3. Submit a rerun of the base run. `control` gives it the base run's seed, and the report is refused unless the rerun reproduces the base run exactly.
4. Submit each sensitivity run, an assumption at its low or its high, on the base run's seed. The `idea` view's `simulation_runs` show each run as it finishes: read it again until every run has.
5. Call `report` once, with kind `research.simulation_report`: the idea and model from your task, the base run, the rerun, the sensitivity runs, the most sensitive assumption and your notes. Its schema is under "Your report".

`control` computes the Simulate rule from the base run: the expected loss against the test's loss cap, its spend ceiling, and the chance of reaching its pass rule against `research_team.simulation.min_signal_chance_bps`. It also computes the test's false-fail and false-pass rates. You never write the numbers.

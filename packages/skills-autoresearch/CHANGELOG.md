# Changelog

All notable changes to `@schalkneethling/skills-autoresearch` will be documented in this file.

## Unreleased

- Add the `baseline` command, which generates `workspace/baseline/` with model calls and stops before research.
- Add the `evaluate` command, which scores one skill unchanged into `workspace/evaluations/<label>/` without running the researcher.
- Add the `runs_per_eval` and `noise_margin` config fields, which repeat every eval and compare mean scores so that scoring noise does not decide a result.
- Check every score of an imported baseline the way generated scores are checked: its numbers must agree, it must be for a configured eval, and it must carry the verifier's verdict when a verifier is configured. `smoke` and `research` now stop on a baseline score that fails.
- Reject eval ids that are absolute or contain a `.` or `..` path segment, because they place eval output outside the run's own directory.
- Add the `calibrate` command, which measures scoring noise into `workspace/calibration/` without touching the baseline, judges run 1 a second time to measure the judge alone, and suggests a `noise_margin`.
- Report the scoring noise that a repeated baseline measures (lowest, highest, gap) with a suggested `noise_margin`, and warn before research when noise is unmeasured or wider than the room left to `target_score`.
- Add the optional `split` eval field. An eval marked `"split": "test"` is held out of research: the researcher never sees it or its scores, an iteration is accepted only when the train score and the test score both rise, and the test score picks the best iteration and is checked against `target_score`.
- Add the `split` command, which chooses the test evals at random, keeps one train eval in every track, and marks them in `evals/eval-cases.json` without changing the file's layout.
- Reject a project in which two evals share an id.
- Fix two acceptance comparisons that depended on floating-point error when a gain equals `noise_margin` exactly.
- Stop `determinize report` sending verifier output to the determinizer model when `verifier.show_output_to_researcher` is off: the verdict files, the files in each verifier workspace, and scores written while the setting was on. A report written by an earlier version keeps that output in `workspace/determinization/transcript.json`, so remove that directory before you write a new report.
- Add the optional `verifier` config field, a deterministic check that can cap an eval's score.
- Add the optional `input_files` eval field, which limits the input files a producer and judge see.
- Record a run manifest of input fingerprints, which `--resume` checks before continuing a run.
- Require a role file in `roles/` or `.flue/roles/` for every role label in `config.json`, and add its text to that role's prompt.
- Keep `expectations` and `scoring_dimensions` out of the producer prompt, so a producer is not graded on reading the judge's criteria.
- Check the seed skill and guidance skill before the baseline, so a wrong path stops a `research` run before any model call.
- Reject symbolic links in skill directories and in directories mounted into prompts.
- Show the judge the input files its eval's producer received, from the copy made for the producer, and not the project's `input/` files as they are when the judge starts.
- Refuse a producer output file at a path the harness keeps for itself in an eval's output directory: `.phase-workspaces/`, the producer and judge transcripts, and `verifier-result.json`.
- Remove the conversion of score files in the format the first harness versions wrote (`scores` and `composite_score`). A baseline that still uses it is refused with a message that names the file; rewrite it in the current format or generate a new baseline.

## 0.1.0

- Establish the installable Skills Autoresearch CLI package.
- Provide the `skills-autoresearch` and `skills-autoresearch-flue` commands.
- Bundle the deterministic-asset catalog used by determinization workflows.

# Regression Test An Existing Skill

Use this workflow when you want repeatable evidence that a known skill still behaves as expected.

This is useful after editing a skill, changing roles, upgrading models, or changing harness behavior.

## When To Use This

Use regression testing when:

- You have a skill that already passes its evals.
- You want to verify that a change did not reduce score.
- You want a small deterministic fixture for review.
- You want to compare candidate output against a committed baseline.

## Step 1: Keep A Baseline

Commit only intentional baseline fixtures. A baseline should include:

```text
workspace/baseline/
  scores-0.json
  summary.json
  <eval-id>/
    task.md
    input/
    output/
```

The baseline can be imported without model calls:

```bash
pnpm run autoresearch -- smoke --project path/to/my-autoresearch-project
```

This validates the project and imported score artifacts.

## Step 2: Score The Skill Unchanged

To check that a known skill still scores as expected, score it as it is:

```bash
varlock run -- pnpm run autoresearch -- evaluate --project path/to/my-autoresearch-project
```

No researcher runs, so the skill is not modified. Results land in `workspace/evaluations/<label>/`. Pass `--skill <dir>` to score a skill other than `origin_skill`, and `--label <name>` to keep several results side by side.

## Step 3: Run A Candidate Pass

Run this step only when you want the researcher to change the skill. To send an updated seed skill through the normal research loop:

```bash
varlock run -- pnpm run autoresearch -- research --project path/to/my-autoresearch-project
```

If the imported baseline already reaches `target_score`, the harness stops before research unless you pass `--force-research`.

Use `--force-research` only when you intentionally want a fresh candidate despite a passing baseline.

## Step 4: Review The Difference

Compare:

- evaluation `summary.json` under `workspace/evaluations/<label>/`,

- imported baseline `summary.json`,
- latest iteration `summary.json`,
- per-eval `scores-*.json`,
- producer outputs under `workspace/iterations/<n>/outputs/`,
- candidate skill changes under `workspace/iterations/<n>/skill/`.

## Cleanup

Generated iteration artifacts are written with exclusive file creation. Use cleanup mode to rerun the same project from a clean research slate:

```bash
varlock run -- pnpm run autoresearch -- research --project path/to/my-autoresearch-project --with-cleanup
```

Cleanup preserves the baseline and removes generated iterations, resume backups, and the guidance ledger. Only commit generated iterations when the fixture or documentation intentionally needs a recorded run.

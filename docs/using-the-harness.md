# Using the Harness

This guide is for someone who has an agent skill and wants to use this repository to improve it through autoresearch.

For goal-oriented examples, see [Harness Use Cases](use-cases/README.md).

The current alpha flow is:

1. Define a small autoresearch project for your skill.
2. Provide eval inputs, expectations, and a scoring rubric.
3. Establish or import a baseline.
4. Run the Flue autoresearch agent.
5. Inspect the candidate skill and eval artifacts.

You can then run a separate, read-only determinization report to identify where deterministic assets could reduce human judgment without claiming that those assets have been verified or adopted.

## What the Harness Does

For each research iteration, the harness runs three Flue-backed phases:

1. **Researcher**: reads baseline/previous scores and proposes a patched skill.
2. **Producer**: runs the candidate skill against eval input and writes output files.
3. **Judge**: scores only the producer output against the eval case and rubric.

The default alpha fixture uses:

- Researcher: `anthropic/claude-sonnet-4-6`
- Producer: `anthropic/claude-haiku-4-5`
- Judge: `anthropic/claude-sonnet-4-6`

## Project Root

When this guide says "project layout", it means an autoresearch project root: a repository or directory that contains the config, evals, reference material, candidate skill files, and workspace artifacts for one bounded improvement effort.

For example, a dedicated repository such as [`skills-autoresearch-security/`](https://github.com/schalkneethling/skills-autoresearch-security/tree/main) is a project root. The harness does not require the project root to live inside this repository; pass its path with `--project`, or run from that directory and omit the flag.

## Terminology

- **Project root**: the repository or directory that contains the autoresearch project files for one improvement effort.
- **Seed skill**: the starting skill that the researcher reads and improves. It is usually a directory that contains a `SKILL.md` file plus any supporting files the skill needs. The harness copies or patches from this starting point to produce candidate skill versions during a run.
- **Candidate skill**: an improved version of the seed skill produced by a research iteration. Producer evals run against this candidate, and judge evals score the producer output.
- **Track**: a configured eval path for one skill responsibility, such as release summarization or security auditing. A track ties an `eval_type` to a producer role. A project can define multiple tracks, but every track is evaluated against the same candidate skill, because a run improves one skill.
- **Baseline**: previously generated or imported eval output and scores used as the comparison point before researching improvements.

## Project Layout

Create a project directory with this shape:

```text
my-autoresearch-project/
  config.json
  evals/
    eval-cases.json
    rubric.md
  input/
    ...
  reference/
    ...
  roles/
    eval-judge.md
    skill-builder.md
    task-producer.md
  seed-skill/
    SKILL.md
  workspace/
    baseline/
      ...
```

Use `fixtures/projects/release-notes-alpha/` as the working example.

`roles/` holds one Markdown file per role label that `config.json` names in `roles.judge`, `roles.skill_builder`, and each `tracks[].role`. The harness refuses to run when a label has no matching file, and adds each file's text to that role's prompt. See [Config](#config) for the details.

`workspace/baseline/` does not need to exist before the first run. The [`baseline` command](#generate-an-initial-baseline) creates it.

This single-skill layout uses `seed-skill/` because the alpha fixture improves one skill.

For a multi-skill project, keep the same root concepts but colocate the candidate skills under `skills/`:

```text
skills-autoresearch-security/
  config.json
  evals/
    eval-cases.json
    rubric.md
  roles/
    ...
  reference/
    ...
  skills/
    security-audit/
      SKILL.md
    secure-authoring/
      SKILL.md
  workspace/
    baseline/
      ...
```

The important parts are not the exact directory names for every project, but that `config.json` and the run command point at the correct project root. `origin_skill` selects the default seed skill.

## Config

`config.json` tells the harness what skill is being improved, how many iterations to run, and which models to use.

```json
{
  "skill_name": "release-notes",
  "topic_group": "developer-communications",
  "origin_skill": "seed-skill",
  "target_score": 0.8,
  "max_iterations": 1,
  "max_concurrency": 1,
  "budget_usd": 0.5,
  "model": {
    "provider": "anthropic",
    "name": "claude-sonnet-4-6"
  },
  "models": {
    "producer": {
      "provider": "anthropic",
      "name": "claude-haiku-4-5"
    },
    "judge": {
      "provider": "anthropic",
      "name": "claude-sonnet-4-6"
    },
    "researcher": {
      "provider": "anthropic",
      "name": "claude-sonnet-4-6"
    }
  },
  "roles": {
    "judge": "eval-judge",
    "skill_builder": "skill-builder"
  },
  "tracks": [
    {
      "id": "summarise",
      "eval_type": "summarise-changelog",
      "role": "task-producer",
      "target_skill": "release-summary"
    }
  ]
}
```

Important fields. `skill_name`, `topic_group`, `target_score`, `max_iterations`, `max_concurrency`, `roles`, and at least one `tracks[]` entry are required; everything else is optional. The only supported model `provider` is `anthropic`.

- `origin_skill`: default path to the seed skill directory, relative to the project root unless absolute.
- `research_start`: optional. Use `"seed"` or omit it for the standard workflow; use `"empty"` when the first research iteration should start from an empty candidate skill.
- `guidance_skill`: optional path to a skill used only as seed/reference guidance, relative to the project root unless absolute. Use this when the candidate should start from `origin_skill`, but the researcher should consult a different reference skill; or when `research_start` is `"empty"` and the guidance source should be different from `origin_skill`. When `research_start` is `"empty"` and `guidance_skill` is omitted, the harness uses `origin_skill` as the guidance skill.
- `target_score`: normalized score required to stop early, a number from 0 to 1.
- `max_iterations`: maximum candidate-improvement attempts, an integer of at least 1.
- `max_concurrency`: maximum eval cases to run at the same time, an integer of at least 1. This changes parallelism, not the total number of planned calls.
- `runs_per_eval`: optional, an integer from 1 to 20, default 1. How many times the baseline, each research iteration and each `evaluate` run produce and judge every eval. Scores are then compared by their mean. See [Scoring Noise](#scoring-noise).
- `noise_margin`: optional, a number from 0 to 1, default 0. How far apart two scores must be before the harness treats the difference as real. See [Scoring Noise](#scoring-noise).
- `budget_usd`: optional observed-cost cap, a number of at least 0. The harness stops before starting more model calls once observed cost reaches this amount. A run refuses to start when it cannot price a model it would call; see [Cost Preview And Budget](#cost-preview-and-budget).
- `model_limits`: optional limits for the direct Anthropic client (`--model-client anthropic`). `max_output_tokens` (default 4096) is the most output tokens one response may use; `request_timeout_seconds` (default 60, at most 2147483) is how long one request may take. Raise both when a producer writes large files: a response that hits the token limit stops the run with an error that names this field. Flue runs ignore `model_limits`, because Flue takes each model's output limit from its own model registry.
- `verifier`: optional deterministic check that runs on every eval's producer output and can cap its score. See [Verifier](#verifier).
- `models.producer`: model that produces eval outputs. The default config uses a cheaper/smaller model here.
- `models.judge`: model that scores producer outputs. The default config uses a stronger model here.
- `models.researcher`: model that patches the skill.
- `roles.judge`: judge role label. The label and the text of its role file are included in judge prompts.
- `roles.skill_builder`: researcher role label. The text of its role file is included in research prompts.
- `tracks[].role`: producer role label. The label and the text of its role file are included in producer prompts.

These role/model choices are starting suggestions, not requirements. Try different producer, judge, and researcher models for your project, then compare cost, speed, score stability, and the usefulness of the resulting candidate skill.

Every configured role label needs a Markdown file with the same name in `roles/` or `.flue/roles/` under the project root, for example `roles/eval-judge.md` for the label `eval-judge`. A missing file stops the run before any model call. The file's Markdown body is added to the matching role's prompt: `tracks[].role` text goes to the producer, `roles.judge` text to the judge, and `roles.skill_builder` text to the researcher, each under a heading that says it comes from the project's role file. YAML front matter (the block between `---` lines at the top) is not sent, and a file with no body adds nothing. A role file may be at most 64 KiB, and when both `roles/` and `.flue/roles/` hold a file for one label, `roles/` wins. Copy the three files from `fixtures/projects/release-notes-alpha/roles/` as a starting point. Role files in the harness checkout are not used for your project.

The role files are application-level prompt context; they do not register Flue agents and cannot replace an agent's base instructions. Runtime behavior comes from the addressable producer, judge, researcher, and determinizer functions in `packages/skills-autoresearch/src/flue-agents.ts`.

Use one track per responsibility of the skill under research. For example, a security skill might have an `audit` track and an `authoring` track, each with its own evals and producer role.

A track's `target_skill` is only a label. The harness prints it in the producer prompt (`Target skill: <label>`) and in score reports; it never reads it as a path and it does not choose which skill is mounted. Every track in a run gets the same candidate skill, which starts from `origin_skill` or `--seed-skill`. To improve several skill directories, create one autoresearch project, or one run with its own `--seed-skill`, per directory.

The optional `models.determinizer` entry selects the model used by `determinize report`. When it is absent, the command falls back to `models.researcher`, then the top-level `model`, and finally `anthropic/claude-sonnet-4-6`.

## Read-Only Determinization Report

Build the CLI, then analyze the project with either a recorded structured response or a direct Anthropic call:

```bash
pnpm run build
node packages/skills-autoresearch/dist/bin/skills-autoresearch.js determinize report \
  --project path/to/my-autoresearch-project \
  --response-file path/to/analysis-response.json

varlock run -- node packages/skills-autoresearch/dist/bin/skills-autoresearch.js determinize report \
  --project path/to/my-autoresearch-project \
  --model-client anthropic
```

Without `--skill`, the command selects the same iteration the research run reports as its best skill, among iterations with a valid `skill/SKILL.md`. With the default settings that is the highest-scoring iteration in which no eval scored below its baseline `total_score`, with equal scores going to the lower iteration number. With `noise_margin` above 0 or `runs_per_eval` above 1, the [Scoring Noise](#scoring-noise) rules apply instead, so a later iteration replaces an earlier one only when it is ahead by more than the margin or it reaches `target_score`, and an iteration that is missing one of its repeat runs is skipped. If no iteration qualifies, it uses the configured `origin_skill`, or `seed-skill` when `origin_skill` is not set. Pass `--skill <dir>` to select a skill explicitly.

The source manifest fingerprints the selected skill, eval definitions, project `input/`, reference context, and the applicable baseline or iteration task, input, output, scores, and summary. These inputs are included in the analyzer context so a changed task fixture makes an existing report stale.

`--context-root <dir>` may add external repository context, but only the allowlisted `AGENTS.md`, `README.md`, and `package.json` files are read. The context root must not contain the project's determinization output directory; this strict separation keeps generated artifacts outside the read-only context. The selected skill, project evidence, optional context, and repository-owned catalog are input-only. The command rejects symbolic links and does not write beneath those roots.

The default output is:

```text
workspace/determinization/
  source.json
  opportunities.json
  report.md
  research-request.json
  prompts/research.md
  transcript.json
```

`opportunities.json` is the immutable canonical analysis. Each derivative records its SHA-256 hash and ordered opportunity IDs so stale or mismatched artifacts can be rejected. `--resume` validates the current source and catalog fingerprints, then re-renders derivatives from that canonical file without calling a model. It cannot be combined with a response file or model client.

On success, normal CLI output prints the absolute report path and useful opportunity, deterministic-asset, and model-call counts. Use `--json` when a caller needs the structured result.

Every Phase 1 asset is `suggested` and unverified. LanguageTool entries describe possible capability families, configuration, or extension points; they do not establish that a relevant rule exists, is configured, or fully solves the requirement. For example, “Keep the output concise” remains partially deterministic: metrics and LanguageTool may contribute, while editorial judgment is still necessary.

This stage produces no evidence findings, asset proposal, verification result, application plan, catalog change, or skill edit. Proposal, verification, apply, and adoption behavior are explicitly out of scope.

The application CLI provides the same read-only analysis through the Flue 2 determinizer agent:

```bash
pnpm run build
node packages/skills-autoresearch/dist/bin/skills-autoresearch-flue.js determinize --project path/to/my-autoresearch-project
```

The Flue path is model-backed and requires the configured Anthropic credentials. The direct CLI's `--response-file` mode is the repeatable credential-free inspection path.

## Cost Preview And Budget

Before model-backed work starts, the harness emits a cost preview with the maximum planned model-call count by role:

```text
baseline producer calls = eval count * runs_per_eval when generating a fresh baseline
baseline judge calls = eval count * runs_per_eval when generating a fresh baseline
researcher calls = max_iterations when runResearch is true
iteration producer calls = eval count * runs_per_eval * max_iterations when runResearch is true
iteration judge calls = eval count * runs_per_eval * max_iterations when runResearch is true
```

`runs_per_eval` defaults to 1. Raising it multiplies producer and judge calls, and so their cost, but not researcher calls.

Imported baseline smoke runs with `withBaseline:true` plan no baseline producer or judge calls. `max_concurrency` controls how many evals can run at once; it does not reduce the number of producer or judge calls.

Set `budget_usd` in `config.json` to cap observed spend for repeated runs, or pass `--budget-usd <amount>` for a one-off override:

```bash
varlock run -- pnpm run autoresearch -- research --project path/to/my-autoresearch-project --budget-usd 0.5
```

The cap is based on observed provider usage. Flue 2 agents attach final usage and model-registry-derived cost through response-finish metadata, which feeds the current autoresearch and determinization accounting. Direct Anthropic runs can also include token usage and a narrow known-price estimate for the models in the harness pricing table: `claude-haiku-4-5` and the Claude Sonnet 4 family (`claude-sonnet-4`, `claude-sonnet-4-5`, `claude-sonnet-4-6`). A cap only works when every call records a cost, so the harness refuses a capped run that could not. With the direct Anthropic client, a run with a budget fails before its first model call when the producer, judge, or researcher model has no entry in the harness pricing table (`packages/skills-autoresearch/src/pricing.ts`); the error names the role and model. With Flue, the harness cannot know in advance whether Flue's registry prices a model, so the run stops after the first call for which Flue reports token usage but no cost. In both cases, remove the budget to run uncapped. Treat any dollar value as a guardrail, not an invoice: provider pricing, long-context pricing, regional routing, caching, batch discounts, and account-specific terms can change the actual bill.

Each successful `baseline`, `smoke`, or `research` run writes:

```text
workspace/cost-summary.json
```

`evaluate` writes `workspace/evaluations/<label>/cost-summary.json` instead, and `determinize` writes no cost summary.

A budget reached between phases ends the run normally with a `budget-reached` event. A budget reached while evals are still being produced or judged ends the run with the error `Model budget reached: ...`.

That file includes planned calls, observed calls by role, token usage when available, and observed estimated cost when known.

## Seed Skill Selection

`origin_skill` is the `config.json` field for the default seed skill. Normal runs use it automatically.

Use `--seed-skill <dir>` to override `origin_skill` for one invocation, and `--guidance-skill <dir>` to override `guidance_skill`. `--session <name>` replaces the session name the command derives, which appears in the run-log file name. Overrides resolve relative to the shell working directory unless absolute.

For example, this config default improves the audit skill:

```json
{
  "origin_skill": "skills/security-audit"
}
```

To improve the authoring skill without editing `config.json`, keep the config default as-is and pass a concise override:

```bash
varlock run -- pnpm run autoresearch -- research \
  --project path/to/skills-autoresearch-security \
  --seed-skill path/to/skills-autoresearch-security/skills/secure-authoring
```

Current alpha behavior improves one seed skill per run. For multi-skill projects, run the harness once per target skill.

### Skill directories and symbolic links

A skill that the harness snapshots must not contain symbolic links. `evaluate` and `research` stop with `Skill directory must not contain a symlink: <path>` when the skill they copy contains one. Both stop before any model call.

The harness refuses a link instead of copying it because a snapshot is the record of what was scored. A copied link still points at its target, so editing the target later would change that record. Copying the target's contents instead could pull files from outside the skill directory into the producer prompt.

The skill directory itself may be a symbolic link. The harness resolves it and snapshots the real files. To fix a rejected skill, replace each link inside it with a copy of the file or directory it points to.

The same rule covers every directory the harness reads into a prompt: an eval's input files, `reference/`, `evals/`, the guidance skill, and the producer's output. A link in one of them stops the run with `Mounted directory must not contain a symlink: <path>`. The path is relative to the prompt workspace, so `reference/guide.md` is a link in the project's `reference/` directory and `seed-reference/...` is a link in the guidance skill. The harness stops instead of skipping the link, because a skipped file would be missing from the prompt with nothing to say so.

## Seed-As-Reference Research

Use this workflow when you want to test whether the producer needs any skill guidance at all, then let the researcher selectively pull from an existing seed skill only if the baseline falls short.

Configure the project like this:

```json
{
  "origin_skill": "seed-skill",
  "research_start": "empty"
}
```

With this shape:

- Baseline generation still runs with no mounted skill.
- If the baseline reaches `target_score`, research stops before creating an iteration.
- If research runs, iteration 1 starts from `workspace/empty-skill`.
- The researcher sees only an index of the seed skill: each file's path followed by up to eight of its Markdown headings. It does not see a file's contents until it asks for them: when the researcher returns a guidance entry with action `requested` and source `seed-reference/<path>`, the next iteration's prompt includes that file, cut off after 80,000 characters. Until then it writes the candidate skill itself and uses the index as an outline of what the seed covers. The harness never changes the seed skill.
- Later iterations continue from the previous candidate skill, not from the seed skill.

Model-backed research writes `workspace/guidance-ledger.json` when the researcher reports seed/reference guidance decisions. Research prompts include the guidance ledger, that index of seed paths and headings, and the full contents of every seed file the ledger marks as `requested`. This keeps seed-as-reference runs closer to progressive disclosure instead of encouraging wholesale reconstruction of the reference skill.

Set `guidance_skill` only when the guidance source should differ from the starting skill. For example, `origin_skill` can point at a minimal house-style skill that should be copied into the first candidate, while `guidance_skill` points at a larger reference skill that should be consulted selectively. In the empty-start workflow, `origin_skill` can remain the default seed reference, while `guidance_skill` can point at a distilled or alternate guidance source for that run.

## Eval Cases

`evals/eval-cases.json` contains one or more eval cases:

```json
{
  "evals": [
    {
      "id": "notes-001",
      "eval_type": "summarise-changelog",
      "title": "Summarise a small changelog for users",
      "input": {
        "file": "CHANGELOG.md"
      },
      "expectations": {
        "must_include": ["parser", "migration note", "risk"]
      },
      "scoring_dimensions": [
        {
          "id": "clarity",
          "label": "Clear user-facing summary",
          "max_score": 1
        }
      ]
    }
  ]
}
```

Keep early alpha evals small and concrete. One or two focused evals produce better debugging signal than a broad suite.

### Per-eval input files

By default every eval's producer sees every file under `input/`, and the judge sees none of them. Add `input_files` to an eval case to give that eval its own inputs:

```json
{
  "id": "notes-001",
  "eval_type": "summarise-changelog",
  "title": "Summarise a small changelog for users",
  "input": { "file": "notes-001/CHANGELOG.md" },
  "input_files": ["notes-001/CHANGELOG.md"],
  "scoring_dimensions": [{ "id": "clarity", "label": "Clear user-facing summary", "max_score": 1 }]
}
```

Each entry is a file path relative to `input/`. For an eval that declares `input_files`:

- its producer sees only the listed files, so one eval's inputs cannot leak into another eval's prompt;
- its judge sees the same files, so it can check the output against what the producer was actually given. The judge reads the copy the harness made for the producer, which stays beside the eval's output in `.phase-workspaces/producer/input/`, so a file you edit in `input/` during a run does not change what the judge is shown. A run that has to judge an eval whose copy lacks a declared file stops and asks you to remove that eval's output, so the producer runs again.

The harness keeps its own files in each eval's output directory: the `.phase-workspaces/` folder, the producer and judge transcripts, and `verifier-result.json`. A producer response that names one of those paths as an output file stops the run, because the file would replace a record the harness or the judge relies on.

An empty list gives the producer no input files. An eval without `input_files` keeps the default behavior, so existing projects are unaffected, and one project can mix both kinds. The harness checks the list when it loads the project and stops before any model call when an entry is missing, is not a regular file, leaves `input/`, passes through a symbolic link, or is listed twice.

`expectations` and `scoring_dimensions` are grading criteria for the judge. The producer never sees them, because a producer that reads the checklist is graded on following the checklist rather than on what the skill taught it. Put everything the producer needs to do the task in `title`, `input`, and the files under `input/`.

### Train and test evals

By default the researcher reads every eval the run is scored on. A change that only helps those exact evals, such as an example answer copied into the skill, then raises the score, and nothing in the run shows that it fails on new inputs. This is overfitting.

To detect it, hold some evals out. Mark them with `"split": "test"`:

```json
{
  "id": "notes-007",
  "split": "test",
  "eval_type": "summarise-changelog",
  "title": "Summarise a changelog with a breaking change",
  "scoring_dimensions": [{ "id": "clarity", "label": "Clear user-facing summary", "max_score": 1 }]
}
```

An eval with `"split": "train"`, or with no `split` field, is a train eval. A project with no test eval has no split and behaves as before.

| Role               | Train evals                                                           | Test evals            |
| ------------------ | --------------------------------------------------------------------- | --------------------- |
| Producer and judge | Run in the baseline and in every iteration.                           | The same.             |
| Researcher         | Sees the eval case, its scores, judge rationales and verifier result. | Sees nothing of them. |

The researcher is told one thing about the test evals: that they exist, and that a change counts only when they improve too. It never learns their ids, inputs, expectations or scores, and it is not told whether an iteration was accepted.

With a split, these rules replace the ones in [Scoring Noise](#scoring-noise):

| Decision                                     | Rule                                                                                                                                                     |
| -------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| An iteration is accepted                     | No eval regressed, train or test, and the train score and the test score each rose above the baseline's. With a `noise_margin`, each rose by it or more. |
| An accepted iteration becomes the best skill | It is the first accepted iteration, or its test score is ahead of the best so far by more than `noise_margin`, or it reaches `target_score`.             |
| The run stops at the target                  | An accepted iteration's test score is at least `target_score`.                                                                                           |
| The baseline already meets the target        | Unchanged: the baseline's score across all evals is at least `target_score`. Nothing has been tuned on any eval at that point.                           |

The test score decides because the researcher tuned the skill against the train evals, so the train score is no longer independent evidence.

An iteration whose train score rose while its test score did not rise by `noise_margin` is reported as a warning, and the final line of the run names it. The warning appears even when the iteration was already rejected for a regressed eval:

```text
Iteration 1 not accepted: the train score rose (0.400 to 0.800) and the test score did not rise (0.400 to 0.400). The change helps only the evals the researcher saw
Run complete: score 0.700 (train 0.800, test 0.600); iterations 2; train rose without a matching test gain in iteration 1; model calls 20; best skill ...
```

When the test score rose by less than the margin, the warning says so, because a small gain on unseen evals is weak evidence, not no gain.

Every `summary.json` gains a `splits` object with the two scores and the eval ids in each set:

```json
"splits": {
  "train": { "score": 1.6, "maxScore": 2, "normalizedScore": 0.8, "evalCount": 2, "evalIds": ["notes-001", "notes-002"] },
  "test": { "score": 1.2, "maxScore": 2, "normalizedScore": 0.6, "evalCount": 2, "evalIds": ["notes-007", "notes-008"] }
}
```

#### Choose the test evals with `split`

Choose the test evals at random, not by hand. A hand-picked test set tends to be the easy evals or the hard ones, and then the test score no longer says how the skill does on an unseen input in general.

The `split` command chooses them and marks them in `evals/eval-cases.json`. It calls no model:

```bash
pnpm run autoresearch -- split --project path/to/my-autoresearch-project
```

```text
Split complete: 4 train evals, 2 test evals (notes-001, notes-002); seed 42; wrote /path/to/my-autoresearch-project/evals/eval-cases.json
```

| Option                | Effect                                                                                    |
| --------------------- | ----------------------------------------------------------------------------------------- |
| `--test-fraction <n>` | The share of the evals to hold out, above 0 and below 1. The default is one third.        |
| `--seed <integer>`    | Chooses the same split again. The default is a random seed, which the result line prints. |
| `--replace`           | Chooses again when the project already has test evals.                                    |

How it chooses:

- **The fraction is a share of all the evals, spread over the tracks by their size.** It is not a share of each track. Evals are whole, so with small tracks some give up more than the fraction and others give up none: five tracks of two evals at `--test-fraction 0.3` give three test evals, one from each of three tracks.
- **Every track keeps a train eval**, so a track with a single eval never gives up one.
- **The result line names every eval type that got no test eval**, whether the track has a single eval or the fraction did not reach it. The test score says nothing about those tracks. Add evals to the track or raise `--test-fraction`, then split again with `--replace`.
- **The seed, the fraction and the eval ids decide the result.** The same `--seed` and the same `--test-fraction` choose the same evals again, whatever their order in the file. Adding, removing or renaming an eval changes the choice. The run log records the seed, the fraction and the chosen evals.

The command changes only `split` fields. It adds `"split": "test"` after the `id` of each test eval and keeps the layout of the file as you wrote it, so `git diff` shows one added line per test eval.

Split before you research, not after. The command refuses to run when the project already has test evals, and `--replace` overrides that. Once the researcher has read an eval, holding it out measures nothing new. The same holds for a seed skill (`origin_skill`) that came out of an earlier research run on these evals: it was tuned on evals that are now test evals.

Things to know before you split:

- **A small test set is noisy.** One eval that moves by chance moves the test score a long way. Run [`calibrate`](#measure-scoring-noise): it reports the gap of each set, and its suggested `noise_margin` covers the wider one. If that margin is larger than any gain you expect, add test evals or raise `runs_per_eval`.
- **A set at its maximum cannot rise.** When the baseline's train score or test score leaves no room to rise by `noise_margin`, the run warns before the first iteration that no iteration can be accepted.
- **Every eval needs its own id.** The project fails to load when two evals share one, because the id decides which evals the researcher may see.
- **Every track needs a train eval.** The project fails to load when every eval is a test eval, or when every eval of one track is, because the researcher would be asked to improve a task it never sees.
- **`evals/rubric.md` and `reference/` are shared.** The researcher reads both, so do not describe a test eval in them. The researcher's copy of `eval-cases.json` lists the train evals only. Any other file in `evals/` is copied as it is.
- **Changing the split changes a research run's inputs.** `--resume` refuses to continue a research run across the change. An existing baseline stays usable with `--with-baseline`, because an eval's score does not depend on its set.

## Rubric

`evals/rubric.md` should say what a high-quality output must do. The judge sees this context through the project files and eval case, so be direct:

```md
# Rubric

A high-scoring answer:

- Names the user-visible change.
- Mentions migration or compatibility impact.
- Notes meaningful risk or verification guidance.
```

## Input And Reference Files

Put task inputs under `input/` and stable supporting material under `reference/`.

The producer sees:

- the eval task: only the `id`, `eval_type`, `title`, and `input` fields of the eval case
- input files: all of `input/`, or only the eval's own `input_files` when it declares them
- reference files
- candidate skill files, without the harness-generated `RESEARCH.md` and research transcripts in the skill root

The judge sees:

- the full eval case JSON, including `expectations` and `scoring_dimensions`
- rubric files
- the eval's own `input_files`, when it declares them
- reference files
- producer output files

The researcher sees:

- project config
- eval and rubric files
- reference files
- previous aggregate, score, and baseline summaries
- the previous skill files

## Candidate Skill Resources

The researcher does not have to put every improvement in `SKILL.md`. Each changed file is classified and recorded in the candidate's `RESEARCH.md`:

- `SKILL.md` keeps the core workflow and tells the producer when to use bundled resources.
- `references/` holds stable domain facts, schemas, policies, and detailed guidance that should be loaded only when needed.
- `scripts/` holds fragile or repeated deterministic logic that is safer to reuse than regenerate.
- `assets/` holds reusable text output templates and boilerplate that should be copied or adapted rather than treated as instructions. The current researcher response format does not generate binary media.

This placement makes the candidate ready for skill-native progressive disclosure when it is adopted by an agent that can load or execute bundled resources on demand. Avoid duplicating the same material in `SKILL.md` and a bundled resource, and make every resource discoverable from `SKILL.md` with a short instruction explaining when to use it.

The current alpha eval path still serializes the text candidate-skill files into the producer prompt so direct model clients and Flue agents see the same deterministic context. Prompts have size limits: a file over 80,000 characters is cut off with a marker, and once a set of files reaches 240,000 characters the remaining files are left out with a notice. The one exception is what the harness itself writes into the skill root: `RESEARCH.md` and the research transcripts describe score gaps, so they are left out of the producer workspace. A skill that ships its own root-level `RESEARCH.md` should rename it, because the producer will not see it. Resource placement therefore improves candidate organization and portability today, but it does not yet reduce producer prompt size or execute candidate scripts. Script execution and lazy resource loading are separate future runtime capabilities.

Changed JavaScript, TypeScript, shell, and Python files under `scripts/` receive a focused syntax check after the researcher patch is applied. `RESEARCH.md` records the validator and whether validation passed or failed. Validator executables are fixed by the harness, and candidate paths are passed as literal arguments without a shell. For another script type, or when a validator executable is unavailable, it records an explicit skipped result. These checks validate syntax, not full behavior; producer evals remain responsible for demonstrating that the candidate works.

For Flue-backed runs, the application builds a small generated workspace containing only the files for each phase. These workspaces are written under `workspace/.phase-workspaces/` or the eval output directory's `.phase-workspaces/` folder and are also recorded in transcripts as `workspaceDir`. Flue agents deliberately declare no sandbox: bounded selected inputs are serialized into prompts, and application code alone applies schema-validated outputs. The judge context contains the eval case JSON (its `id`, `eval_type`, `title`, `input`, `expectations`, and `scoring_dimensions`, so the judge reads the same task description the producer got), the rubric, reference material, the producer output, and, when the eval declares `input_files`, those input files. It excludes the candidate skill and the full producer prompt.

The judge should not score skill instructions directly.

## Verifier

A judge is a model, so it can be talked into a good score by output that is wrong in a way a program could have caught: a review that cites a file that does not exist, JSON that does not parse, a required section that is missing. A verifier is a command you write that checks the producer's output deterministically. A failed check caps that eval's score, whatever the judge said.

```json
"verifier": {
  "command": ["node", "scripts/verify.mjs"],
  "timeout_seconds": 60,
  "failed_score_cap": 0,
  "show_output_to_researcher": false
}
```

- `command`: the argument list to run. It runs without a shell, with the project root as its working directory, so a relative script path resolves against the project.
- `timeout_seconds`: optional, default 60. When the time is up the harness stops the verifier with `SIGKILL`, which the command cannot catch, and records a failed verdict.
- `failed_score_cap`: optional, default 0. A fraction of the eval's `max_score`. A failed verdict lowers `total_score` to at most this fraction; it never raises a score.
- `show_output_to_researcher`: optional, default `false`. Whether the researcher sees what the command printed when it failed. See [What the researcher sees](#what-the-researcher-sees).

The verifier runs once per eval (once per eval in every run when `runs_per_eval` is above 1), after the judge has scored the output, in `baseline`, `evaluate` and `research` runs. The harness gives it three environment variables:

| Variable                    | Value                                                                                   |
| --------------------------- | --------------------------------------------------------------------------------------- |
| `AUTORESEARCH_OUTPUT_DIR`   | A directory holding a clean copy of this eval's producer output files and nothing else. |
| `AUTORESEARCH_EVAL_ID`      | The eval's `id`, so one script can apply different checks per eval.                     |
| `AUTORESEARCH_PROJECT_ROOT` | The project root, for reading `input/`, `reference/` or `evals/`.                       |

`ANTHROPIC_API_KEY` is removed from the verifier's environment, because its output is persisted and can be shown to the researcher.

Exit code 0 passes. Any other exit code fails, and so does running past the timeout. A command that cannot start, for example a misspelled executable, stops the run with an error; it is treated as a configuration mistake and not as a failed verdict.

The verdict is written beside the eval's output as `verifier-result.json`, with the command, exit code, the last part of stdout and stderr, and a SHA-256 hash of each output file it checked. The score file records the outcome:

```json
{
  "total_score": 0,
  "max_score": 1,
  "dimensions": [{ "id": "clarity", "score": 0.8, "max_score": 1, "rationale": "..." }],
  "verification": {
    "passed": false,
    "judge_total_score": 0.8,
    "failed_score_cap": 0,
    "detail": "Verifier exited with code 1."
  }
}
```

The dimensions and `judge_total_score` keep what the judge decided; `total_score` is what counts toward aggregates, the target score and regression checks. The judge transcript keeps the judge's uncapped score. The judge never sees the verdict.

### What the researcher sees

The researcher is always told which evals failed verification, because the research prompt includes every score. How much more it learns depends on `show_output_to_researcher`:

| Setting           | `verification.detail` in the score, and so in the research prompt                                           |
| ----------------- | ----------------------------------------------------------------------------------------------------------- |
| `false` (default) | Only how the verifier ended: `Verifier exited with code 1.`, `Verifier timed out.`, or that it was stopped. |
| `true`            | That line, followed by the last 2,000 characters of the command's stderr and stdout.                        |

The default hides the output so that a verifier can run hidden checks: tests the skill must pass without the researcher being able to read them and tune the skill to their wording. `verifier-result.json` keeps the output under both settings, so you can still read why a check failed.

Set it to `true` when the verifier checks something the researcher should fix directly, such as JSON that does not parse, and write failure messages to stderr that explain what to fix.

Hiding the output covers the score, which is the only place the harness copies it, and what [`determinize report`](#read-only-determinization-report) reads. Two things remain yours to arrange:

- Keep hidden check files out of `evals/`, `reference/` and the seed skill. The research prompt includes those directories, so a test file stored there is shown to the researcher in full. A directory such as `hidden-checks/` in the project root is not read by any prompt.
- The exit code is shown. A verifier that encodes which check failed in its exit code tells the researcher that much.

`determinize report` follows the same setting. Its model (the determinizer) does not edit the skill, but the report it writes includes `prompts/research.md`, which is meant to be handed to an agent that does. With the default, the command leaves two things out of what the determinizer reads: every `verifier-result.json`, and every file in an eval's verifier workspace (`.phase-workspaces/verifier/`), where your command runs and may leave files of its own, such as a hidden test it copied beside the output. So nothing the verifier printed or wrote reaches the determinizer. It still learns from the score files that an eval failed verification and how the verifier ended.

The command stops before the model call when a score it would send still holds verifier output. That happens when the scores were written while `show_output_to_researcher` was `true` and you have since turned it off. Start a fresh run, or turn the setting back on.

Set `show_output_to_researcher` to `true` when you want the determinizer to see the output, for example to judge whether the check could become tooling. It then reads the output kept in the scores (the last 2,000 characters), the files in the verifier workspaces, and an iteration's `verifier-result.json` files.

Changing this setting changes `config.json`, so a run started under the other setting cannot be resumed; see [Run manifest](#run-manifest).

`--resume` reuses a persisted verdict only when its command and output-file hashes still match; a verdict that does not match stops the run with an `Invalid verifier result` error, it is not run again. Resume also checks every reused score against its judge transcript plus that verdict. An imported baseline (`smoke`, `research`) is checked against its stored verdicts in the same way, and the verifier is not run on it; see [what an imported baseline must pass](#what-an-imported-baseline-must-pass). Generate the baseline with the `baseline` command when a verifier is configured, so baseline and candidates are capped by the same rule.

## Baseline

The safest first run is an imported baseline. It lets you validate project loading and aggregation before spending model calls.

Required baseline shape:

```text
workspace/baseline/
  scores-0.json
  summary.json
  <eval-id>/
    task.md
    input/
    output/
```

That shape describes a baseline you assemble by hand. A baseline generated by the [`baseline` command](#generate-an-initial-baseline) also imports cleanly, and looks different inside each eval directory: it holds the producer and judge transcripts plus the output files at the paths the producer chose. The producer transcript records the task and inputs, so `task.md` and `input/` are not required there. The command writes `summary.json` for you.

Each score file must match the `EvalScore` shape:

```json
{
  "eval_id": "notes-001",
  "eval_type": "summarise-changelog",
  "track_id": "summarise",
  "total_score": 0.6,
  "max_score": 1,
  "dimensions": [
    {
      "id": "clarity",
      "score": 0.6,
      "max_score": 1,
      "rationale": "The baseline omits migration and risk details."
    }
  ],
  "summary": "Baseline is understandable but incomplete."
}
```

### What an imported baseline must pass

The baseline's scores decide which iterations count as regressions, so `smoke` and `research` check every imported score the way the harness checks its own, and stop with the file's path and the reason when one fails:

| Check                                                                                                                                 | Example of a rejected file                                                      |
| ------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------- |
| The score passes the [score checks](#score-checks).                                                                                   | `total_score` is 0.2 and its one dimension scores 0.9.                          |
| The score is for an eval in `evals/eval-cases.json`, and each eval has one score per run.                                             | A score is left over from an eval you removed.                                  |
| With a [verifier](#verifier) configured, the score records the verifier's verdict, and that verdict matches the one stored beside it. | The baseline was generated before you added the verifier, or assembled by hand. |
| Without a verifier configured, the score records no verdict.                                                                          | The baseline was generated with a verifier that `config.json` no longer has.    |

The same checks run on every run of a repeated baseline (`runs_per_eval` above 1).

A baseline you assemble by hand has no producer transcript for the verifier to read, so it cannot be imported into a project that configures a verifier. Generate that baseline with the [`baseline` command](#generate-an-initial-baseline).

Score files in the format the first versions of the harness wrote (`scores` and `composite_score` in place of `dimensions` and `total_score`) are converted and then checked like any other. The conversion gives every dimension a maximum of 3 and uses the eval type as the track id, so such a file passes only when the project is configured that way. Otherwise, rewrite it in the shape above or generate a new baseline.

## Credentials

Model-backed runs use Varlock and 1Password. See [alpha-run.md](alpha-run.md) for the expected `dev/anthropic/api_key` setup.

Validate credentials:

```bash
pnpm run env:check
```

## Run A Baseline Smoke

To run the baseline smoke against the built-in alpha fixture in this repository:

```bash
pnpm run alpha:smoke
```

For your own project, run the following from the root of a local `skills-autoresearch-flue` checkout:

```bash
pnpm run autoresearch -- smoke --project path/to/my-autoresearch-project
```

This command imports and validates `workspace/baseline/`, then stops before research. The model-free smoke path bypasses Flue runtime startup and remains credential-free.

The simple commands derive common payload fields for you:

- `--project` defaults to the current directory.
- `baseline` sets `withBaseline:false` and `runResearch:false`.
- `evaluate` sets neither field. It carries `skillDir` and `label` when you pass `--skill` and `--label`.
- `smoke` sets `withBaseline:true` and `runResearch:false`.
- `research` sets `withBaseline:true` and `runResearch:true`.
- The session name is derived from the project directory and command.
- Research uses `origin_skill`, model assignments, iteration limits, target score, concurrency, and budget from `config.json`.

This should return events ending with `research-loop-ready`.

## Terminal Output And Run Logs

The supported `autoresearch` wrapper keeps terminal output concise by default. It shows run identity, phase and eval progress, scores, stop conditions, errors, and artifact paths, while suppressing streamed reasoning, full prompts, model completions, and generated file contents.

By default, each invocation creates an append-only NDJSON log under:

```text
<projectRoot>/workspace/run-logs/<timestamp>-<sessionId>-<id>.ndjson
```

When run-log writing is enabled, the log path is printed when the run starts and returned as `runLogPath`. The log captures application events, the structured result, and errors through success or failure. It holds application events only; the harness never writes prompts, model completions, or tool calls to it. Phase-specific structured transcripts remain the canonical model audit artifacts.

Print debug application events and the structured result when debugging:

```bash
pnpm run autoresearch -- smoke --project path/to/my-autoresearch-project --verbose
```

Disable the full local log only when you explicitly do not want that audit trail:

```bash
pnpm run autoresearch -- smoke --project path/to/my-autoresearch-project --no-run-log
```

Run logs can contain application inputs, results, errors, and generated artifact paths. Treat them as sensitive audit artifacts and do not commit them. This repository ignores `**/workspace/run-logs/`, but that rule does not protect a separate external `projectRoot` repository. Add the following rule to the external project's `.gitignore`:

```gitignore
workspace/run-logs/
```

## Generate An Initial Baseline

The `smoke` and `research` commands expect an imported baseline. If your project does not have `workspace/baseline/` yet, generate one with the model-backed `baseline` command:

```bash
varlock run -- pnpm run autoresearch -- baseline --project path/to/my-autoresearch-project
```

The baseline runs every eval with no skill mounted, scores each output with the judge, and stops before research. It makes one producer call and one judge call per eval, multiplied by `runs_per_eval`. Add `--budget-usd <amount>` to cap observed spend.

The command refuses to start when `workspace/baseline/` already holds score files or eval output directories, because baseline artifacts are never overwritten. To replace a baseline, move or remove that directory first. To continue a baseline that was interrupted, add `--resume`:

```bash
varlock run -- pnpm run autoresearch -- baseline --project path/to/my-autoresearch-project --resume
```

A fresh run should return events including `baseline-started`, `baseline-generated`, `aggregated`, and `research-loop-ready`. The generated score files and transcripts are written under:

```text
path/to/my-autoresearch-project/workspace/baseline/
```

## Measure Scoring Noise

Use `calibrate` to find out how far the score moves when nothing changes, before you trust any improvement:

```bash
varlock run -- pnpm run autoresearch -- calibrate --project path/to/my-autoresearch-project
```

The command does two things:

1. It produces and judges every eval several times with no skill mounted, exactly as a baseline does. The gap between the lowest and the highest overall score is the noise of the producer and the judge together.
2. It judges the outputs of run 1 a second time. The output is the same both times, so any difference comes from the judge alone.

- `--runs <count>` sets how many times each eval runs, from 2 to 20. It defaults to 3. More runs give a better measurement and cost more.
- `--budget-usd <amount>` caps observed spend.

The command makes one producer call and one judge call per eval for each run, plus one more judge call per eval for the second judgement. Three runs of ten evals make 30 producer calls and 40 judge calls. It ends with one line:

```text
Scoring noise across 3 runs: lowest 0.700, highest 0.900, gap 0.200. Judge alone: 1 of 2 evals scored differently when judged twice (gap 0.100). Suggested noise_margin for runs_per_eval 1: 0.2 (configured: 0)
```

It writes:

```text
workspace/calibration/
  scores-<n>.json                      run 1
  outputs/<eval-id>/
  repeat-runs/2/scores-<n>.json        run 2, and so on
  repeat-runs/2/outputs/<eval-id>/
  rejudge/scores-<n>.json              the second judgement of run 1
  rejudge/outputs/<eval-id>/           a copy of run 1's output, with the second judge transcript
  summary.json
  cost-summary.json
```

`summary.json` holds the overall `lowest`, `highest` and `gap`, each eval's score in every run, the suggested `noise_margin`, and a `judge` block. The `judge` block lists every eval the judge scored differently the second time, with the dimensions that changed.

How to read the result:

| What you see                                                                     | What it means                                                                    | What to do                                                                                                                              |
| -------------------------------------------------------------------------------- | -------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| `judge.disagreements` lists evals, and the judge gap is close to the overall gap | Most of the noise comes from the judge.                                          | Rewrite the rubric dimensions named under `judge.disagreements` as claims that can be checked, or move them to a [verifier](#verifier). |
| `judge.disagreements` is empty and the overall gap is large                      | The judge repeated its scores for run 1, so the producer is the likelier source. | Compare the outputs across runs. If they differ, raise `runs_per_eval` or add evals, so that one unusual output moves the mean less.    |
| One eval has scores far apart in `evals`                                         | That eval's task or rubric leaves too much open.                                 | Read its outputs in each run and tighten the task or the rubric.                                                                        |
| The overall gap is larger than the improvement you would act on                  | The eval set cannot yet show an improvement of that size.                        | Raise `runs_per_eval` or add evals, then calibrate again.                                                                               |

When every run scores the maximum, the command warns instead of reporting a gap. The score cannot move up, so a gap of 0 there says the evals are too easy to tell candidates apart, not that scoring is steady. `summary.json` records this as `atCeiling`. Add harder evals, then calibrate again.

Read `judge.disagreements` before the judge gap. The judge gap compares the two overall scores, so opposite changes cancel: one eval scored a point higher and another a point lower give a judge gap of 0, although the judge changed its mind twice. The disagreement list shows every change.

The second judgement measures the judge on run 1's outputs only, and one repeat per eval, so treat a small judge gap as an indication, not a proof.

When the project has [test evals](#train-and-test-evals), the result line also gives the gap of each set, and `summary.json` records them under `splits`. The suggested `noise_margin` then covers the wider of the two gaps, because the margin is applied to the train score and to the test score separately and the smaller set moves further by chance.

The suggested `noise_margin` is for the `runs_per_eval` in your `config.json`, not for the number of calibration runs. [Measuring the noise](#measuring-the-noise) explains the calculation. The harness never changes `config.json`: set `noise_margin` yourself.

`calibrate` does not read or change `workspace/baseline/` or `workspace/iterations/`, and `--with-cleanup` leaves `workspace/calibration/` in place. The command refuses to start when `workspace/calibration/` already exists, and it does not support `--resume`. To calibrate again, for example after changing the rubric, move or remove that directory first.

## Score A Skill Unchanged

Use `evaluate` to measure one skill exactly as it is. The producer runs every eval with the skill mounted, the judge scores each output, and no researcher runs, so the skill is never changed:

```bash
varlock run -- pnpm run autoresearch -- evaluate --project path/to/my-autoresearch-project
```

Use it to answer questions the research loop cannot: how the seed skill scores before any research, whether a hand-edited skill still holds up, or how a candidate from an earlier run scores again.

- `--skill <dir>` chooses the skill. It defaults to `origin_skill` from `config.json`. The skill must not contain symbolic links, as described under [Skill directories and symbolic links](#skill-directories-and-symbolic-links).
- `--label <name>` names the result directory. It defaults to the skill directory's name. Each label can be used once, so pass a new label to score the same skill again, for example `--label seed-run-2`.
- `--budget-usd <amount>` caps observed spend.

The command makes one producer call and one judge call per eval for each of the `runs_per_eval` runs. It writes:

```text
workspace/evaluations/<label>/
  skill/               snapshot of the skill that was scored
  outputs/<eval-id>/   producer output and transcripts
  scores-<n>.json
  summary.json
  cost-summary.json
```

`evaluate` does not read or change `workspace/baseline/` or `workspace/iterations/`, and `--with-cleanup` leaves `workspace/evaluations/` in place. To compare a skill with the no-skill baseline, compare `workspace/evaluations/<label>/summary.json` with `workspace/baseline/summary.json`. With the default of one run per eval, treat small differences between two results as noise. Set `runs_per_eval` to compare means instead, as described under [Scoring Noise](#scoring-noise).

The command refuses to start when the label already exists. It does not support `--resume`: after an interrupted run, move the partial directory aside and run again.

## Run Autoresearch

To run autoresearch against the built-in alpha fixture in this repository:

```bash
pnpm run alpha:research
```

For your own project, run the following from the root of a local `skills-autoresearch-flue` checkout:

```bash
varlock run -- pnpm run autoresearch -- research --project path/to/my-autoresearch-project
```

`varlock run --` makes model credentials available. The command reads the default seed skill from `origin_skill` and all model assignments and limits from `config.json`.

For a multi-skill project, use the concise seed override:

```bash
varlock run -- pnpm run autoresearch -- research \
  --project path/to/skills-autoresearch-security \
  --seed-skill path/to/skills-autoresearch-security/skills/security-audit
```

The run first checks that the seed skill and the guidance skill exist, so a wrong path stops the run before any model call. It then imports the baseline from `workspace/baseline/` without calling a model. If the baseline aggregate `normalizedScore` is already greater than or equal to `target_score`, the harness emits `baseline-target-score-reached` and stops before creating `workspace/iterations/1` or calling the researcher. To intentionally run improvements anyway, add `--force-research`.

When research proceeds, the run stops when either:

- `target_score` is reached without any eval case regressing below its baseline `total_score`,
- `max_iterations` is exhausted, or
- observed cost reaches the budget.

The run reports the highest-scoring iteration as the best skill, counting only iterations in which no eval scored below its baseline `total_score`. These are the rules for the default settings; `noise_margin` and `runs_per_eval` change them as [Scoring Noise](#scoring-noise) describes. When every iteration regressed at least one eval, the run reports no best skill and its final score is the baseline score. Each iteration's regressions are listed in the run result.

Those rules describe the defaults, where each eval runs once and any difference counts. [Scoring Noise](#scoring-noise) describes how `runs_per_eval` and `noise_margin` change them.

### Scoring Noise

The producer and the judge are models, so the same skill scores differently from one run to the next. With one run per eval, the harness cannot tell a real change from that variation: a good candidate is rejected because one eval happened to score a point lower, or a candidate that changed nothing is accepted because it happened to score higher.

Two settings in `config.json` address this:

```json
{
  "runs_per_eval": 3,
  "noise_margin": 0.03
}
```

`runs_per_eval` repeats every eval that many times in the baseline, in each iteration and in `evaluate`. Every comparison then uses the mean of those runs. `noise_margin` is a fraction of the maximum score: `0.03` means 3% of it.

| Decision                                     | Rule                                                                                                                                                     |
| -------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| An eval regressed                            | Its mean fell below its baseline mean by more than the allowance described below.                                                                        |
| An iteration is accepted                     | No eval regressed, and its mean `normalizedScore` is at least the baseline's plus `noise_margin`.                                                        |
| An accepted iteration becomes the best skill | It is the first accepted iteration, or its mean `normalizedScore` is ahead of the best so far by more than `noise_margin`, or it reaches `target_score`. |
| The run stops at the target                  | An accepted iteration's mean `normalizedScore` is at least `target_score`. That iteration is the best skill.                                             |

When the project has [test evals](#train-and-test-evals), the last three rules use the train score and the test score in place of the overall score.

The allowance for one eval has two parts:

```text
allowance = noise_margin × max_score
          + sqrt(baseline stddev² / runs + candidate stddev² / runs)
```

The second part is the standard error of the difference between the two means: how far apart two means of that many runs are expected to land by chance. It shrinks as `runs_per_eval` grows, and a candidate whose own runs disagree widely gains little from it, so it cannot hide a large drop.

For example, an eval with a `max_score` of 12 scored 8, 9 and 10 in the baseline: a mean of 9 with a standard deviation of 1. The candidate's three runs also have a standard deviation of 1. With `noise_margin` at `0.03`, the allowance is 0.03 × 12 + sqrt(1/3 + 1/3) = 0.36 + 0.82 = 1.18, so the candidate regresses this eval only when its mean falls below 7.82.

The standard deviation is the sample standard deviation of the eval's total score across runs. With one run it is 0, so with the defaults (`runs_per_eval` 1, `noise_margin` 0) the allowance is 0 and the rules are the ones described above: any drop in an eval is a regression, and an iteration with no regression is accepted without comparing its overall score with the baseline's.

When an iteration meets `target_score` without being ahead of the baseline by `noise_margin`, the run reports `target-score-within-noise-of-baseline` and continues. A baseline that scores above `1 - noise_margin` therefore cannot be beaten, so no iteration is accepted; lower the margin for such a project.

Run 1 keeps the layout of a single run. Each later run adds a directory with the same contents:

```text
workspace/baseline/
  scores-<n>.json                      run 1
  <eval-id>/
  summary.json
  repeat-runs/2/scores-<n>.json        run 2
  repeat-runs/2/<eval-id>/

workspace/iterations/1/                and workspace/evaluations/<label>/
  scores-<n>.json                      run 1
  outputs/<eval-id>/
  summary.json
  repeat-runs/2/scores-<n>.json        run 2
  repeat-runs/2/outputs/<eval-id>/
```

With more than one run, every score in `summary.json` is a mean, and a `repeat_runs` block records the detail: each eval's score in every run with its `mean` and `stddev`, and the whole eval set's normalized score in every run with its `mean`, `stddev`, `lowest`, `highest` and `gap` (highest minus lowest). The terminal output shows the mean, its standard deviation, and the eval whose scores were furthest apart. An eval with a wide spread is worth reading: its task or rubric may leave too much to the judge.

Things to know:

- The researcher reads the judge feedback of run 1 only, and its prompt lists every eval whose run 1 score fell below the baseline's run 1 score, even when the means show no regression. The aggregate it is given holds the means and the `repeat_runs` block.
- `--resume` recovers each run separately, so an interrupted run 3 does not repeat runs 1 and 2.
- `--with-baseline` requires the baseline to hold exactly as many runs as `runs_per_eval`. After changing the setting, generate a new baseline.
- File-backed scores (`--score-dir`) are read once per call for each eval, so with repeat runs the number in `<eval-id>-<n>.json` counts the eval's runs across the whole command, starting at 0, not its phases.
- Changing either setting changes `config.json`, so `--resume` refuses to continue a run that started with other values. See [Run manifest](#run-manifest).
- No eval may have the id `repeat-runs`.

#### Measuring the noise

There are two ways to measure it. The [`calibrate` command](#measure-scoring-noise) measures it without touching the baseline or `runs_per_eval`, and also measures the judge on its own. Use it when you run each eval once, or before you settle on `runs_per_eval`.

A baseline with `runs_per_eval` of 2 or more also measures the noise, because every run scores the same unchanged skill. After the baseline, the harness reports the lowest and highest overall score, the gap between them, and a suggested `noise_margin`:

```text
Baseline scoring noise across 3 runs: lowest 0.700, highest 0.900, gap 0.200. Suggested noise_margin: 0.116 (configured: 0.01)
```

The suggestion is the gap divided by the square root of `runs_per_eval`, rounded up to three decimals. The gap says how far one run lands from another. The harness compares means of several runs, and a mean of three runs moves about 1/√3 as far as a single run does, so the margin can be that much smaller than the gap. With `runs_per_eval` at 1 the harness compares single runs, so the suggestion is the gap itself. The harness only reports the suggestion. It never changes `config.json`, so set `noise_margin` yourself and generate the baseline again.

The more runs, the better the measurement: two runs give one difference, which can land small by chance. As a reference point, one project measured with this harness had a gap of about 0.055 between identical runs, and three runs per eval with a `noise_margin` of `0.03` suited it.

Before the first research iteration, the harness warns in two cases:

| Warning                          | When                                                                                                    | What to do                                                             |
| -------------------------------- | ------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------- |
| `scoring-noise-unmeasured`       | `runs_per_eval` is 1 and `noise_margin` is 0, so an iteration that scores higher by chance is accepted. | Run `calibrate`, or set `runs_per_eval` to 2 or more.                  |
| `scoring-noise-exceeds-headroom` | The baseline's gap is larger than the distance from the baseline's mean to `target_score`.              | Raise `runs_per_eval` or add evals, so the noise is smaller than that. |

Both are warnings. The run continues.

### Score checks

The harness rejects a score before persisting it when its numbers disagree. A score must name the configured eval, eval type and track; carry each configured scoring dimension exactly once with the configured `max_score`; keep each dimension's `score` at or below its `max_score`; have a `max_score` equal to the sum of the configured dimensions; and have a `total_score` equal to the sum of its dimension scores. The same checks apply to a fresh judge response, a file-backed score, a score reused by `--resume`, and every score of a baseline imported by `smoke` or `research`. See [what an imported baseline must pass](#what-an-imported-baseline-must-pass).

## Inspect Results

After a successful run, inspect the `workspace/` directory inside your autoresearch project root, not the Flue `.flue/` workspace directory:

```text
my-autoresearch-project/workspace/iterations/1/
  skill/SKILL.md
  skill/RESEARCH.md
  skill/.autoresearch-flue-transcript.json
  outputs/<eval-id>/RESULT.md
  outputs/<eval-id>/producer-flue-transcript.json
  outputs/<eval-id>/judge-flue-transcript.json
  outputs/<eval-id>/verifier-result.json      only when a verifier is configured
  scores-0.json
  summary.json
```

Key questions:

- Did `skill/SKILL.md` improve the observed weakness without overfitting?
- Did the producer output satisfy the task, independent of the judge?
- Did the judge rationale cite actual producer output?
- Did the score improve over baseline for the right reason?
- Do transcripts avoid leaking secret values?

## Resume An Interrupted Run

Use resume mode after a provider error, network failure, quota limit, or interrupted process:

```bash
varlock run -- pnpm run autoresearch -- research --project path/to/my-autoresearch-project --resume
```

Resume walks the run in order and validates artifacts before trusting them:

- A valid positional `scores-<n>.json` skips both producer and judge for that eval.
- A completed candidate skill with a recognized research transcript skips the researcher.
- A valid producer transcript whose declared output files still exist and match skips the producer and runs only the judge.
- A valid judge transcript without its positional score file is used to rebuild that score without another model call.
- When all iteration scores exist but `summary.json` is missing, the summary is rebuilt.
- A malformed, mismatched, stale, or ambiguous artifact stops recovery with an error instead of being silently overwritten.
- A run input that changed since the run started stops recovery before any model call. See [Run manifest](#run-manifest).

Incomplete candidate research and producer output directories that are safe to retry are moved under `workspace/resume-backups/` before that phase runs again, preserving the interrupted artifacts for audit.

`research --resume` keeps the strict imported-baseline behavior, then recovers research iterations. `baseline --resume` recovers an interrupted initial baseline.

### Run manifest

Artifacts made from different inputs cannot be combined into one result, so each run records what it started with. Before its first model call, a run writes a manifest of SHA-256 fingerprints:

| Run        | Manifest                                 | Fingerprinted inputs                                                                                                                                                                           |
| ---------- | ---------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `baseline` | `workspace/baseline/run-manifest.json`   | `config.json` (which holds the models and the verifier), every file under `evals/`, `input/`, `reference/`, `roles/` and `.flue/roles/`, the harness version, and the harness prompt templates |
| `research` | `workspace/iterations/run-manifest.json` | the same, plus every file in the seed skill, every file in a separate guidance skill, and the baseline score files                                                                             |

`--resume` recomputes the fingerprints and refuses to continue when any differ. The error names each changed, added and removed input:

```text
Cannot resume: the inputs of this research run changed since it started (workspace/iterations/run-manifest.json).
Changed: config.json, seed-skill/SKILL.md
Restore them, or discard the existing iterations and start again with --with-cleanup.
```

A fresh `research` run without `--with-cleanup` is refused the same way when `workspace/iterations/` still holds the manifest of an earlier run with different inputs. `--with-cleanup` removes that manifest with the iterations.

Two limits. A run interrupted by a harness version that did not write manifests has none: resume then records the current inputs, warns that the earlier ones cannot be checked, and continues. And `evaluate` writes no manifest, because it cannot be resumed and already snapshots the skill it scored.

The cost summary and actual call counts written by a resumed invocation describe that invocation, while the call preview remains the configured maximum. Consult earlier transcripts and provider records for costs from previous failed attempts.

To intentionally rerun research from an imported baseline, pass `--with-cleanup`:

```bash
varlock run -- pnpm run autoresearch -- research --project path/to/my-autoresearch-project --with-cleanup
```

Cleanup removes `workspace/iterations`, `workspace/resume-backups`, and `workspace/guidance-ledger.json` as a true clean slate for research. It deliberately preserves `workspace/baseline`, configuration, evals, inputs, references, and skills. The conservative exclusive-create behavior remains the default when `withCleanup` is omitted. Do not combine cleanup with resume: cleanup discards the artifacts that resume needs.

If the harness generated the baseline and you also intend to replace it, remove `workspace/baseline` separately and generate a new one with the `baseline` command before the `research` run, because `research` fails when no baseline exists.

Keep committed fixtures baseline-only unless you intentionally want to preserve a specific alpha run artifact.

## Advanced Payload Invocation

The application CLI accepts a complete payload when you need uncommon fields or are debugging:

```bash
varlock run -- pnpm run flue:run -- --payload '{"projectRoot":"path/to/my-autoresearch-project","withBaseline":true,"runResearch":true,"seedSkillDir":"path/to/my-autoresearch-project/seed-skill","sessionId":"my-research"}'
```

Payload fields use camelCase, including `projectRoot`, `withBaseline`, `runResearch`, `forceResearch`, `resume`, `withCleanup`, `seedSkillDir`, `guidanceSkillDir`, `budgetUsd`, and `sessionId`. Flue 2 lifecycle is application-owned; beta `pnpm exec flue run <workflow>` syntax is no longer supported.

When started, the Flue runtime is process-local, uses in-memory persistence, and is always stopped in `finally`. Beta persisted conversation state was not migrated. The application artifact resume described above remains available; durable Flue submissions and runtime-level recovery are future work.

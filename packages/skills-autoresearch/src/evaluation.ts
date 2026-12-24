import { mkdir, stat, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import {
  assertBudgetIsEnforceable,
  CostSource,
  createModelCallPreview,
  ModelRunCostSummary,
  ModelRunCostTracker
} from "./cost.js";
import { evalSplit } from "./eval-split.js";
import { loadAvailableFlueRoles, validateConfiguredFlueRoles } from "./flue-roles.js";
import { persistAggregate, persistEvalScore, RunEvent } from "./orchestrator.js";
import { loadProject, ProjectInputs } from "./project.js";
import { projectLayout } from "./project-layout.js";
import {
  PhaseSummary,
  repeatRunOutputRoot,
  repeatRunScoreDir,
  RunStats,
  runsPerEval,
  summarizeRuns
} from "./repeat-runs.js";
import { EvalAgent, runEval, runWithConcurrency } from "./runner.js";
import { EvalScore } from "./schemas.js";
import { assertNoSymlinksInSkill, copySkillSnapshot } from "./skill-snapshot.js";

export interface EvaluateSkillOptions {
  projectRoot: string;
  /** Skill to score. Defaults to `origin_skill` from the project config. */
  skillDir?: string;
  /** Name of the evaluation directory. Defaults to the skill directory's name. */
  label?: string;
  budgetUsd?: number;
  /** How call costs are obtained. Defaults to the harness pricing table. */
  costSource?: CostSource;
  agent: EvalAgent;
  onEvent?: (event: RunEvent) => void;
}

export interface EvaluationResult {
  label: string;
  evaluationDir: string;
  skillDir: string;
  /** The scores of run 1. */
  scores: EvalScore[];
  /** Every score is a mean across `runs_per_eval` runs. */
  aggregate: PhaseSummary;
  stats: RunStats;
  cost: ModelRunCostSummary;
  events: RunEvent[];
}

const SAFE_LABEL = /^[A-Za-z0-9][A-Za-z0-9._-]*$/u;

/**
 * Scores one skill exactly as it is: the producer runs every eval with the
 * skill mounted and the judge scores each output. No researcher runs, so the
 * skill is never changed. The scored skill is snapshotted beside the results,
 * which keeps the evidence valid if the source skill is edited later.
 */
export async function evaluateSkill(options: EvaluateSkillOptions): Promise<EvaluationResult> {
  const events: RunEvent[] = [];
  const emit = (event: RunEvent): void => {
    events.push(event);
    options.onEvent?.(event);
  };
  const project = await loadProject(options.projectRoot);
  emit({ type: "project-loaded", root: project.root });
  validateConfiguredFlueRoles(project.config, await loadAvailableFlueRoles(project.root));

  const skillDir = await resolveSkillDir(project, options.skillDir);
  // Checked here as well as in copySkillSnapshot, so a rejected skill does not leave a claimed label directory behind.
  await assertNoSymlinksInSkill(skillDir);
  const label = validateLabel(options.label ?? basename(skillDir));
  const evaluationDir = projectLayout(project.root).evaluationDir(label);
  await assertNewEvaluation(evaluationDir, label);

  const budgetUsd = options.budgetUsd ?? project.config.budget_usd;
  const planned = createModelCallPreview(project, { withBaseline: true, evaluateSkill: true });
  assertBudgetIsEnforceable(project, planned, budgetUsd, options.costSource ?? "pricing-table");
  const costTracker = new ModelRunCostTracker(planned, budgetUsd);
  emit({ type: "cost-preview", summary: costTracker.summary() });

  await claimEvaluationDir(evaluationDir, label);
  const snapshotDir = join(evaluationDir, "skill");
  await copySkillSnapshot(skillDir, snapshotDir);
  emit({ type: "evaluation-started", label, skillDir, evals: project.evals.evals.length });

  const total = project.evals.evals.length;
  const runCount = runsPerEval(project.config);
  const runs: EvalScore[][] = [];
  for (let run = 1; run <= runCount; run++) {
    runs.push(await scoreRun(run));
  }
  // `scores` are run 1's. The summary holds every eval's mean across runs.
  const scores = runs[0];
  const { summary: aggregate, stats } = summarizeRuns(project.config, runs, evalSplit(project.evals));
  await persistAggregate(join(evaluationDir, "summary.json"), aggregate);
  const cost = costTracker.summary();
  await writeFile(join(evaluationDir, "cost-summary.json"), `${JSON.stringify(cost, null, 2)}\n`, { flag: "wx" });
  emit({ type: "evaluation-scored", label, evaluationDir, aggregate, stats });

  return { label, evaluationDir, skillDir, scores, aggregate, stats, cost, events };

  function scoreRun(run: number): Promise<EvalScore[]> {
    const scoreDir = repeatRunScoreDir(evaluationDir, run);
    const outputRoot = repeatRunOutputRoot(evaluationDir, run);
    const runField = runCount > 1 ? { run } : {};
    return runWithConcurrency(project.evals.evals, project.config.max_concurrency, async (evalCase, index) => {
      emit({ type: "eval-started", phase: "evaluation", ...runField, evalId: evalCase.id, index: index + 1, total });
      const score = await runEval(
        {
          config: project.config,
          projectRoot: project.root,
          roleInstructions: project.roleInstructions,
          evalCase,
          baseline: false,
          targetSkillDir: snapshotDir,
          outputRoot,
          costTracker
        },
        options.agent
      );
      await persistEvalScore(scoreDir, index, score);
      emit({
        type: "eval-completed",
        phase: "evaluation",
        ...runField,
        evalId: evalCase.id,
        index: index + 1,
        total,
        outputDir: join(outputRoot, evalCase.id)
      });
      return score;
    });
  }
}

async function resolveSkillDir(project: ProjectInputs, skillDir: string | undefined): Promise<string> {
  if (skillDir === "") {
    throw new Error("--skill must not be empty. Omit it to score origin_skill from config.json.");
  }
  const configured = skillDir ?? project.config.origin_skill;
  if (!configured) {
    throw new Error("No skill directory was provided. Pass --skill or set origin_skill in config.json.");
  }
  const resolved = skillDir ? resolve(skillDir) : resolve(project.root, configured);
  let metadata;
  try {
    metadata = await stat(resolved);
  } catch (error) {
    throw new Error(`Skill directory was not found: ${resolved}`, { cause: error });
  }
  if (!metadata.isDirectory()) {
    throw new Error(`Skill directory is not a directory: ${resolved}`);
  }
  return resolved;
}

function validateLabel(label: string): string {
  if (!SAFE_LABEL.test(label)) {
    throw new Error(
      `Evaluation label "${label}" is not valid. Use letters, numbers, dots, underscores, or hyphens, ` +
        "starting with a letter or number."
    );
  }
  return label;
}

/**
 * Evaluation artifacts are written with exclusive create. Refusing here, before
 * any model call, avoids paying for a producer call that then fails on write.
 */
async function assertNewEvaluation(evaluationDir: string, label: string): Promise<void> {
  try {
    await stat(evaluationDir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  throw evaluationExistsError(evaluationDir, label);
}

/**
 * Creates the evaluation directory without `recursive`, so the call fails when
 * the directory already exists. Two runs started together with one label can
 * both pass `assertNewEvaluation`; only one of them can create the directory,
 * and the other stops here before it makes a model call.
 */
async function claimEvaluationDir(evaluationDir: string, label: string): Promise<void> {
  await mkdir(dirname(evaluationDir), { recursive: true });
  try {
    await mkdir(evaluationDir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") throw evaluationExistsError(evaluationDir, label);
    throw error;
  }
}

function evaluationExistsError(evaluationDir: string, label: string): Error {
  return new Error(
    `Cannot start: evaluation "${label}" already exists at ${evaluationDir}. ` +
      "Pass --label with a new name to keep both, or move that directory aside."
  );
}

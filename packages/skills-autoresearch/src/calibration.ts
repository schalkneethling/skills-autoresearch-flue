import { cp, mkdir, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { aggregateScores } from "./aggregate.js";
import {
  assertBudgetIsEnforceable,
  CostSource,
  createModelCallPreview,
  ModelRunCostSummary,
  ModelRunCostTracker
} from "./cost.js";
import { evalSplit, SplitName } from "./eval-split.js";
import { loadAvailableFlueRoles, validateConfiguredFlueRoles } from "./flue-roles.js";
import { persistEvalScore, type RunEvent } from "./orchestrator.js";
import { loadProject } from "./project.js";
import { JUDGE_TRANSCRIPTS, projectLayout, VERIFIER_RESULT_FILE } from "./project-layout.js";
import {
  EvalRunStats,
  noiseMargin,
  noiseMarginForGap,
  repeatRunOutputRoot,
  repeatRunScoreDir,
  RunStats,
  runsPerEval,
  SetNoise,
  splitNoise,
  summarizeRuns,
  widestGap
} from "./repeat-runs.js";
import { inspectProducerArtifact } from "./resume.js";
import { EvalAgent, EvalRunRequest, judgeEval, runEval, runWithConcurrency } from "./runner.js";
import { EvalScore } from "./schemas.js";
import { scoresDiffer } from "./score.js";

/** How many times the calibration scores each eval when `--runs` is not given. */
export const DEFAULT_CALIBRATION_RUNS = 3;
/** One run measures no difference. */
const MIN_CALIBRATION_RUNS = 2;
/** The same ceiling as `runs_per_eval`. */
const MAX_CALIBRATION_RUNS = 20;
/** Where the second judgement of run 1 keeps its scores and its copy of the outputs. */
const REJUDGE_DIRECTORY = "rejudge";

export interface CalibrateNoiseOptions {
  projectRoot: string;
  /** How many times each eval is produced and judged. Defaults to `DEFAULT_CALIBRATION_RUNS`. */
  runs?: number;
  budgetUsd?: number;
  /** How call costs are obtained. Defaults to the harness pricing table. */
  costSource?: CostSource;
  agent: EvalAgent;
  onEvent?: (event: RunEvent) => void;
}

/** One eval whose output the judge scored differently the second time. */
export interface JudgeDisagreement {
  evalId: string;
  maxScore: number;
  /** The judge's own total, before any verifier cap, in the first and the second judgement. */
  firstScore: number;
  secondScore: number;
  /** Only the dimensions whose score changed. */
  dimensions: Array<{ id: string; firstScore: number; secondScore: number }>;
}

/** What `workspace/calibration/summary.json` holds. */
export interface CalibrationReport {
  runs: number;
  /** The whole eval set's score in every run: producer and judge noise together. */
  overall: RunStats["overall"];
  evals: EvalRunStats[];
  /** Run 1's outputs judged a second time. Nothing but the judge call differs, so this is the judge's share of the noise. */
  judge: {
    evals: number;
    firstNormalizedScore: number;
    secondNormalizedScore: number;
    gap: number;
    disagreements: JudgeDisagreement[];
  };
  /** `runs_per_eval` and `noise_margin` as the project configures them, which the suggestion is for. */
  runsPerEval: number;
  noiseMargin: number;
  /**
   * The margin for `runsPerEval`. When the project has test evals it covers
   * the wider of the two sets' gaps, because the margin is applied to the
   * train score and to the test score separately.
   */
  suggestedNoiseMargin: number;
  /** Present when the project has test evals: how far each set's score moved between runs. */
  splits?: Record<SplitName, SetNoise>;
  /**
   * Every run scored the maximum. The score cannot move up, so a gap of 0 here
   * says the evals are too easy to measure anything, not that scoring is steady.
   */
  atCeiling: boolean;
}

export interface CalibrationResult {
  calibrationDir: string;
  report: CalibrationReport;
  cost: ModelRunCostSummary;
  events: RunEvent[];
}

/**
 * Measures how far the score moves when nothing changes. Every eval is
 * produced and judged `runs` times with no skill mounted, exactly as a
 * baseline does, and then run 1's outputs are judged once more. The first
 * part measures producer and judge noise together. The second part measures
 * the judge alone, because the output it scores is the same both times.
 *
 * Nothing is read from or written to `workspace/baseline/`, so calibrating
 * does not disturb a baseline that `--with-baseline` will import, and it does
 * not require `runs_per_eval` to change.
 */
export async function calibrateNoise(options: CalibrateNoiseOptions): Promise<CalibrationResult> {
  const events: RunEvent[] = [];
  const emit = (event: RunEvent): void => {
    events.push(event);
    options.onEvent?.(event);
  };
  const runCount = validateRuns(options.runs ?? DEFAULT_CALIBRATION_RUNS);
  const agent = options.agent;
  if (!agent.judge) {
    throw new Error(
      "Calibration judges each output twice, so it needs a model-backed agent that can judge on its own."
    );
  }
  const project = await loadProject(options.projectRoot);
  emit({ type: "project-loaded", root: project.root });
  validateConfiguredFlueRoles(project.config, await loadAvailableFlueRoles(project.root));

  const budgetUsd = options.budgetUsd ?? project.config.budget_usd;
  const planned = createModelCallPreview(project, { calibrationRuns: runCount });
  assertBudgetIsEnforceable(project, planned, budgetUsd, options.costSource ?? "pricing-table");
  const costTracker = new ModelRunCostTracker(planned, budgetUsd);

  const calibrationDir = projectLayout(project.root).calibrationDir;
  await claimCalibrationDir(calibrationDir);
  emit({ type: "cost-preview", summary: costTracker.summary() });
  const evals = project.evals.evals;
  const total = evals.length;
  emit({ type: "calibration-started", runs: runCount, evals: total });

  const baseRequest = {
    config: project.config,
    projectRoot: project.root,
    roleInstructions: project.roleInstructions,
    baseline: true,
    costTracker
  } satisfies Partial<EvalRunRequest>;

  const runs: EvalScore[][] = [];
  for (let run = 1; run <= runCount; run++) {
    runs.push(await scoreRun(run));
  }
  const rejudged = await rejudgeFirstRun();

  const { stats, splits } = summarizeRuns(project.config, runs, evalSplit(project.evals));
  const firstNormalizedScore = stats.overall.normalizedScores[0];
  const secondNormalizedScore = aggregateScores(project.config, rejudged).overall.normalizedScore;
  const configuredRuns = runsPerEval(project.config);
  const report: CalibrationReport = {
    runs: runCount,
    overall: stats.overall,
    evals: stats.evals,
    judge: {
      evals: total,
      firstNormalizedScore,
      secondNormalizedScore,
      gap: Math.abs(secondNormalizedScore - firstNormalizedScore),
      disagreements: runs[0].flatMap((first, index) => judgeDisagreement(first, rejudged[index]))
    },
    runsPerEval: configuredRuns,
    noiseMargin: noiseMargin(project.config),
    suggestedNoiseMargin: noiseMarginForGap(widestGap(stats, splits), configuredRuns),
    ...(splits && { splits: splitNoise(splits) }),
    atCeiling: !scoresDiffer(stats.overall.lowest, 1)
  };
  await writeJson(join(calibrationDir, "summary.json"), report);
  const cost = costTracker.summary();
  await writeJson(join(calibrationDir, "cost-summary.json"), cost);
  emit({ type: "calibration-completed", calibrationDir, report });

  return { calibrationDir, report, cost, events };

  function scoreRun(run: number): Promise<EvalScore[]> {
    const scoreDir = repeatRunScoreDir(calibrationDir, run);
    const outputRoot = repeatRunOutputRoot(calibrationDir, run);
    return runWithConcurrency(evals, project.config.max_concurrency, async (evalCase, index) => {
      emit({ type: "eval-started", phase: "calibration", run, evalId: evalCase.id, index: index + 1, total });
      const score = await runEval({ ...baseRequest, evalCase, outputRoot }, agent);
      await persistEvalScore(scoreDir, index, score);
      emit({
        type: "eval-completed",
        phase: "calibration",
        run,
        evalId: evalCase.id,
        index: index + 1,
        total,
        outputDir: join(outputRoot, evalCase.id)
      });
      return score;
    });
  }

  /**
   * Judges run 1's outputs again. Each output is copied first, without the
   * first judgement's transcript and verifier result, so the second judgement
   * writes its own beside an identical output and run 1 stays as it was.
   */
  function rejudgeFirstRun(): Promise<EvalScore[]> {
    const firstOutputRoot = repeatRunOutputRoot(calibrationDir, 1);
    const rejudgeDir = join(calibrationDir, REJUDGE_DIRECTORY);
    const outputRoot = join(rejudgeDir, "outputs");
    return runWithConcurrency(evals, project.config.max_concurrency, async (evalCase, index) => {
      const firstOutputDir = join(firstOutputRoot, evalCase.id);
      const produced = await inspectProducerArtifact(firstOutputDir, evalCase.id);
      if (produced.status !== "complete") {
        const reason = produced.status === "invalid" ? produced.reason : "no producer transcript was written";
        throw new Error(`Cannot judge eval "${evalCase.id}" a second time: ${reason}`);
      }
      await cp(firstOutputDir, join(outputRoot, evalCase.id), {
        recursive: true,
        filter: (source) => !FIRST_JUDGEMENT_FILES.has(basename(source))
      });
      const score = await judgeEval({ ...baseRequest, evalCase, outputRoot }, agent, produced.value.outputFiles);
      await persistEvalScore(rejudgeDir, index, score);
      return score;
    });
  }
}

const FIRST_JUDGEMENT_FILES = new Set<string>([...JUDGE_TRANSCRIPTS, VERIFIER_RESULT_FILE]);

function validateRuns(runs: number): number {
  if (!Number.isInteger(runs) || runs < MIN_CALIBRATION_RUNS || runs > MAX_CALIBRATION_RUNS) {
    throw new Error(
      `Calibration runs must be a whole number from ${MIN_CALIBRATION_RUNS} to ${MAX_CALIBRATION_RUNS}, got ${runs}. ` +
        "One run measures no difference."
    );
  }
  return runs;
}

/**
 * Compares the judge's own verdicts, before any verifier cap: a deterministic
 * verifier caps both judgements alike, which would hide a judge that changed its mind.
 */
function judgeDisagreement(first: EvalScore, second: EvalScore): JudgeDisagreement[] {
  const secondById = new Map(second.dimensions.map((dimension) => [dimension.id, dimension.score]));
  const dimensions = first.dimensions.flatMap((dimension) => {
    const secondScore = secondById.get(dimension.id);
    return secondScore !== undefined && scoresDiffer(secondScore, dimension.score)
      ? [{ id: dimension.id, firstScore: dimension.score, secondScore }]
      : [];
  });
  return dimensions.length === 0
    ? []
    : [
        {
          evalId: first.eval_id,
          maxScore: first.max_score,
          firstScore: first.verification?.judge_total_score ?? first.total_score,
          secondScore: second.verification?.judge_total_score ?? second.total_score,
          dimensions
        }
      ];
}

/**
 * Creates the calibration directory without `recursive`, so the call fails
 * when it already exists. That refuses a second calibration before any model
 * call, and lets only one of two calibrations started together continue.
 */
async function claimCalibrationDir(calibrationDir: string): Promise<void> {
  await mkdir(dirname(calibrationDir), { recursive: true });
  try {
    await mkdir(calibrationDir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") {
      throw new Error(
        `Cannot start: a calibration already exists at ${calibrationDir}. ` +
          "Move that directory aside to keep it, or remove it, then run again.",
        { cause: error }
      );
    }
    throw error;
  }
}

async function writeJson(path: string, value: unknown): Promise<void> {
  await writeFile(path, `${JSON.stringify(value, null, 2)}\n`, { flag: "wx" });
}

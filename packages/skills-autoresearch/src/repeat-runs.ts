import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { aggregateScores, AggregateReport } from "./aggregate.js";
import { REPEAT_RUNS_DIRECTORY } from "./project-layout.js";
import { EvalScore, ProjectConfig } from "./schemas.js";

/** One eval's total score in every run, with the mean and the spread of those totals. */
export interface EvalRunStats {
  evalId: string;
  maxScore: number;
  /** The eval's total score in each run, in run order. */
  scores: number[];
  mean: number;
  /** Sample standard deviation of `scores`. 0 when there is a single run. */
  stddev: number;
}

export interface RunStats {
  runs: number;
  evals: EvalRunStats[];
  overall: {
    /** The whole eval set's normalized score in each run, in run order. */
    normalizedScores: number[];
    mean: number;
    stddev: number;
    /** The lowest of `normalizedScores`. */
    lowest: number;
    /** The highest of `normalizedScores`. */
    highest: number;
    /** `highest - lowest`: how far the score moved between runs of the same skill. 0 when there is a single run. */
    gap: number;
  };
}

/**
 * What `summary.json` holds. With one run it is the aggregate alone, exactly
 * as before repeat runs existed. With more, every score in it is a mean across
 * runs, and `repeat_runs` records the individual runs and their spread.
 */
export type PhaseSummary = AggregateReport & { repeat_runs?: RunStats };

/**
 * `summary` as the harness wrote it before `repeat_runs.overall` recorded
 * `lowest`, `highest` and `gap`. `--resume` accepts a stored summary in this
 * shape, so a run started by an older version can still be resumed.
 */
export function withoutNoiseRange(summary: PhaseSummary): PhaseSummary {
  if (!summary.repeat_runs) return summary;
  const { normalizedScores, mean, stddev } = summary.repeat_runs.overall;
  const overall = { normalizedScores, mean, stddev } as RunStats["overall"];
  return { ...summary, repeat_runs: { ...summary.repeat_runs, overall } };
}

export interface RunSummary {
  summary: PhaseSummary;
  stats: RunStats;
}

export interface ScoreRegression {
  evalId: string;
  /** Mean total score across the baseline runs. */
  baselineScore: number;
  /** Mean total score across the candidate runs. */
  candidateScore: number;
}

/** `runs_per_eval` from config.json, which defaults to a single run. */
export function runsPerEval(config: Pick<ProjectConfig, "runs_per_eval">): number {
  return config.runs_per_eval ?? 1;
}

/** `noise_margin` from config.json, which defaults to 0: any gain counts and any drop counts. */
export function noiseMargin(config: Pick<ProjectConfig, "noise_margin">): number {
  return config.noise_margin ?? 0;
}

/** Where run `run` of a phase keeps its `scores-<n>.json` files. Run 1 uses the phase directory itself. */
export function repeatRunScoreDir(phaseDir: string, run: number): string {
  return run === 1 ? phaseDir : join(phaseDir, REPEAT_RUNS_DIRECTORY, String(run));
}

/** Where run `run` of an iteration or evaluation keeps each eval's output. A baseline run keeps it in its score directory. */
export function repeatRunOutputRoot(phaseDir: string, run: number): string {
  return join(repeatRunScoreDir(phaseDir, run), "outputs");
}

/**
 * Computes each eval's mean and spread across runs. Every run must score the
 * same evals: a mean over different eval sets would compare unlike things.
 */
export function computeRunStats(config: ProjectConfig, runs: EvalScore[][]): RunStats {
  return summarizeRuns(config, runs).stats;
}

/** Aggregates the mean score of every eval, and attaches the per-run detail when there was more than one run. */
export function summarizeRuns(config: ProjectConfig, runs: EvalScore[][]): RunSummary {
  const [first, ...rest] = runs;
  if (!first) {
    throw new Error("Cannot summarize runs: no run was scored");
  }
  const evals = first.map((score) => {
    const scores = [score.total_score];
    for (const [offset, run] of rest.entries()) {
      const match = run.find((candidate) => candidate.eval_id === score.eval_id);
      if (!match || run.length !== first.length) {
        throw new Error(`Cannot summarize runs: run ${offset + 2} does not score the same evals as run 1`);
      }
      scores.push(match.total_score);
    }
    return { evalId: score.eval_id, maxScore: score.max_score, scores, mean: mean(scores), stddev: stddev(scores) };
  });
  const aggregate = aggregateScores(
    config,
    first.map((score, index) => ({ ...score, total_score: evals[index].mean }))
  );
  const normalizedScores = runs.map((run) => aggregateScores(config, run).overall.normalizedScore);
  const lowest = Math.min(...normalizedScores);
  const highest = Math.max(...normalizedScores);
  const stats: RunStats = {
    runs: runs.length,
    evals,
    overall: {
      normalizedScores,
      // The number summary.json reports, so a decision never disagrees with the summary in the last digit.
      mean: aggregate.overall.normalizedScore,
      stddev: stddev(normalizedScores),
      lowest,
      highest,
      gap: highest - lowest
    }
  };
  return { summary: stats.runs > 1 ? { ...aggregate, repeat_runs: stats } : aggregate, stats };
}

/**
 * Evals whose candidate mean fell below their baseline mean by more than
 * noise can explain. The allowance is `noiseMargin` as a fraction of the
 * eval's maximum score, plus the standard error of the difference between the
 * two means: sqrt(baseline stddev² / baseline runs + candidate stddev² / candidate runs).
 *
 * Dividing by the run count matters: a candidate whose runs disagree widely
 * earns only a little allowance from that, so it cannot hide a large drop.
 *
 * With single runs and a margin of 0 the allowance is 0, so any drop counts.
 */
export function findScoreRegressions(baseline: RunStats, candidate: RunStats, noiseMargin = 0): ScoreRegression[] {
  const baselineByEval = new Map(baseline.evals.map((evalStats) => [evalStats.evalId, evalStats]));
  return candidate.evals.flatMap((candidateEval) => {
    const baselineEval = baselineByEval.get(candidateEval.evalId);
    if (!baselineEval) return [];
    const standardError = Math.sqrt(
      baselineEval.stddev ** 2 / baseline.runs + candidateEval.stddev ** 2 / candidate.runs
    );
    const allowance = noiseMargin * baselineEval.maxScore + standardError;
    return candidateEval.mean < baselineEval.mean - allowance
      ? [{ evalId: candidateEval.evalId, baselineScore: baselineEval.mean, candidateScore: candidateEval.mean }]
      : [];
  });
}

/**
 * Whether a candidate with no regressed eval is ahead of the baseline overall.
 *
 * With single runs and a margin of 0 every eval is compared strictly, so "no
 * regression" is the whole rule and this adds nothing. Once an allowance
 * exists, each eval may drop a little without regressing, and those drops can
 * add up, so the overall mean must also be ahead by the margin or more.
 */
export function beatsBaseline(candidate: RunStats, baseline: RunStats, noiseMargin = 0): boolean {
  if (noiseMargin === 0 && candidate.runs === 1 && baseline.runs === 1) return true;
  return candidate.overall.mean - baseline.overall.mean >= noiseMargin;
}

/**
 * Whether an accepted iteration replaces the best one so far. It does when it
 * is the first, when its mean is ahead by more than the margin, or when it
 * reaches the target and the best so far does not.
 */
export function replacesBest(
  candidateMean: number,
  bestMean: number | undefined,
  noiseMargin: number,
  targetScore: number
): boolean {
  if (bestMean === undefined) return true;
  if (candidateMean >= targetScore && bestMean < targetScore) return true;
  return candidateMean - bestMean > noiseMargin;
}

/**
 * The `noise_margin` that the baseline's own runs support, or undefined when a
 * single run measured nothing.
 *
 * `gap` is how far one run landed from another. The harness compares means of
 * `runs` runs, and a mean of that many runs moves about 1/sqrt(runs) as far as
 * a single run does, so the margin is the gap divided by sqrt(runs). It is
 * rounded up to three decimals so the suggestion never sits below the measurement.
 */
export function suggestedNoiseMargin(baseline: RunStats): number | undefined {
  return baseline.runs < 2 ? undefined : noiseMarginForGap(baseline.overall.gap, baseline.runs);
}

/**
 * The `noise_margin` for a measured `gap` between single runs, when the
 * harness will compare means of `comparedRuns` runs. With one run per eval the
 * margin is the gap itself.
 */
export function noiseMarginForGap(gap: number, comparedRuns: number): number {
  const margin = gap / Math.sqrt(comparedRuns);
  const rounded = Math.round(margin * 1000) / 1000;
  return rounded < margin - SCORE_EPSILON ? Math.round((rounded + 0.001) * 1000) / 1000 : rounded;
}

/** Absorbs floating-point error in scores that are sums and differences of decimals such as 0.7 and 0.9. */
const SCORE_EPSILON = 1e-9;

export type NoiseAdvice =
  /** One run per eval and a margin of 0: nothing separates a real gain from chance. */
  | { type: "scoring-noise-unmeasured" }
  /** The baseline's runs differ by more than the distance left to the target. */
  | {
      type: "scoring-noise-exceeds-headroom";
      gap: number;
      headroom: number;
      baselineScore: number;
      targetScore: number;
    };

/**
 * What to tell the author about scoring noise before the first research
 * iteration. Empty when the settings and the measurement give no cause.
 */
export function noiseAdvice(
  config: Pick<ProjectConfig, "noise_margin" | "target_score">,
  baseline: RunStats
): NoiseAdvice[] {
  if (baseline.runs === 1) return noiseMargin(config) === 0 ? [{ type: "scoring-noise-unmeasured" }] : [];
  const headroom = config.target_score - baseline.overall.mean;
  // The tolerance keeps a gap that equals the headroom from warning because of floating-point error.
  return headroom > 0 && baseline.overall.gap - headroom > SCORE_EPSILON
    ? [
        {
          type: "scoring-noise-exceeds-headroom",
          gap: baseline.overall.gap,
          headroom,
          baselineScore: baseline.overall.mean,
          targetScore: config.target_score
        }
      ]
    : [];
}

/** Runs of a phase that sit on disk beyond the configured count, as directory names under `repeat-runs/`. */
export async function findExtraRepeatRuns(phaseDir: string, runs: number): Promise<string[]> {
  let entries: string[];
  try {
    entries = await readdir(join(phaseDir, REPEAT_RUNS_DIRECTORY));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  return entries.filter((entry) => !/^\d+$/u.test(entry) || Number(entry) < 2 || Number(entry) > runs).sort();
}

function mean(values: number[]): number {
  return values.reduce((sum, value) => sum + value, 0) / values.length;
}

function stddev(values: number[]): number {
  if (values.length < 2) return 0;
  const center = mean(values);
  return Math.sqrt(values.reduce((sum, value) => sum + (value - center) ** 2, 0) / (values.length - 1));
}

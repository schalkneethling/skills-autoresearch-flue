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
  };
}

/**
 * What `summary.json` holds. With one run it is the aggregate alone, exactly
 * as before repeat runs existed. With more, every score in it is a mean across
 * runs, and `repeat_runs` records the individual runs and their spread.
 */
export type PhaseSummary = AggregateReport & { repeat_runs?: RunStats };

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
  // Taken from the aggregate, so a single run compares exactly the number that its summary.json reports.
  const normalizedScores = runs.map((run) => aggregateScores(config, run).overall.normalizedScore);
  return {
    runs: runs.length,
    evals,
    overall: { normalizedScores, mean: mean(normalizedScores), stddev: stddev(normalizedScores) }
  };
}

/** Aggregates the mean score of every eval, and attaches the per-run detail when there was more than one run. */
export function summarizeRuns(config: ProjectConfig, runs: EvalScore[][]): RunSummary {
  const stats = computeRunStats(config, runs);
  const meanByEval = new Map(stats.evals.map((evalStats) => [evalStats.evalId, evalStats.mean]));
  const aggregate = aggregateScores(
    config,
    runs[0].map((score) => ({ ...score, total_score: meanByEval.get(score.eval_id) ?? score.total_score }))
  );
  return { summary: stats.runs > 1 ? { ...aggregate, repeat_runs: stats } : aggregate, stats };
}

/**
 * Evals whose candidate mean fell below their baseline mean by more than
 * noise can explain. The allowance is `noiseMargin` as a fraction of the
 * eval's maximum score, plus the larger of the two standard deviations.
 *
 * With single runs and a margin of 0 the allowance is 0, so any drop counts.
 */
export function findScoreRegressions(baseline: RunStats, candidate: RunStats, noiseMargin = 0): ScoreRegression[] {
  const baselineByEval = new Map(baseline.evals.map((evalStats) => [evalStats.evalId, evalStats]));
  return candidate.evals.flatMap((candidateEval) => {
    const baselineEval = baselineByEval.get(candidateEval.evalId);
    if (!baselineEval) return [];
    const allowance = noiseMargin * baselineEval.maxScore + Math.max(baselineEval.stddev, candidateEval.stddev);
    return candidateEval.mean < baselineEval.mean - allowance
      ? [{ evalId: candidateEval.evalId, baselineScore: baselineEval.mean, candidateScore: candidateEval.mean }]
      : [];
  });
}

/** A candidate counts as at least as good as the baseline when its mean normalized score is ahead by the margin or more. */
export function matchesBaseline(candidate: RunStats, baseline: RunStats, noiseMargin = 0): boolean {
  return candidate.overall.mean - baseline.overall.mean >= noiseMargin;
}

/** A candidate replaces the best so far only when its mean normalized score is ahead by more than the margin. */
export function improvesOn(candidate: RunStats, best: RunStats, noiseMargin = 0): boolean {
  return candidate.overall.mean - best.overall.mean > noiseMargin;
}

function mean(values: number[]): number {
  return values.reduce((sum, value) => sum + value, 0) / values.length;
}

function stddev(values: number[]): number {
  if (values.length < 2) return 0;
  const center = mean(values);
  return Math.sqrt(values.reduce((sum, value) => sum + (value - center) ** 2, 0) / (values.length - 1));
}

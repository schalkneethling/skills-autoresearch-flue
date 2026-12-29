import { lstat, mkdir, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { isAbsolute, join, relative, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { AggregateReport } from "./aggregate.js";
import { importBaselineArtefacts, type ImportedScore } from "./baseline.js";
import type { CalibrationReport } from "./calibration.js";
import {
  assertBudgetIsEnforceable,
  CostSource,
  createModelCallPreview,
  ModelRunCostSummary,
  ModelRunCostTracker,
  persistCostSummary
} from "./cost.js";
import { evalSplit, onlySet, SplitName } from "./eval-split.js";
import { loadAvailableFlueRoles, validateConfiguredFlueRoles } from "./flue-roles.js";
import { loadProject, ProjectInputs, trackForEval } from "./project.js";
import { assertNoSymlinksInSkill } from "./skill-snapshot.js";
import { GENERATED_RESEARCH_ARTIFACTS, projectLayout, REPEAT_RUNS_DIRECTORY } from "./project-layout.js";
import {
  decideIteration,
  findExtraRepeatRuns,
  IterationRejection,
  noiseAdvice,
  NoiseAdvice,
  noiseMargin,
  replacesBest,
  suggestedNoiseMargin,
  PhaseSummary,
  repeatRunOutputRoot,
  repeatRunScoreDir,
  RunStats,
  RunSummary,
  runsPerEval,
  ScoreRegression,
  SetNoise,
  SetSummary,
  splitNoise,
  summarizeRuns
} from "./repeat-runs.js";
import { ensureRunManifest, RunManifestKind, RunManifestSources, RunManifestStatus } from "./run-manifest.js";
import { normalizeRunOptions, RunOptions } from "./run-options.js";
import {
  findUnexpectedScoreFiles,
  inspectProducerArtifact,
  inspectJudgeArtifact,
  inspectResearchArtifact,
  inspectScoreArtifact,
  inspectSummaryArtifact
} from "./resume.js";
import { judgeEval, runEval, runWithConcurrency, verifyOptionsForEval, EvalAgent } from "./runner.js";
import { applyVerifier } from "./verifier.js";
import { validateEvalScore } from "./score.js";
import { EvalCase, EvalScore } from "./schemas.js";

export type RunEvent =
  | { type: "project-loaded"; root: string }
  | { type: "cleanup-completed"; removed: string[] }
  | { type: "cost-preview"; summary: ModelRunCostSummary }
  | { type: "run-manifest-checked"; kind: RunManifestKind; status: RunManifestStatus; path: string }
  | { type: "baseline-imported"; scores: number; missing: string[] }
  | { type: "baseline-started"; evals: number; countsTowardIterations: false }
  | { type: "baseline-generated"; scores: number }
  | { type: "baseline-resumed"; scores: number; remaining: number }
  | {
      type: "eval-started";
      phase: "baseline" | "iteration" | "evaluation" | "calibration";
      iteration?: number;
      /** Which run of `runs_per_eval` this is. Absent when each eval runs once. */
      run?: number;
      evalId: string;
      index: number;
      total: number;
    }
  | {
      type: "eval-completed";
      phase: "baseline" | "iteration" | "evaluation" | "calibration";
      iteration?: number;
      run?: number;
      evalId: string;
      index: number;
      total: number;
      outputDir: string;
    }
  | {
      type: "iteration-started";
      iteration: number;
      previousSkillDir: string;
      candidateSkillDir: string;
    }
  | { type: "iteration-generated"; iteration: number; candidateSkillDir: string }
  | { type: "iteration-research-resumed"; iteration: number; candidateSkillDir: string }
  | { type: "eval-score-resumed"; iteration: number; evalId: string }
  | { type: "eval-producer-resumed"; iteration: number; evalId: string }
  | { type: "eval-judge-resumed"; iteration: number; evalId: string }
  | { type: "iteration-summary-rebuilt"; iteration: number }
  | { type: "iteration-scored"; iteration: number; scores: number; aggregate: PhaseSummary; stats: RunStats }
  | { type: "baseline-target-score-reached"; normalizedScore: number; targetScore: number }
  | {
      type: "target-score-reached";
      iteration: number;
      /** The test score when the project has test evals, and the overall score otherwise. */
      normalizedScore: number;
      targetScore: number;
      /** Present when `normalizedScore` is one set's score. */
      scoreSet?: SplitName;
    }
  | {
      type: "target-score-blocked-by-regression";
      iteration: number;
      normalizedScore: number;
      targetScore: number;
      scoreSet?: SplitName;
      regressions: ScoreRegression[];
    }
  | {
      /**
       * The project has test evals, and one of this iteration's two scores did
       * not rise by the noise margin, so it is not accepted. `test-not-ahead`
       * means the train score rose and the test score did not follow. It is
       * emitted even when the iteration was already rejected for a regression.
       */
      type: "iteration-rejected-by-split";
      iteration: number;
      reason: "train-not-ahead" | "test-not-ahead";
      train: { baseline: number; candidate: number };
      test: { baseline: number; candidate: number };
      noiseMargin: number;
    }
  | {
      type: "target-score-within-noise-of-baseline";
      iteration: number;
      normalizedScore: number;
      targetScore: number;
      baselineScore: number;
      noiseMargin: number;
    }
  | { type: "max-iterations-reached"; completedIterations: number; maxIterations: number }
  | { type: "research-loop-ready"; completedIterations: number; maxIterations: number }
  | { type: "budget-reached"; budgetUsd: number; actualCostUsd: number; completedIterations: number }
  | { type: "aggregated"; aggregate: PhaseSummary; stats: RunStats }
  | {
      /** The baseline ran each eval more than once, so its runs measure how far the score moves by chance. */
      type: "baseline-noise-measured";
      runs: number;
      lowest: number;
      highest: number;
      gap: number;
      noiseMargin: number;
      /** The margin the measurement supports. See `suggestedNoiseMargin`. */
      suggestedNoiseMargin: number;
      /** Present when the project has test evals. The suggestion covers the wider of the two gaps. */
      splits?: Record<SplitName, SetNoise>;
    }
  | NoiseAdvice
  | { type: "calibration-started"; runs: number; evals: number }
  | { type: "calibration-completed"; calibrationDir: string; report: CalibrationReport }
  | { type: "evaluation-started"; label: string; skillDir: string; evals: number }
  | { type: "evaluation-scored"; label: string; evaluationDir: string; aggregate: PhaseSummary; stats: RunStats };

const BASELINE_SUMMARY_FILE = "summary.json";

export interface IterationResult {
  iteration: number;
  skillDir: string;
  /** The scores of run 1, whose judge feedback the researcher reads. */
  scores: EvalScore[];
  /** Every score is a mean across `runs_per_eval` runs. */
  aggregate: PhaseSummary;
  /** Each eval's score in every run, with its mean and spread. */
  stats: RunStats;
  /** Evals whose mean score fell below the baseline by more than noise explains. A non-empty list keeps the iteration from being selected as best. */
  regressions: ScoreRegression[];
  /** Present when the project has test evals: the train evals and the test evals, each summarized on their own. */
  splits?: Record<SplitName, SetSummary>;
  /** Why the iteration was not accepted. Absent when it was. */
  rejection?: IterationRejection;
  /** With test evals: the set whose score did not rise. Set even when the rejection is `regressed`. */
  notAhead?: SplitName;
}

export interface OrchestratorResult {
  project: ProjectInputs;
  /** The baseline scores of run 1. */
  baselineScores: EvalScore[];
  baselineStats: RunStats;
  /** The best iteration's summary, or the baseline's when no iteration was accepted. */
  aggregate: PhaseSummary;
  completedIterations: number;
  iterations: IterationResult[];
  bestIteration?: IterationResult;
  cost: ModelRunCostSummary;
  events: RunEvent[];
}

/**
 * Everything the researcher is given. When the project has test evals, this is
 * the train view: `project.evals` holds the train evals only, and the scores
 * and the aggregate cover the train evals only. Nothing about a test eval may
 * be added to this request.
 */
export interface SkillResearchRequest {
  project: ProjectInputs;
  /** How many evals are held out as test evals. Absent when the project has no split. */
  heldOutEvals?: number;
  iteration: number;
  previousSkillDir: string;
  candidateSkillDir: string;
  guidanceSkillDir?: string;
  guidanceLedgerPath?: string;
  baselineScores: EvalScore[];
  previousScores: EvalScore[];
  previousAggregate: AggregateReport;
  costTracker?: ModelRunCostTracker;
}

export interface SkillResearcher {
  improve(request: SkillResearchRequest): Promise<void>;
}

export interface OrchestrateOptions extends Partial<RunOptions> {
  agent?: EvalAgent;
  researcher?: SkillResearcher;
  modelBacked?: boolean;
  /** How call costs are obtained. Defaults to the harness pricing table. */
  costSource?: CostSource;
  onEvent?: (event: RunEvent) => void;
}

export async function orchestrateBaseline(options: OrchestrateOptions): Promise<OrchestratorResult> {
  const runOptions = normalizeRunOptions(options);
  const events: RunEvent[] = [];
  const emit = createEventSink(events, options.onEvent);
  const project = await loadProject(runOptions.projectRoot);
  emit({ type: "project-loaded", root: project.root });
  validateConfiguredFlueRoles(project.config, await loadAvailableFlueRoles(project.root));
  // Resolved before the baseline so an unusable seed stops the run before any model call.
  const researchSkills = runOptions.runResearch ? await resolveResearchSkills(project, options) : undefined;
  const budgetUsd = runOptions.budgetUsd ?? project.config.budget_usd;
  const planned = createModelCallPreview(project, {
    withBaseline: runOptions.withBaseline,
    runResearch: runOptions.runResearch,
    modelBacked: options.modelBacked
  });
  assertBudgetIsEnforceable(project, planned, budgetUsd, options.costSource ?? "pricing-table");
  const costTracker = new ModelRunCostTracker(planned, budgetUsd);
  emit({ type: "cost-preview", summary: costTracker.summary() });

  if (runOptions.withCleanup) {
    emit({ type: "cleanup-completed", removed: await cleanupGeneratedResearchArtifacts(project.root) });
  }

  const expectedEvalIds = project.evals.evals.map((evalCase) => evalCase.id);
  const baselineRuns = runOptions.withBaseline
    ? await importRequiredBaseline(project, expectedEvalIds, emit)
    : runOptions.resume
      ? await resumeInitialBaseline(project, options.agent, emit, costTracker)
      : await generateInitialBaseline(project, options.agent, emit, costTracker);

  // Run 1 supplies the judge feedback that the researcher reads. Comparisons use the mean across every run.
  const baselineScores = baselineRuns[0];
  const baseline = summarizeRuns(project.config, baselineRuns, evalSplit(project.evals));
  const aggregate = baseline.summary;
  emit({ type: "aggregated", aggregate, stats: baseline.stats });
  const suggestedMargin = suggestedNoiseMargin(baseline.stats, baseline.splits);
  if (suggestedMargin !== undefined) {
    emit({
      type: "baseline-noise-measured",
      runs: baseline.stats.runs,
      lowest: baseline.stats.overall.lowest,
      highest: baseline.stats.overall.highest,
      gap: baseline.stats.overall.gap,
      noiseMargin: noiseMargin(project.config),
      suggestedNoiseMargin: suggestedMargin,
      ...(baseline.splits && { splits: splitNoise(baseline.splits) })
    });
  }
  if (!runOptions.withBaseline) {
    await persistGeneratedBaselineSummary(projectLayout(project.root).baselineDir, aggregate);
  }

  if (
    runOptions.runResearch &&
    !runOptions.forceResearch &&
    aggregate.overall.normalizedScore >= project.config.target_score
  ) {
    emit({
      type: "baseline-target-score-reached",
      normalizedScore: aggregate.overall.normalizedScore,
      targetScore: project.config.target_score
    });
    return finishRun(project, emit, events, costTracker, {
      project,
      baselineScores,
      baselineStats: baseline.stats,
      aggregate,
      completedIterations: 0,
      iterations: []
    });
  }

  emit({
    type: "research-loop-ready",
    completedIterations: 0,
    maxIterations: project.config.max_iterations
  });

  if (!researchSkills) {
    return finishRun(project, emit, events, costTracker, {
      project,
      baselineScores,
      baselineStats: baseline.stats,
      aggregate,
      completedIterations: 0,
      iterations: []
    });
  }

  for (const advice of noiseAdvice(project.config, baseline.stats, baseline.splits)) emit(advice);

  const research = await runResearchIterations(
    project,
    baselineScores,
    baseline,
    { ...options, ...runOptions },
    researchSkills,
    emit,
    costTracker
  );

  return finishRun(project, emit, events, costTracker, {
    project,
    baselineScores,
    baselineStats: baseline.stats,
    aggregate: research.bestIteration?.aggregate ?? aggregate,
    completedIterations: research.iterations.length,
    iterations: research.iterations,
    bestIteration: research.bestIteration
  });
}

async function cleanupGeneratedResearchArtifacts(projectRoot: string): Promise<string[]> {
  const layout = projectLayout(projectRoot);
  const removed: string[] = [];
  for (const artifact of GENERATED_RESEARCH_ARTIFACTS) {
    const artifactPath = join(layout.workspaceDir, artifact);
    const relativePath = relative(projectRoot, artifactPath);
    try {
      await lstat(artifactPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        continue;
      }
      throw new Error(`Failed to inspect generated research artifact ${relativePath}.`, { cause: error });
    }
    try {
      await rm(artifactPath, { recursive: true, force: true });
    } catch (error) {
      throw new Error(`Failed to clean generated research artifact ${relativePath}.`, { cause: error });
    }
    removed.push(relativePath);
  }
  return removed;
}

async function importRequiredBaseline(
  project: ProjectInputs,
  expectedEvalIds: string[],
  emit: (event: RunEvent) => void
): Promise<EvalScore[][]> {
  if (!project.baselineDir) {
    throw new Error(
      "Run was started with --with-baseline, but workspace/baseline was not found. Remove --with-baseline to generate an initial baseline run."
    );
  }

  const baseline = await importBaselineArtefacts(project.baselineDir, expectedEvalIds);
  emit({
    type: "baseline-imported",
    scores: baseline.scores.length,
    missing: baseline.missing
  });

  const missingScores = expectedEvalIds.filter((evalId) => !baseline.scores.some((score) => score.eval_id === evalId));
  if (missingScores.length > 0 || baseline.missing.length > 0) {
    throw new Error(
      `Run was started with --with-baseline, but baseline artefacts are incomplete. Missing: ${[
        ...missingScores.map((evalId) => `score:${evalId}`),
        ...baseline.missing
      ].join(", ")}`
    );
  }

  await assertImportedScoresPassScoreChecks(project, baseline.scoreEntries, project.baselineDir);
  await assertNoExtraRepeatRuns(
    project,
    project.baselineDir,
    "Move workspace/baseline aside and generate a new baseline with this config."
  );
  const runs = [baseline.scores];
  for (let run = 2; run <= runsPerEval(project.config); run++) {
    const runDir = repeatRunScoreDir(project.baselineDir, run);
    const repeat = await importBaselineArtefacts(runDir, expectedEvalIds, { requireSummary: false });
    const missing = [
      ...expectedEvalIds
        .filter((evalId) => !repeat.scores.some((score) => score.eval_id === evalId))
        .map((evalId) => `score:${evalId}`),
      ...repeat.missing
    ];
    if (missing.length > 0) {
      throw new Error(
        `Run was started with --with-baseline and runs_per_eval is ${runsPerEval(project.config)}, ` +
          `but baseline run ${run} is incomplete in ${runDir}. Missing: ${missing.join(", ")}. ` +
          "Move workspace/baseline aside and generate a new baseline with this config."
      );
    }
    await assertImportedScoresPassScoreChecks(project, repeat.scoreEntries, runDir);
    runs.push(repeat.scores);
  }
  return runs;
}

const IMPORTED_SCORE_REMEDY =
  "Correct the file, or move workspace/baseline aside and generate a new baseline with the baseline command.";
const OLDER_SCORE_FORMAT_NOTE =
  "The file uses the older score format, which the harness converts with a maximum of 3 for every dimension " +
  "and the eval type as the track id. ";

/**
 * The baseline's scores decide which iterations count as regressions, so an
 * imported score must pass what every score the harness generates passes: it
 * describes a configured eval, its numbers agree with each other, and it
 * carries the project's verifier verdict. `outputRoot` is the directory that
 * holds this run's eval directories.
 */
async function assertImportedScoresPassScoreChecks(
  project: ProjectInputs,
  entries: ImportedScore[],
  outputRoot: string
): Promise<void> {
  const seen = new Set<string>();
  for (const { score, source, converted } of entries) {
    const subject = `Imported baseline score ${source}`;
    try {
      const evalCase = project.evals.evals.find((candidate) => candidate.id === score.eval_id);
      if (!evalCase) {
        throw new Error(`${subject} is for eval "${score.eval_id}", which is not in evals/eval-cases.json`);
      }
      if (seen.has(score.eval_id)) {
        throw new Error(`${subject} is a second score for eval "${score.eval_id}" in the same run`);
      }
      seen.add(score.eval_id);
      validateEvalScore(score, evalCase, trackForEval(project.config, evalCase.eval_type), subject);
      await assertImportedScoreCarriesVerdict(project, evalCase, outputRoot, score, subject);
    } catch (error) {
      const reason = (error as Error).message.replace(/\.$/u, "");
      throw new Error(`${reason}. ${converted ? OLDER_SCORE_FORMAT_NOTE : ""}${IMPORTED_SCORE_REMEDY}`, {
        cause: error
      });
    }
  }
}

async function assertImportedScoreCarriesVerdict(
  project: ProjectInputs,
  evalCase: EvalCase,
  outputRoot: string,
  score: EvalScore,
  subject: string
): Promise<void> {
  if (!project.config.verifier) {
    if (score.verification) {
      throw new Error(
        `${subject} records a verifier verdict, but config.json configures no verifier, ` +
          "so iterations would be compared with a score they are not held to"
      );
    }
    return;
  }
  let mismatch: Awaited<ReturnType<typeof verifierVerdictMismatch>>;
  try {
    mismatch = await verifierVerdictMismatch(project, evalCase, outputRoot, score);
  } catch (error) {
    throw new Error(`${subject} could not be checked against the verifier verdict: ${(error as Error).message}`, {
      cause: error
    });
  }
  if (mismatch === "no-verdict") {
    throw new Error(
      `${subject}: a verifier is configured, but the score records no verifier verdict, ` +
        "so the verifier may never have run on this output"
    );
  }
  if (mismatch === "stale-detail") {
    throw new Error(`${subject}: ${STALE_VERIFIER_DETAIL}`);
  }
  if (mismatch === "differs") {
    throw new Error(`${subject} does not match the verifier verdict stored beside the baseline output`);
  }
}

/**
 * A phase that holds more runs than `runs_per_eval` was scored under another
 * config. Reading only the configured runs would contradict its summary.json.
 */
async function assertNoExtraRepeatRuns(project: ProjectInputs, phaseDir: string, remedy: string): Promise<void> {
  const runs = runsPerEval(project.config);
  const extra = await findExtraRepeatRuns(phaseDir, runs);
  if (extra.length > 0) {
    throw new Error(
      `runs_per_eval is ${runs}, but ${join(phaseDir, REPEAT_RUNS_DIRECTORY)} holds other runs: ${extra.join(", ")}. ${remedy}`
    );
  }
}

/** Scores every run of a phase in order: run 1 completes before run 2 starts. */
async function scoreRuns(
  project: ProjectInputs,
  scoreRun: (run: number) => Promise<EvalScore[]>
): Promise<EvalScore[][]> {
  const runs: EvalScore[][] = [];
  for (let run = 1; run <= runsPerEval(project.config); run++) {
    runs.push(await scoreRun(run));
  }
  return runs;
}

/** The `run` field of an eval event. Left out when each eval runs once, so single-run events are unchanged. */
function runField(project: ProjectInputs, run: number): { run?: number } {
  return runsPerEval(project.config) > 1 ? { run } : {};
}

async function generateInitialBaseline(
  project: ProjectInputs,
  agent: EvalAgent | undefined,
  emit: (event: RunEvent) => void,
  costTracker: ModelRunCostTracker
): Promise<EvalScore[][]> {
  if (!agent) {
    throw new Error("No eval agent was provided to generate the initial baseline run");
  }

  const baselineDir = projectLayout(project.root).baselineDir;
  await assertNoExistingBaselineArtifacts(
    baselineDir,
    project.evals.evals.map((evalCase) => evalCase.id)
  );

  // No baseline artifacts exist at this point, so a manifest left by a run that never got further is replaced.
  await checkRunManifest(layoutManifestPath(project, "baseline"), { kind: "baseline", project }, emit, {
    resume: false,
    replaceExisting: true
  });

  emit({
    type: "baseline-started",
    evals: project.evals.evals.length,
    countsTowardIterations: false
  });

  const runs = await scoreRuns(project, (run) => {
    // A baseline run keeps each eval's output beside its scores, so one directory is both.
    const outputRoot = repeatRunScoreDir(baselineDir, run);
    return runWithConcurrency(project.evals.evals, project.config.max_concurrency, async (evalCase, index) => {
      emit({
        type: "eval-started",
        phase: "baseline",
        ...runField(project, run),
        evalId: evalCase.id,
        index: index + 1,
        total: project.evals.evals.length
      });
      const score = await runEval(
        {
          config: project.config,
          projectRoot: project.root,
          roleInstructions: project.roleInstructions,
          evalCase,
          baseline: true,
          outputRoot,
          costTracker
        },
        agent
      );
      await persistEvalScore(outputRoot, index, score);
      emit({
        type: "eval-completed",
        phase: "baseline",
        ...runField(project, run),
        evalId: evalCase.id,
        index: index + 1,
        total: project.evals.evals.length,
        outputDir: join(outputRoot, evalCase.id)
      });
      return score;
    });
  });
  emit({ type: "baseline-generated", scores: runs[0].length });
  return runs;
}

/**
 * Baseline artifacts are written with exclusive create, so generating over an
 * existing baseline would pay for a producer call and then fail on the first
 * write. Refuse before any model call instead. Only names the harness itself
 * writes count as a conflict, so an unrelated file such as `.DS_Store` does
 * not block a run.
 */
async function assertNoExistingBaselineArtifacts(baselineDir: string, evalIds: string[]): Promise<void> {
  let entries: string[];
  try {
    entries = await readdir(baselineDir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  const generatedNames = new Set([...evalIds, BASELINE_SUMMARY_FILE, REPEAT_RUNS_DIRECTORY]);
  const conflicts = entries.filter((entry) => generatedNames.has(entry) || /^scores-\d+\.json$/u.test(entry)).sort();
  if (conflicts.length === 0) return;
  throw new Error(
    `Cannot generate a fresh baseline: workspace/baseline already contains artifacts (${conflicts.join(", ")}) ` +
      `in ${baselineDir}. Move or remove that directory to generate a new baseline, ` +
      "or pass --resume to continue an interrupted one."
  );
}

async function resumeInitialBaseline(
  project: ProjectInputs,
  agent: EvalAgent | undefined,
  emit: (event: RunEvent) => void,
  costTracker: ModelRunCostTracker
): Promise<EvalScore[][]> {
  await checkRunManifest(layoutManifestPath(project, "baseline"), { kind: "baseline", project }, emit, {
    resume: true
  });
  await assertNoExtraRepeatRuns(
    project,
    projectLayout(project.root).baselineDir,
    "Move workspace/baseline aside and generate a new baseline with this config."
  );
  return scoreRuns(project, (run) => resumeBaselineRun(project, agent, emit, costTracker, run));
}

/** Reuses what one baseline run already scored and produces only what is missing. */
async function resumeBaselineRun(
  project: ProjectInputs,
  agent: EvalAgent | undefined,
  emit: (event: RunEvent) => void,
  costTracker: ModelRunCostTracker,
  run: number
): Promise<EvalScore[]> {
  const baselineDir = repeatRunScoreDir(projectLayout(project.root).baselineDir, run);
  await assertNoUnexpectedScores(baselineDir, project.evals.evals.length);
  const existing = await inspectConfiguredScores(project, baselineDir, baselineDir);
  const remaining = existing.filter((score) => score === undefined).length;
  emit({
    type: "baseline-resumed",
    scores: existing.length - remaining,
    remaining
  });

  const outputRoot = baselineDir;
  const scores = await runWithConcurrency(
    project.evals.evals,
    project.config.max_concurrency,
    async (evalCase, index) => {
      const reused = existing[index];
      if (reused) {
        return reused;
      }
      const request = {
        config: project.config,
        projectRoot: project.root,
        roleInstructions: project.roleInstructions,
        evalCase,
        baseline: true,
        outputRoot,
        costTracker
      };
      const evalOutputDir = join(outputRoot, evalCase.id);
      const track = trackForEval(project.config, evalCase.eval_type);
      const judgeArtifact = await inspectJudgeArtifact(evalOutputDir, evalCase, track);
      if (judgeArtifact.status === "invalid" || judgeArtifact.status === "incomplete") {
        throw new Error(`Cannot resume baseline judge for eval "${evalCase.id}": ${judgeArtifact.reason}`);
      }
      if (judgeArtifact.status === "complete") {
        const recovered = await applyVerifier(verifyOptionsForEval(request), judgeArtifact.value.score);
        await persistEvalScore(outputRoot, index, recovered);
        return recovered;
      }

      const producerArtifact = await inspectProducerArtifact(evalOutputDir, evalCase.id);
      if (producerArtifact.status === "invalid") {
        throw new Error(`Cannot resume baseline producer for eval "${evalCase.id}": ${producerArtifact.reason}`);
      }
      if (!agent) {
        throw new Error("No eval agent was provided to resume the incomplete baseline run");
      }
      if (
        producerArtifact.status === "incomplete" ||
        (producerArtifact.status === "absent" && (await pathExists(evalOutputDir)))
      ) {
        await archiveIncompleteArtifact(
          project.root,
          evalOutputDir,
          `baseline-${run > 1 ? `run-${run}-` : ""}${evalCase.id}-producer`
        );
      }
      const score =
        producerArtifact.status === "complete"
          ? await judgeEval(request, agent, producerArtifact.value.outputFiles)
          : await runEval(request, agent);
      await persistEvalScore(outputRoot, index, score);
      return score;
    }
  );
  if (remaining > 0) {
    emit({ type: "baseline-generated", scores: scores.length });
  }
  return scores;
}

async function runResearchIterations(
  project: ProjectInputs,
  baselineScores: EvalScore[],
  baseline: RunSummary,
  options: OrchestrateOptions,
  { seedSkillDir, guidanceSkillDir }: ResearchSkills,
  emit: (event: RunEvent) => void,
  costTracker: ModelRunCostTracker
): Promise<{ iterations: IterationResult[]; bestIteration?: IterationResult }> {
  const agent = options.agent;
  const layout = projectLayout(project.root);
  const guidanceLedgerPath = guidanceSkillDir ? layout.guidanceLedgerPath : undefined;
  await checkRunManifest(
    layoutManifestPath(project, "research"),
    { kind: "research", project, seedSkillDir, guidanceSkillDir },
    emit,
    { resume: options.resume ?? false }
  );
  const iterations: IterationResult[] = [];
  let previousSkillDir = resolveInitialResearchSkillDir(project, seedSkillDir);
  // With test evals, the researcher works from the train evals alone. These three values and `researcherProject`
  // are its whole view of the evals and their scores, so a test eval must never reach any of them.
  const split = evalSplit(project.evals);
  const researcherScores = (scores: EvalScore[]): EvalScore[] =>
    split ? onlySet(scores, split, "train", (score) => score.eval_id) : scores;
  const researcherProject: ProjectInputs = split
    ? { ...project, evals: { evals: onlySet(project.evals.evals, split, "train", (evalCase) => evalCase.id) } }
    : project;
  const researcherBaselineScores = researcherScores(baselineScores);
  let previousScores = researcherBaselineScores;
  let previousAggregate: AggregateReport = baseline.splits?.train.summary ?? baseline.summary;
  const margin = noiseMargin(project.config);
  let bestIteration: IterationResult | undefined;
  let bestScore: number | undefined;
  let reachedTarget = false;

  for (let iteration = 1; iteration <= project.config.max_iterations; iteration++) {
    const iterationDir = layout.iterationDir(iteration);
    const candidateSkillDir = layout.iterationSkillDir(iteration);
    await mkdir(iterationDir, { recursive: true });
    emit({ type: "iteration-started", iteration, previousSkillDir, candidateSkillDir });

    if (options.resume) {
      const researchArtifact = await inspectResearchArtifact(candidateSkillDir, iteration);
      if (researchArtifact.status === "invalid") {
        throw new Error(`Cannot resume iteration ${iteration} research: ${researchArtifact.reason}`);
      }
      if (researchArtifact.status === "complete") {
        emit({ type: "iteration-research-resumed", iteration, candidateSkillDir });
      } else {
        await assertNoIterationEvaluationArtifacts(iterationDir, iteration);
        await assertNoFutureIterationArtifacts(project.root, iteration);
        if (!options.researcher) {
          throw new Error("No skill researcher was provided to resume the incomplete research run");
        }
        if (researchArtifact.status === "incomplete") {
          await archiveIncompleteArtifact(project.root, candidateSkillDir, `iteration-${iteration}-research`);
        }
        if (iteration === 1) {
          previousSkillDir = await prepareInitialResearchSkillDir(project, seedSkillDir);
        }
        await improveSkill(options.researcher, {
          project: researcherProject,
          ...(split && { heldOutEvals: split.test.length }),
          iteration,
          previousSkillDir,
          candidateSkillDir,
          guidanceSkillDir,
          guidanceLedgerPath,
          baselineScores: researcherBaselineScores,
          previousScores,
          previousAggregate,
          costTracker
        });
        emit({ type: "iteration-generated", iteration, candidateSkillDir });
      }
    } else {
      if (!options.researcher) {
        throw new Error("No skill researcher was provided to run research iterations");
      }
      if (iteration === 1) {
        previousSkillDir = await prepareInitialResearchSkillDir(project, seedSkillDir);
      }
      await improveSkill(options.researcher, {
        project: researcherProject,
        ...(split && { heldOutEvals: split.test.length }),
        iteration,
        previousSkillDir,
        candidateSkillDir,
        guidanceSkillDir,
        guidanceLedgerPath,
        baselineScores: researcherBaselineScores,
        previousScores,
        previousAggregate,
        costTracker
      });
      emit({ type: "iteration-generated", iteration, candidateSkillDir });
    }

    if (costTracker.isBudgetReached()) {
      emitBudgetReached(emit, costTracker, iterations.length);
      break;
    }

    if (options.resume) {
      await assertNoExtraRepeatRuns(
        project,
        iterationDir,
        "Remove the extra run directories, or start a new run with --with-cleanup."
      );
    }
    const runs = await scoreRuns(project, (run) =>
      options.resume
        ? resumeIterationScores(project, iteration, iterationDir, candidateSkillDir, agent, emit, costTracker, run)
        : runFreshIterationScores(
            project,
            iteration,
            iterationDir,
            candidateSkillDir,
            requireEvalAgent(agent, "run research iterations"),
            emit,
            costTracker,
            run
          )
    );
    // Run 1 supplies the judge feedback for the next research step. Comparisons use the mean across every run.
    const scores = runs[0];
    const candidate = summarizeRuns(project.config, runs, split);
    const aggregate = candidate.summary;
    const summaryPath = layout.iterationSummaryPath(iteration);
    if (options.resume) {
      const summary = await inspectSummaryArtifact(summaryPath, aggregate);
      if (summary.status === "invalid") {
        throw new Error(`Cannot resume iteration ${iteration} summary: ${summary.reason}`);
      }
      if (summary.status === "absent") {
        await persistAggregate(summaryPath, aggregate);
        emit({ type: "iteration-summary-rebuilt", iteration });
      }
    } else {
      await persistAggregate(summaryPath, aggregate);
    }
    // An iteration that made any eval worse than the baseline is not an improvement, whatever its aggregate.
    // With test evals, the train score and the test score must each rise as well.
    const decision = decideIteration(baseline, candidate, margin);
    const { accepted, regressions } = decision;
    const result: IterationResult = {
      iteration,
      skillDir: candidateSkillDir,
      scores,
      aggregate,
      stats: candidate.stats,
      regressions,
      ...(candidate.splits && { splits: candidate.splits }),
      ...(decision.rejection && { rejection: decision.rejection }),
      ...(decision.notAhead && { notAhead: decision.notAhead })
    };
    iterations.push(result);
    emit({ type: "iteration-scored", iteration, scores: scores.length, aggregate, stats: candidate.stats });
    if (baseline.splits && candidate.splits && decision.notAhead) {
      emit({
        type: "iteration-rejected-by-split",
        iteration,
        reason: `${decision.notAhead}-not-ahead`,
        train: {
          baseline: baseline.splits.train.stats.overall.mean,
          candidate: candidate.splits.train.stats.overall.mean
        },
        test: {
          baseline: baseline.splits.test.stats.overall.mean,
          candidate: candidate.splits.test.stats.overall.mean
        },
        noiseMargin: margin
      });
    }

    // `decision.score` is the test score when the project has test evals, and the overall score otherwise.
    if (accepted && replacesBest(decision.score, bestScore, margin, project.config.target_score)) {
      bestIteration = result;
      bestScore = decision.score;
    }
    if (decision.score >= project.config.target_score) {
      const scoreSet = candidate.splits ? ({ scoreSet: "test" } as const) : {};
      if (regressions.length > 0) {
        emit({
          type: "target-score-blocked-by-regression",
          iteration,
          normalizedScore: decision.score,
          targetScore: project.config.target_score,
          ...scoreSet,
          regressions
        });
      } else if (!accepted) {
        // Stopping here would end the run on a skill that is not measurably better than no skill.
        // With test evals, `iteration-rejected-by-split` above has already said which score did not rise.
        if (!decision.notAhead) {
          emit({
            type: "target-score-within-noise-of-baseline",
            iteration,
            normalizedScore: decision.score,
            targetScore: project.config.target_score,
            baselineScore: baseline.stats.overall.mean,
            noiseMargin: margin
          });
        }
      } else {
        emit({
          type: "target-score-reached",
          iteration,
          normalizedScore: decision.score,
          targetScore: project.config.target_score,
          ...scoreSet
        });
        reachedTarget = true;
        break;
      }
    }

    if (costTracker.isBudgetReached()) {
      emitBudgetReached(emit, costTracker, iterations.length);
      break;
    }

    previousSkillDir = candidateSkillDir;
    previousScores = researcherScores(scores);
    previousAggregate = candidate.splits?.train.summary ?? aggregate;
  }

  if (!reachedTarget && iterations.length === project.config.max_iterations) {
    emit({
      type: "max-iterations-reached",
      completedIterations: iterations.length,
      maxIterations: project.config.max_iterations
    });
  }

  return { iterations, bestIteration };
}

function layoutManifestPath(project: ProjectInputs, kind: RunManifestKind): string {
  const layout = projectLayout(project.root);
  return kind === "baseline" ? layout.baselineManifestPath : layout.researchManifestPath;
}

/** Records or verifies the fingerprints of a run's inputs before that run makes any model call. */
async function checkRunManifest(
  path: string,
  sources: RunManifestSources,
  emit: (event: RunEvent) => void,
  options: { resume: boolean; replaceExisting?: boolean }
): Promise<void> {
  const status = await ensureRunManifest(path, sources, options);
  emit({ type: "run-manifest-checked", kind: sources.kind, status, path });
}

async function improveSkill(researcher: SkillResearcher, request: SkillResearchRequest): Promise<void> {
  await researcher.improve(request);
  await assertExists(
    request.candidateSkillDir,
    `Researcher did not create candidate skill directory for iteration ${request.iteration}`
  );
}

async function runFreshIterationScores(
  project: ProjectInputs,
  iteration: number,
  iterationDir: string,
  candidateSkillDir: string,
  agent: EvalAgent,
  emit: (event: RunEvent) => void,
  costTracker: ModelRunCostTracker,
  run: number
): Promise<EvalScore[]> {
  const scoreDir = repeatRunScoreDir(iterationDir, run);
  const outputRoot = repeatRunOutputRoot(iterationDir, run);
  return runWithConcurrency(project.evals.evals, project.config.max_concurrency, async (evalCase, index) => {
    emit({
      type: "eval-started",
      phase: "iteration",
      iteration,
      ...runField(project, run),
      evalId: evalCase.id,
      index: index + 1,
      total: project.evals.evals.length
    });
    const score = await runEval(
      {
        config: project.config,
        projectRoot: project.root,
        roleInstructions: project.roleInstructions,
        evalCase,
        baseline: false,
        targetSkillDir: candidateSkillDir,
        outputRoot,
        costTracker
      },
      agent
    );
    await persistEvalScore(scoreDir, index, score);
    emit({
      type: "eval-completed",
      phase: "iteration",
      iteration,
      ...runField(project, run),
      evalId: evalCase.id,
      index: index + 1,
      total: project.evals.evals.length,
      outputDir: join(outputRoot, evalCase.id)
    });
    return score;
  });
}

async function resumeIterationScores(
  project: ProjectInputs,
  iteration: number,
  iterationDir: string,
  candidateSkillDir: string,
  agent: EvalAgent | undefined,
  emit: (event: RunEvent) => void,
  costTracker: ModelRunCostTracker,
  run: number
): Promise<EvalScore[]> {
  const scoreDir = repeatRunScoreDir(iterationDir, run);
  await assertNoUnexpectedScores(scoreDir, project.evals.evals.length);
  const outputRoot = repeatRunOutputRoot(iterationDir, run);
  const existing = await inspectConfiguredScores(project, scoreDir, outputRoot);

  return runWithConcurrency(project.evals.evals, project.config.max_concurrency, async (evalCase, index) => {
    const reused = existing[index];
    if (reused) {
      emit({ type: "eval-score-resumed", iteration, evalId: evalCase.id });
      return reused;
    }

    const evalOutputDir = join(outputRoot, evalCase.id);
    const track = trackForEval(project.config, evalCase.eval_type);
    const judgeArtifact = await inspectJudgeArtifact(evalOutputDir, evalCase, track);
    if (judgeArtifact.status === "invalid" || judgeArtifact.status === "incomplete") {
      throw new Error(`Cannot resume iteration ${iteration} judge for eval "${evalCase.id}": ${judgeArtifact.reason}`);
    }
    if (judgeArtifact.status === "complete") {
      emit({ type: "eval-judge-resumed", iteration, evalId: evalCase.id });
      const recovered = await applyVerifier(
        verifyOptionsForEval({ config: project.config, projectRoot: project.root, evalCase, outputRoot }),
        judgeArtifact.value.score
      );
      await persistEvalScore(scoreDir, index, recovered);
      return recovered;
    }

    const producerArtifact = await inspectProducerArtifact(evalOutputDir, evalCase.id);
    if (producerArtifact.status === "invalid") {
      throw new Error(
        `Cannot resume iteration ${iteration} producer for eval "${evalCase.id}": ${producerArtifact.reason}`
      );
    }
    if (!agent) {
      throw new Error("No eval agent was provided to resume the incomplete research run");
    }
    if (
      producerArtifact.status === "incomplete" ||
      (producerArtifact.status === "absent" && (await pathExists(evalOutputDir)))
    ) {
      await archiveIncompleteArtifact(
        project.root,
        evalOutputDir,
        `iteration-${iteration}-${run > 1 ? `run-${run}-` : ""}${evalCase.id}-producer`
      );
    }

    const request = {
      config: project.config,
      projectRoot: project.root,
      roleInstructions: project.roleInstructions,
      evalCase,
      baseline: false,
      targetSkillDir: candidateSkillDir,
      outputRoot,
      costTracker
    };
    const score =
      producerArtifact.status === "complete"
        ? await judgeEval(request, agent, producerArtifact.value.outputFiles)
        : await runEval(request, agent);
    if (producerArtifact.status === "complete") {
      emit({ type: "eval-producer-resumed", iteration, evalId: evalCase.id });
    }
    await persistEvalScore(scoreDir, index, score);
    return score;
  });
}

async function inspectConfiguredScores(
  project: ProjectInputs,
  directory: string,
  outputRoot: string
): Promise<Array<EvalScore | undefined>> {
  return Promise.all(
    project.evals.evals.map(async (evalCase, index) => {
      const artifact = await inspectScoreArtifact({
        directory,
        index,
        evalCase,
        track: trackForEval(project.config, evalCase.eval_type)
      });
      if (artifact.status === "invalid") {
        throw new Error(`Cannot resume score ${index} for eval "${evalCase.id}": ${artifact.reason}`);
      }
      if (artifact.status !== "complete") {
        return undefined;
      }

      const judgeArtifact = await inspectJudgeArtifact(
        join(outputRoot, evalCase.id),
        evalCase,
        trackForEval(project.config, evalCase.eval_type)
      );
      if (judgeArtifact.status === "invalid" || judgeArtifact.status === "incomplete") {
        throw new Error(`Cannot reconcile score ${index} for eval "${evalCase.id}": ${judgeArtifact.reason}`);
      }
      if (judgeArtifact.status === "complete") {
        // A persisted score is the judge transcript's score with the persisted verifier verdict applied.
        // `reuse-only` reads that verdict and never starts the verifier.
        const expected = await applyVerifier(
          {
            ...verifyOptionsForEval({ config: project.config, projectRoot: project.root, evalCase, outputRoot }),
            mode: "reuse-only"
          },
          judgeArtifact.value.score
        );
        if (differsOnlyInVerifierDetail(artifact.value, expected)) {
          throw staleVerifierDetailOnResume(artifact.value, index);
        }
        if (!isDeepStrictEqual(artifact.value, expected)) {
          throw new Error(
            `Cannot resume score ${index} for eval "${evalCase.id}": persisted score does not match judge transcript` +
              (project.config.verifier ? " and verifier verdict" : "")
          );
        }
      } else if (project.config.verifier) {
        // No judge transcript (a custom agent writes none). The verdict must still match the producer output on disk.
        const mismatch = await verifierVerdictMismatch(project, evalCase, outputRoot, artifact.value);
        if (mismatch === "no-verdict") {
          throw new Error(
            `Cannot resume score ${index} for eval "${evalCase.id}": a verifier is configured, but the persisted score records no verifier verdict`
          );
        }
        if (mismatch === "stale-detail") {
          throw staleVerifierDetailOnResume(artifact.value, index);
        }
        if (mismatch === "differs") {
          throw new Error(
            `Cannot resume score ${index} for eval "${evalCase.id}": persisted score does not match the verifier verdict`
          );
        }
      }
      return artifact.value;
    })
  );
}

/**
 * Checks a stored score against the verifier verdict on disk when there is no
 * judge transcript to rebuild the score from. The score records the judge's
 * total, and that total with the stored verdict applied must give the stored
 * score. `reuse-only` reads the verdict and never starts the verifier.
 *
 * Returns how the score fails, or undefined when it matches. Throws when the
 * verdict itself cannot be used, for example when its file is missing.
 */
async function verifierVerdictMismatch(
  project: ProjectInputs,
  evalCase: EvalCase,
  outputRoot: string,
  stored: EvalScore
): Promise<"no-verdict" | "stale-detail" | "differs" | undefined> {
  const judgeTotal = stored.verification?.judge_total_score;
  if (judgeTotal === undefined) return "no-verdict";
  const expected = await applyVerifier(
    {
      ...verifyOptionsForEval({ config: project.config, projectRoot: project.root, evalCase, outputRoot }),
      mode: "reuse-only"
    },
    { ...stored, total_score: judgeTotal }
  );
  if (differsOnlyInVerifierDetail(stored, expected)) return "stale-detail";
  return isDeepStrictEqual(stored, expected) ? undefined : "differs";
}

/**
 * A score written by a harness version that always copied verifier output into
 * `verification.detail` differs from today's score only in that text. Reusing
 * it would hand that output to the researcher, so callers say what happened
 * instead of reporting a generic mismatch.
 */
function differsOnlyInVerifierDetail(stored: EvalScore, expected: EvalScore): boolean {
  if (stored.verification?.detail === expected.verification?.detail) {
    return false;
  }
  const withoutDetail = (score: EvalScore) => ({
    ...score,
    verification: score.verification && { ...score.verification, detail: undefined }
  });
  return isDeepStrictEqual(withoutDetail(stored), withoutDetail(expected));
}

const STALE_VERIFIER_DETAIL =
  "its verification.detail was written under a different verifier.show_output_to_researcher setting, " +
  "or by a harness version that always included verifier output";

function staleVerifierDetailOnResume(stored: EvalScore, index: number): Error {
  return new Error(
    `Cannot resume score ${index} for eval "${stored.eval_id}": ${STALE_VERIFIER_DETAIL}. ` +
      "Start a fresh run so the researcher sees only what the current setting allows."
  );
}

function requireEvalAgent(agent: EvalAgent | undefined, action: string): EvalAgent {
  if (!agent) {
    throw new Error(`No eval agent was provided to ${action}`);
  }
  return agent;
}

async function assertNoUnexpectedScores(directory: string, expectedCount: number): Promise<void> {
  const unexpected = await findUnexpectedScoreFiles(directory, expectedCount);
  if (unexpected.length > 0) {
    throw new Error(
      `Cannot resume because unexpected positional score artifacts were found in ${directory}: ${unexpected.join(", ")}`
    );
  }
}

async function assertNoIterationEvaluationArtifacts(iterationDir: string, iteration: number): Promise<void> {
  let entries: string[];
  try {
    entries = await readdir(iterationDir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return;
    }
    throw error;
  }

  const conflicts = entries.filter(
    (entry) =>
      /^scores-\d+\.json$/.test(entry) ||
      entry === "summary.json" ||
      entry === "outputs" ||
      entry === REPEAT_RUNS_DIRECTORY
  );
  if (conflicts.length > 0) {
    throw new Error(
      `Cannot resume iteration ${iteration}: evaluation artifacts exist without completed research: ${conflicts.join(", ")}`
    );
  }
}

async function assertNoFutureIterationArtifacts(projectRoot: string, currentIteration: number): Promise<void> {
  const iterationsDir = projectLayout(projectRoot).iterationsDir;
  let entries: string[];
  try {
    entries = await readdir(iterationsDir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return;
    }
    throw error;
  }
  const future = entries
    .filter((entry) => /^\d+$/.test(entry) && Number(entry) > currentIteration)
    .sort((left, right) => Number(left) - Number(right));
  if (future.length > 0) {
    throw new Error(
      `Cannot resume iteration ${currentIteration}: later iteration artifacts already exist: ${future.join(", ")}`
    );
  }
}

async function archiveIncompleteArtifact(projectRoot: string, source: string, label: string): Promise<void> {
  if (!(await pathExists(source))) {
    return;
  }
  const backupRoot = projectLayout(projectRoot).resumeBackupsDir;
  await mkdir(backupRoot, { recursive: true });
  let destination = join(backupRoot, label);
  let suffix = 2;
  while (await pathExists(destination)) {
    destination = join(backupRoot, `${label}-${suffix++}`);
  }
  await rename(source, destination);
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return false;
    }
    throw error;
  }
}

function createEventSink(events: RunEvent[], onEvent: OrchestrateOptions["onEvent"]): (event: RunEvent) => void {
  return (event) => {
    events.push(event);
    onEvent?.(event);
  };
}

async function finishRun(
  project: ProjectInputs,
  emit: (event: RunEvent) => void,
  events: RunEvent[],
  costTracker: ModelRunCostTracker,
  result: Omit<OrchestratorResult, "cost" | "events">
): Promise<OrchestratorResult> {
  const cost = costTracker.summary();
  await persistCostSummary(project.root, cost);
  return { ...result, cost, events };
}

function emitBudgetReached(
  emit: (event: RunEvent) => void,
  costTracker: ModelRunCostTracker,
  completedIterations: number
): void {
  if (costTracker.budgetUsd === undefined || costTracker.actualCostUsd === undefined) {
    return;
  }
  emit({
    type: "budget-reached",
    budgetUsd: costTracker.budgetUsd,
    actualCostUsd: costTracker.actualCostUsd,
    completedIterations
  });
}

interface ResearchSkills {
  seedSkillDir: string;
  guidanceSkillDir: string | undefined;
}

/**
 * Finds and checks the skills a research run starts from. The seed is checked
 * for symbolic links only when it becomes the first candidate snapshot: with
 * `research_start: "empty"` the first candidate starts from an empty directory.
 */
async function resolveResearchSkills(
  project: ProjectInputs,
  options: Pick<OrchestrateOptions, "seedSkillDir" | "guidanceSkillDir">
): Promise<ResearchSkills> {
  const seedSkillDir = await resolveSeedSkillDir(project, options.seedSkillDir);
  if ((project.config.research_start ?? "seed") !== "empty") {
    await assertNoSymlinksInSkill(seedSkillDir);
  }
  const guidanceSkillDir = await resolveGuidanceSkillDir(project, options.guidanceSkillDir, seedSkillDir);
  return { seedSkillDir, guidanceSkillDir };
}

async function resolveSeedSkillDir(project: ProjectInputs, seedSkillDir?: string): Promise<string> {
  const configured = seedSkillDir ?? project.config.origin_skill;
  if (!configured) {
    throw new Error("No seed skill directory was provided. Set origin_skill in config.json or pass seedSkillDir.");
  }
  const resolved = seedSkillDir ? resolve(seedSkillDir) : resolveProjectConfigPath(project, configured);
  await assertDirectory(resolved, "Seed skill directory");
  return resolved;
}

async function resolveGuidanceSkillDir(
  project: ProjectInputs,
  guidanceSkillDir: string | undefined,
  seedSkillDir: string
): Promise<string | undefined> {
  const resolved = resolveConfiguredGuidanceSkillDir(project, guidanceSkillDir, seedSkillDir);
  if (!resolved) {
    return undefined;
  }
  await assertDirectory(resolved, "Guidance skill directory");
  return resolved;
}

function resolveConfiguredGuidanceSkillDir(
  project: ProjectInputs,
  guidanceSkillDir: string | undefined,
  seedSkillDir: string
): string | undefined {
  if (guidanceSkillDir) {
    return resolve(guidanceSkillDir);
  }
  if (project.config.guidance_skill) {
    return resolveProjectConfigPath(project, project.config.guidance_skill);
  }
  return project.config.research_start === "empty" ? seedSkillDir : undefined;
}

function resolveInitialResearchSkillDir(project: ProjectInputs, seedSkillDir: string): string {
  if ((project.config.research_start ?? "seed") !== "empty") {
    return seedSkillDir;
  }

  return resolve(project.root, "workspace", "empty-skill");
}

async function prepareInitialResearchSkillDir(project: ProjectInputs, seedSkillDir: string): Promise<string> {
  const initialSkillDir = resolveInitialResearchSkillDir(project, seedSkillDir);
  if ((project.config.research_start ?? "seed") !== "empty") {
    return initialSkillDir;
  }

  const emptySkillDir = initialSkillDir;
  await rm(emptySkillDir, { recursive: true, force: true });
  await mkdir(emptySkillDir, { recursive: true });
  return emptySkillDir;
}

function resolveProjectConfigPath(project: ProjectInputs, path: string): string {
  return isAbsolute(path) ? path : resolve(project.root, path);
}

/**
 * `stat` follows links, so a link to a directory passes. A regular file fails
 * here instead of later, when the harness tries to list it as a directory.
 */
async function assertDirectory(path: string, name: string): Promise<void> {
  let metadata;
  try {
    metadata = await stat(path);
  } catch (error) {
    throw new Error(`${name} was not found: ${path}`, { cause: error });
  }
  if (!metadata.isDirectory()) {
    throw new Error(`${name} is not a directory: ${path}`);
  }
}

async function assertExists(path: string, message: string): Promise<void> {
  try {
    await stat(path);
  } catch (error) {
    throw new Error(message, { cause: error });
  }
}

export async function persistEvalScore(dir: string, index: number, score: EvalScore): Promise<void> {
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, `scores-${index}.json`), `${JSON.stringify(score, null, 2)}\n`, {
    flag: "wx"
  });
}

/**
 * Importing a baseline requires `summary.json`, so a generated baseline must
 * write one. A resumed baseline that already completed keeps its summary.
 */
async function persistGeneratedBaselineSummary(baselineDir: string, aggregate: PhaseSummary): Promise<void> {
  await mkdir(baselineDir, { recursive: true });
  try {
    await persistAggregate(join(baselineDir, BASELINE_SUMMARY_FILE), aggregate);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
}

export async function persistAggregate(path: string, aggregate: PhaseSummary): Promise<void> {
  await writeFile(path, `${JSON.stringify(aggregate, null, 2)}\n`, { flag: "wx" });
}

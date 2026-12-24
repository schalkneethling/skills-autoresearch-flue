#!/usr/bin/env node
import { basename, resolve } from "node:path";
import { parseArgs } from "node:util";
import { formatEvent } from "./cli.js";
import { calibrateNoise } from "./calibration.js";
import { runDeterminizationReport } from "./determinization/run.js";
import { FlueDeterminizationTransport } from "./determinization/transport.js";
import { evaluateSkill } from "./evaluation.js";
import { FlueEvalAgent, runFlueAutoresearch, type FlueWorkflowResult } from "./flue-harness.js";
import { withFlueRoleRuntime } from "./flue-runtime.js";
import { orchestrateBaseline, type OrchestratorResult, type RunEvent } from "./orchestrator.js";
import { createRunLog } from "./run-log.js";
import { normalizeRunOptions, parseBudgetUsd } from "./run-options.js";
import { readPackageVersion } from "./package-resources.js";
import { splitEvals, type SplitEvalsResult } from "./split-command.js";

export type RunnerMode = "baseline" | "calibrate" | "evaluate" | "smoke" | "research" | "determinize" | "split";

type RunnerWorkflow = "autoresearch" | "calibrate" | "evaluate" | "determinize" | "split";

export type RunnerOptions = {
  verbose: boolean;
  writeRunLog: boolean;
  payload: Record<string, unknown>;
  workflow?: Exclude<RunnerWorkflow, "autoresearch">;
  help?: boolean;
  version?: boolean;
};

export interface FlueRunnerDependencies {
  withRuntime?: typeof withFlueRoleRuntime;
}

function usage(): string {
  return [
    "Usage:",
    "  skills-autoresearch-flue baseline [options]",
    "  skills-autoresearch-flue calibrate [options]",
    "  skills-autoresearch-flue evaluate [options]",
    "  skills-autoresearch-flue smoke [options]",
    "  skills-autoresearch-flue research [options]",
    "  skills-autoresearch-flue determinize [options]",
    "  skills-autoresearch-flue split [options]",
    "  skills-autoresearch-flue --payload <json> [options]",
    "",
    "Commands:",
    "  baseline     Generate workspace/baseline with model calls, then stop before research.",
    "  calibrate    Measure scoring noise into workspace/calibration and suggest a noise_margin.",
    "  evaluate     Score one skill unchanged into workspace/evaluations/<label>. No researcher runs.",
    "  smoke        Import and validate workspace/baseline without calling a model.",
    "  research     Import workspace/baseline, then run research iterations.",
    "  determinize  Write a read-only determinization report.",
    "  split        Choose test evals at random and mark them in evals/eval-cases.json. No model runs.",
    "",
    "Config-driven options:",
    "  --project <dir>         Project root. Defaults to current directory.",
    "  --seed-skill <dir>      Override config.json origin_skill for this run.",
    "  --guidance-skill <dir>  Override config.json guidance_skill for this run.",
    "  --skill <dir>           Explicit skill directory for evaluate or determinize.",
    "  --label <name>          Evaluation directory name. Defaults to the skill directory name.",
    "  --runs <count>          Calibration runs per eval, from 2 to 20. Defaults to 3.",
    "  --test-fraction <n>     Share of the evals split holds out, above 0 and below 1. Defaults to one third.",
    "  --seed <integer>        Seed for split, to choose the same split again. Defaults to a random seed.",
    "  --replace               Let split choose again when the project already has test evals.",
    "  --context-root <dir>    Optional external read-only context for determinize.",
    "  --catalog-root <dir>    Override the bundled deterministic-asset catalog root.",
    "  --output <dir>          Determinization artifact root.",
    "  --session <name>        Override the derived project-mode session name.",
    "  --resume                Resume validated artifacts from an interrupted baseline or research run.",
    "  --with-cleanup          Remove generated research artifacts before a fresh run.",
    "  --force-research        Research even when the baseline reaches target_score.",
    "  --budget-usd <amount>   Override config.json budget_usd for this run.",
    "",
    "General options:",
    "  --payload <json>        Advanced: pass a complete Flue payload directly.",
    "  --verbose               Print debug events and the structured result.",
    "  --no-run-log            Do not write the local event and result log.",
    "  --version               Show the installed package version.",
    "  -h, --help              Show this help."
  ].join("\n");
}

export async function runFlueCommand(
  argv = process.argv.slice(2),
  dependencies: FlueRunnerDependencies = {}
): Promise<number> {
  const options = parseRunnerArgs(argv);
  if (options.version) {
    process.stdout.write(`${await readPackageVersion()}\n`);
    return 0;
  }
  if (options.help) {
    process.stdout.write(`${usage()}\n`);
    return 0;
  }
  const projectRoot = resolve(optionalString(options.payload, "projectRoot") ?? process.cwd());
  const sessionId = optionalString(options.payload, "sessionId") ?? "autoresearch";
  const runLog = options.writeRunLog ? createRunLog(projectRoot, sessionId) : undefined;
  const payload = {
    ...options.payload,
    projectRoot,
    verbose: options.verbose,
    writeRunLog: options.writeRunLog,
    ...(runLog ? { runLogPath: runLog.path } : {})
  };
  const workflow = options.workflow ?? "autoresearch";
  const runWithRuntime = dependencies.withRuntime ?? withFlueRoleRuntime;
  runLog?.append("run-start", { command: "skills-autoresearch-flue", workflow, payload, projectRoot, sessionId });
  if (runLog) {
    process.stderr.write(`Run log: ${runLog.path}\n`);
  }
  const modelCallPreview = formatFlueModelCallPreview(workflow);
  if (modelCallPreview) process.stderr.write(`${modelCallPreview}\n`);

  try {
    const result =
      workflow === "split"
        ? await runSplitPayload(payload)
        : workflow === "determinize"
          ? await runDeterminizePayload(payload, runWithRuntime)
          : workflow === "evaluate"
            ? await runEvaluatePayload(payload, options.verbose, runLog, runWithRuntime)
            : workflow === "calibrate"
              ? await runCalibratePayload(payload, options.verbose, runLog, runWithRuntime)
              : await runAutoresearchPayload(payload, options.verbose, runLog, runWithRuntime);
    runLog?.append("run-result", result);
    if (options.verbose) {
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    } else {
      const summary = formatQuietResult(JSON.stringify(result));
      if (summary) process.stdout.write(`${summary}\n`);
    }
    runLog?.append("run-end", { exitCode: 0 });
    return 0;
  } catch (error) {
    runLog?.append("run-error", { message: (error as Error).message, stack: (error as Error).stack });
    runLog?.append("run-end", { exitCode: 1 });
    throw error;
  } finally {
    runLog?.close();
  }
}

async function runAutoresearchPayload(
  payload: Record<string, unknown>,
  verbose: boolean,
  runLog: ReturnType<typeof createRunLog> | undefined,
  runWithRuntime: typeof withFlueRoleRuntime
): Promise<FlueWorkflowResult> {
  const runOptions = normalizeRunOptions({
    projectRoot: optionalString(payload, "projectRoot"),
    withBaseline: optionalBoolean(payload, "withBaseline"),
    runResearch: optionalBoolean(payload, "runResearch"),
    forceResearch: optionalBoolean(payload, "forceResearch"),
    resume: optionalBoolean(payload, "resume"),
    withCleanup: optionalBoolean(payload, "withCleanup"),
    seedSkillDir: optionalString(payload, "seedSkillDir"),
    guidanceSkillDir: optionalString(payload, "guidanceSkillDir"),
    budgetUsd: optionalNumber(payload, "budgetUsd")
  });
  const onEvent = (event: RunEvent) => writeRunEvent(event, verbose, runLog);

  if (runOptions.withBaseline && !runOptions.runResearch) {
    return toFlueWorkflowResult(
      await orchestrateBaseline({ ...runOptions, modelBacked: true, costSource: "provider-reported", onEvent }),
      optionalString(payload, "runLogPath")
    );
  }

  return runWithRuntime(async (dispatcher) => {
    const result = await runFlueAutoresearch({ dispatcher, ...runOptions, onEvent });
    return toFlueWorkflowResult(result, optionalString(payload, "runLogPath"));
  });
}

type FlueEvaluationResult = {
  label: string;
  evaluationDir: string;
  normalizedScore: number;
  runLogPath?: string;
  cost: FlueWorkflowResult["cost"];
  events: string[];
};

async function runEvaluatePayload(
  payload: Record<string, unknown>,
  verbose: boolean,
  runLog: ReturnType<typeof createRunLog> | undefined,
  runWithRuntime: typeof withFlueRoleRuntime
): Promise<FlueEvaluationResult> {
  const projectRoot = resolve(optionalString(payload, "projectRoot") ?? process.cwd());
  const skillDir = optionalString(payload, "skillDir");
  const label = optionalString(payload, "label");
  const budgetUsd = normalizeRunOptions({ budgetUsd: optionalNumber(payload, "budgetUsd") }).budgetUsd;
  const runLogPath = optionalString(payload, "runLogPath");
  return runWithRuntime(async (dispatcher) => {
    const result = await evaluateSkill({
      projectRoot,
      // Forward empty strings so evaluateSkill rejects them instead of scoring a default.
      ...(skillDir !== undefined && { skillDir }),
      ...(label !== undefined && { label }),
      ...(budgetUsd !== undefined && { budgetUsd }),
      costSource: "provider-reported",
      agent: new FlueEvalAgent(dispatcher),
      onEvent: (event) => writeRunEvent(event, verbose, runLog)
    });
    return {
      label: result.label,
      evaluationDir: result.evaluationDir,
      normalizedScore: result.aggregate.overall.normalizedScore,
      ...(runLogPath && { runLogPath }),
      cost: result.cost,
      events: result.events.map((event) => event.type)
    };
  });
}

type FlueCalibrationResult = {
  calibrationDir: string;
  gap: number;
  judgeGap: number;
  suggestedNoiseMargin: number;
  atCeiling: boolean;
  runLogPath?: string;
  cost: FlueWorkflowResult["cost"];
  events: string[];
};

async function runCalibratePayload(
  payload: Record<string, unknown>,
  verbose: boolean,
  runLog: ReturnType<typeof createRunLog> | undefined,
  runWithRuntime: typeof withFlueRoleRuntime
): Promise<FlueCalibrationResult> {
  const projectRoot = resolve(optionalString(payload, "projectRoot") ?? process.cwd());
  const runs = optionalNumber(payload, "runs");
  const budgetUsd = normalizeRunOptions({ budgetUsd: optionalNumber(payload, "budgetUsd") }).budgetUsd;
  const runLogPath = optionalString(payload, "runLogPath");
  return runWithRuntime(async (dispatcher) => {
    const result = await calibrateNoise({
      projectRoot,
      ...(runs !== undefined && { runs }),
      ...(budgetUsd !== undefined && { budgetUsd }),
      costSource: "provider-reported",
      agent: new FlueEvalAgent(dispatcher),
      onEvent: (event) => writeRunEvent(event, verbose, runLog)
    });
    return {
      calibrationDir: result.calibrationDir,
      gap: result.report.overall.gap,
      judgeGap: result.report.judge.gap,
      suggestedNoiseMargin: result.report.suggestedNoiseMargin,
      atCeiling: result.report.atCeiling,
      ...(runLogPath && { runLogPath }),
      cost: result.cost,
      events: result.events.map((event) => event.type)
    };
  });
}

type FlueSplitResult = SplitEvalsResult & { runLogPath?: string };

/** `split` only rewrites `evals/eval-cases.json`, so it needs no model runtime. */
async function runSplitPayload(payload: Record<string, unknown>): Promise<FlueSplitResult> {
  const testFraction = optionalNumber(payload, "testFraction");
  const seed = optionalNumber(payload, "seed");
  const replace = optionalBoolean(payload, "replace");
  const runLogPath = optionalString(payload, "runLogPath");
  const result = await splitEvals({
    projectRoot: resolve(optionalString(payload, "projectRoot") ?? process.cwd()),
    ...(testFraction !== undefined && { testFraction }),
    ...(seed !== undefined && { seed }),
    ...(replace !== undefined && { replace })
  });
  return { ...result, ...(runLogPath && { runLogPath }) };
}

async function runDeterminizePayload(payload: Record<string, unknown>, runWithRuntime: typeof withFlueRoleRuntime) {
  const rawModel = optionalString(payload, "model") ?? process.env.FLUE_MODEL;
  const modelOverride = parseDeterminizationModel(rawModel);
  const projectRoot = resolve(optionalString(payload, "projectRoot") ?? process.cwd());
  const skillDir = optionalString(payload, "skillDir");
  const contextRoot = optionalString(payload, "contextRoot");
  const catalogRoot = optionalString(payload, "catalogRoot");
  const outputRoot = optionalString(payload, "outputRoot");
  return runWithRuntime((dispatcher) =>
    runDeterminizationReport({
      projectRoot,
      transport: new FlueDeterminizationTransport(dispatcher),
      ...(modelOverride && { modelOverride }),
      ...(skillDir && { skillDir }),
      ...(contextRoot && { contextRoot }),
      ...(catalogRoot && { catalogRoot }),
      ...(outputRoot && { outputRoot })
    })
  );
}

function parseDeterminizationModel(model: string | undefined): { provider: "anthropic"; name: string } | undefined {
  if (model === undefined) return undefined;
  const match = /^anthropic\/([^/\s]+)$/u.exec(model);
  if (!match) throw new Error("Determinization model must use the format anthropic/<non-empty-model>");
  return { provider: "anthropic", name: match[1] };
}

function optionalString(payload: Record<string, unknown>, key: string): string | undefined {
  const value = payload[key];
  if (value === undefined) return undefined;
  if (typeof value !== "string") throw new Error(`${key} must be a string.`);
  return value;
}

function optionalBoolean(payload: Record<string, unknown>, key: string): boolean | undefined {
  const value = payload[key];
  if (value === undefined) return undefined;
  if (typeof value !== "boolean") throw new Error(`${key} must be a boolean.`);
  return value;
}

function optionalNumber(payload: Record<string, unknown>, key: string): number | undefined {
  const value = payload[key];
  if (value === undefined) return undefined;
  if (typeof value !== "number") throw new Error(`${key} must be a number.`);
  return value;
}

function toFlueWorkflowResult(result: OrchestratorResult, runLogPath?: string): FlueWorkflowResult {
  return {
    completedIterations: result.completedIterations,
    normalizedScore: result.aggregate.overall.normalizedScore,
    ...(result.aggregate.splits && {
      trainScore: result.aggregate.splits.train.normalizedScore,
      testScore: result.aggregate.splits.test.normalizedScore,
      overfitIterations: result.iterations
        .filter((iteration) => iteration.notAhead === "test")
        .map((iteration) => iteration.iteration)
    }),
    bestSkillDir: result.bestIteration?.skillDir,
    ...(runLogPath && { runLogPath }),
    cost: result.cost,
    events: result.events.map((event) => event.type)
  };
}

function writeRunEvent(event: RunEvent, verbose: boolean, runLog: ReturnType<typeof createRunLog> | undefined): void {
  runLog?.append("run-event", event);
  const formatted = formatEvent(event);
  if (formatted.level === "debug" && !verbose) return;
  const prefix = formatted.level === "warn" || formatted.level === "error" ? `${formatted.level}: ` : "";
  process.stderr.write(`${prefix}${formatted.message}\n`);
}

export function parseRunnerArgs(argv: string[]): RunnerOptions {
  const runnerArgv = argv[0] === "--" ? argv.slice(1) : argv;
  const { values, positionals } = parseArgs({
    args: runnerArgv,
    options: {
      verbose: { type: "boolean" },
      "no-run-log": { type: "boolean" },
      payload: { type: "string" },
      project: { type: "string" },
      "seed-skill": { type: "string" },
      "guidance-skill": { type: "string" },
      skill: { type: "string" },
      "context-root": { type: "string" },
      "catalog-root": { type: "string" },
      output: { type: "string" },
      session: { type: "string" },
      resume: { type: "boolean" },
      "with-cleanup": { type: "boolean" },
      "force-research": { type: "boolean" },
      "budget-usd": { type: "string" },
      label: { type: "string" },
      runs: { type: "string" },
      "test-fraction": { type: "string" },
      seed: { type: "string" },
      replace: { type: "boolean" },
      version: { type: "boolean" },
      help: { type: "boolean", short: "h" }
    },
    strict: true,
    allowPositionals: true
  });

  if (values.version) {
    if (runnerArgv.length !== 1 || runnerArgv[0] !== "--version") {
      throw new Error("--version must be used on its own.");
    }
    return {
      verbose: values.verbose ?? false,
      writeRunLog: !(values["no-run-log"] ?? false),
      payload: {},
      version: true
    };
  }

  if (values.help) {
    return {
      verbose: values.verbose ?? false,
      writeRunLog: !(values["no-run-log"] ?? false),
      payload: {},
      help: true
    };
  }

  const configOptionsUsed = [
    values.project,
    values["seed-skill"],
    values["guidance-skill"],
    values.skill,
    values["context-root"],
    values["catalog-root"],
    values.output,
    values.session,
    values.resume,
    values["with-cleanup"],
    values["force-research"],
    values["budget-usd"],
    values.label,
    values.runs,
    values["test-fraction"],
    values.seed,
    values.replace
  ].some((value) => value !== undefined);

  if (values.payload !== undefined) {
    if (positionals.length > 0 || configOptionsUsed) {
      throw new Error("Use either a config-driven command or --payload, not both.");
    }
    return {
      verbose: values.verbose ?? false,
      writeRunLog: !(values["no-run-log"] ?? false),
      payload: parsePayload(values.payload)
    };
  }

  if (positionals.length !== 1 || !isRunnerMode(positionals[0])) {
    throw new Error(
      "Choose a config-driven command: baseline, calibrate, evaluate, smoke, research, determinize, or split. " +
        "Use --help for usage."
    );
  }

  const mode = positionals[0];
  if (mode !== "evaluate" && values.label !== undefined) {
    throw new Error("--label applies only to evaluate.");
  }
  if (mode !== "calibrate" && values.runs !== undefined) {
    throw new Error("--runs applies only to calibrate.");
  }
  if (mode !== "split" && [values["test-fraction"], values.seed, values.replace].some((value) => value !== undefined)) {
    throw new Error("--test-fraction, --seed, and --replace apply only to split.");
  }
  if (
    mode === "split" &&
    [
      values["seed-skill"],
      values["guidance-skill"],
      values.skill,
      values["context-root"],
      values["catalog-root"],
      values.output,
      values.resume,
      values["with-cleanup"],
      values["force-research"],
      values["budget-usd"]
    ].some((value) => value !== undefined && value !== false)
  ) {
    throw new Error(
      "Split accepts only --project, --test-fraction, --seed, --replace, and the general options. " +
        "It rewrites evals/eval-cases.json and runs no model."
    );
  }
  if (mode === "calibrate") {
    if (
      [
        values["seed-skill"],
        values["guidance-skill"],
        values.resume,
        values["with-cleanup"],
        values["force-research"]
      ].some((value) => value !== undefined && value !== false)
    ) {
      throw new Error(
        "Calibrate does not accept research-only seed, guidance, resume, cleanup, or force options. " +
          "A calibration runs with no skill mounted."
      );
    }
    if (
      [values.skill, values["context-root"], values["catalog-root"], values.output].some((value) => value !== undefined)
    ) {
      throw new Error("Calibrate does not accept determinize-only skill, context, catalog, or output options.");
    }
  }
  if (mode === "evaluate") {
    if (
      [
        values["seed-skill"],
        values["guidance-skill"],
        values.resume,
        values["with-cleanup"],
        values["force-research"]
      ].some((value) => value !== undefined && value !== false)
    ) {
      throw new Error(
        "Evaluate does not accept research-only seed, guidance, resume, cleanup, or force options. " +
          "Pass the skill to score with --skill."
      );
    }
    if ([values["context-root"], values["catalog-root"], values.output].some((value) => value !== undefined)) {
      throw new Error("Evaluate does not accept determinize-only context, catalog, or output options.");
    }
  }
  if (mode === "baseline") {
    if (
      [values["seed-skill"], values["guidance-skill"], values["with-cleanup"], values["force-research"]].some(
        (value) => value !== undefined && value !== false
      )
    ) {
      throw new Error(
        "Baseline does not accept research-only seed, guidance, cleanup, or force options. " +
          "A baseline runs with no skill mounted."
      );
    }
    if (
      [values.skill, values["context-root"], values["catalog-root"], values.output].some((value) => value !== undefined)
    ) {
      throw new Error("Baseline does not accept determinize-only skill, context, catalog, or output options.");
    }
  }
  if (
    mode === "determinize" &&
    [
      values["seed-skill"],
      values["guidance-skill"],
      values.resume,
      values["with-cleanup"],
      values["force-research"],
      values["budget-usd"]
    ].some((value) => value !== undefined && value !== false)
  ) {
    throw new Error(
      "Determinize does not accept autoresearch-only seed, guidance, resume, cleanup, force, or budget options."
    );
  }
  return {
    verbose: values.verbose ?? false,
    writeRunLog: !(values["no-run-log"] ?? false),
    ...(mode === "determinize" || mode === "evaluate" || mode === "calibrate" || mode === "split"
      ? { workflow: mode }
      : {}),
    payload: buildConfigDrivenPayload(mode, {
      projectRoot: values.project,
      seedSkillDir: values["seed-skill"],
      guidanceSkillDir: values["guidance-skill"],
      skillDir: values.skill,
      contextRoot: values["context-root"],
      catalogRoot: values["catalog-root"],
      outputRoot: values.output,
      sessionId: values.session,
      label: values.label,
      runs: parseRuns(values.runs),
      testFraction: parseTestFraction(values["test-fraction"]),
      seed: parseSeed(values.seed),
      replace: values.replace,
      resume: values.resume,
      withCleanup: values["with-cleanup"],
      forceResearch: values["force-research"],
      budgetUsd: parseBudgetUsd(values["budget-usd"])
    })
  };
}

export function buildConfigDrivenPayload(
  mode: RunnerMode,
  options: {
    projectRoot?: string;
    seedSkillDir?: string;
    guidanceSkillDir?: string;
    skillDir?: string;
    contextRoot?: string;
    catalogRoot?: string;
    outputRoot?: string;
    sessionId?: string;
    label?: string;
    runs?: number;
    testFraction?: number;
    seed?: number;
    replace?: boolean;
    resume?: boolean;
    withCleanup?: boolean;
    forceResearch?: boolean;
    budgetUsd?: number;
  } = {}
): Record<string, unknown> {
  const projectRoot = resolve(options.projectRoot ?? process.cwd());
  return {
    projectRoot,
    ...(mode === "determinize" || mode === "evaluate" || mode === "calibrate" || mode === "split"
      ? {}
      : { withBaseline: mode !== "baseline", runResearch: mode === "research" }),
    sessionId: options.sessionId ?? `${basename(projectRoot)}-${mode}`,
    ...(options.seedSkillDir ? { seedSkillDir: options.seedSkillDir } : {}),
    ...(options.guidanceSkillDir ? { guidanceSkillDir: options.guidanceSkillDir } : {}),
    ...(options.skillDir !== undefined ? { skillDir: options.skillDir } : {}),
    ...(options.label !== undefined ? { label: options.label } : {}),
    ...(options.runs !== undefined ? { runs: options.runs } : {}),
    ...(options.testFraction !== undefined ? { testFraction: options.testFraction } : {}),
    ...(options.seed !== undefined ? { seed: options.seed } : {}),
    ...(options.replace ? { replace: true } : {}),
    ...(options.contextRoot ? { contextRoot: options.contextRoot } : {}),
    ...(options.catalogRoot ? { catalogRoot: options.catalogRoot } : {}),
    ...(options.outputRoot ? { outputRoot: options.outputRoot } : {}),
    ...(options.resume ? { resume: true } : {}),
    ...(options.withCleanup ? { withCleanup: true } : {}),
    ...(options.forceResearch ? { forceResearch: true } : {}),
    ...(options.budgetUsd === undefined ? {} : { budgetUsd: options.budgetUsd })
  };
}

const RUNNER_MODES: readonly string[] = [
  "baseline",
  "calibrate",
  "evaluate",
  "smoke",
  "research",
  "determinize",
  "split"
] satisfies RunnerMode[];

function isRunnerMode(value: string): value is RunnerMode {
  return RUNNER_MODES.includes(value);
}

/** `--runs` as a whole number. Its range is checked by the calibration, which owns the limits. */
function parseRuns(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  if (!/^[0-9]+$/u.test(value)) throw new Error(`--runs must be a whole number, got "${value}".`);
  return Number(value);
}

/** `--test-fraction` as a number. Its range is checked by the split, which owns the limits. */
function parseTestFraction(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  if (!/^[0-9]*\.?[0-9]+$/u.test(value)) throw new Error(`--test-fraction must be a number, got "${value}".`);
  return Number(value);
}

/** `--seed` as a whole number. Its range is checked by the split, which owns the limits. */
function parseSeed(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  if (!/^[0-9]+$/u.test(value)) throw new Error(`--seed must be a whole number, got "${value}".`);
  return Number(value);
}

function parsePayload(value: string): Record<string, unknown> {
  const payload = JSON.parse(value) as unknown;
  if (payload === null || Array.isArray(payload) || typeof payload !== "object") {
    throw new Error("--payload must be a JSON object.");
  }
  return payload as Record<string, unknown>;
}

export function formatFlueModelCallPreview(workflow: RunnerWorkflow): string | undefined {
  return workflow === "determinize" ? "Determinizer model call preview: 1 planned call(s)." : undefined;
}

type QuietDeterminizationResult = {
  paths: { report: string };
  opportunityCount?: number;
  recommendationCount?: number;
  cost?: { actualCalls?: number; costUsd?: number };
};

type QuietAutoresearchResult = Partial<FlueWorkflowResult>;

type QuietEvaluationResult = Partial<FlueEvaluationResult> & { evaluationDir: string };

type QuietCalibrationResult = Partial<FlueCalibrationResult> & { calibrationDir: string };

type QuietSplitResult = Partial<FlueSplitResult> & { evalCasesPath: string };

type QuietResult =
  | QuietAutoresearchResult
  | QuietDeterminizationResult
  | QuietEvaluationResult
  | QuietCalibrationResult
  | QuietSplitResult;

function isQuietSplitResult(result: QuietResult): result is QuietSplitResult {
  return "evalCasesPath" in result;
}

function isQuietCalibrationResult(result: QuietResult): result is QuietCalibrationResult {
  return "calibrationDir" in result;
}

function isQuietEvaluationResult(result: QuietResult): result is QuietEvaluationResult {
  return "evaluationDir" in result;
}

function isQuietDeterminizationResult(result: QuietResult): result is QuietDeterminizationResult {
  return "paths" in result;
}

export function formatQuietResult(output: string): string | undefined {
  const jsonStart = output.indexOf("{");
  if (jsonStart === -1) return undefined;
  try {
    const result = JSON.parse(output.slice(jsonStart)) as QuietResult;
    if (isQuietSplitResult(result)) {
      const count = (ids: string[] | undefined, set: string) =>
        ids === undefined ? `unknown ${set} evals` : `${ids.length} ${set} ${ids.length === 1 ? "eval" : "evals"}`;
      const untested = result.tracksWithoutTestEval?.length
        ? `; no test eval for ${result.tracksWithoutTestEval.join(", ")}, which has a single eval`
        : "";
      return (
        `Split complete: ${count(result.train, "train")}, ${count(result.test, "test")} ` +
        `(${result.test?.join(", ") ?? "unknown"}); seed ${result.seed ?? "unknown"}${untested}; ` +
        `wrote ${result.evalCasesPath}`
      );
    }
    if (isQuietCalibrationResult(result)) {
      const observedCost = result.cost?.actual?.costUsd;
      const measurement = result.atCeiling
        ? "every run scored the maximum, so noise was not measured"
        : `gap ${result.gap?.toFixed(3) ?? "unknown"}; ` +
          `judge gap ${result.judgeGap?.toFixed(3) ?? "unknown"}; ` +
          `suggested noise_margin ${result.suggestedNoiseMargin ?? "unknown"}`;
      return (
        `Calibration complete: ${measurement}; ` +
        `model calls ${result.cost?.actual?.totalCalls ?? "unknown"}` +
        (observedCost === undefined ? "" : `; observed cost $${observedCost.toFixed(4)}`) +
        `; results ${result.calibrationDir}`
      );
    }
    if (isQuietEvaluationResult(result)) {
      const observedCost = result.cost?.actual?.costUsd;
      return (
        `Evaluation complete: score ${result.normalizedScore?.toFixed(3) ?? "unknown"}; ` +
        `model calls ${result.cost?.actual?.totalCalls ?? "unknown"}` +
        (observedCost === undefined ? "" : `; observed cost $${observedCost.toFixed(4)}`) +
        `; results ${result.evaluationDir}`
      );
    }
    if (isQuietDeterminizationResult(result)) {
      const determinizationCost = result.cost;
      return (
        `Determinization report: ${result.paths.report}; opportunities ${result.opportunityCount ?? "unknown"}; ` +
        `deterministic assets ${result.recommendationCount ?? "unknown"}; model calls ${determinizationCost?.actualCalls ?? "unknown"}` +
        (determinizationCost?.costUsd === undefined ? "" : `; observed cost $${determinizationCost.costUsd.toFixed(4)}`)
      );
    }
    const sets =
      result.trainScore === undefined || result.testScore === undefined
        ? ""
        : ` (train ${result.trainScore.toFixed(3)}, test ${result.testScore.toFixed(3)})`;
    const score = `${result.normalizedScore?.toFixed(3) ?? "unknown"}${sets}`;
    const overfit = result.overfitIterations?.length
      ? `; train rose without a matching test gain in iteration ${result.overfitIterations.join(", ")}`
      : "";
    const iterations = `${result.completedIterations ?? "unknown"}${overfit}`;
    const calls = result.cost?.actual?.totalCalls ?? "unknown";
    return (
      `Run complete: score ${score}; iterations ${iterations}; model calls ${calls}` +
      (result.bestSkillDir ? `; best skill ${result.bestSkillDir}` : "")
    );
  } catch {
    return undefined;
  }
}

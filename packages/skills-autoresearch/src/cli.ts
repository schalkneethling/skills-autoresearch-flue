#!/usr/bin/env node
import { parseArgs } from "node:util";
import { FileScoreAgent, SnapshotResearcher } from "./adapters.js";
import { formatCallCounts } from "./cost.js";
import { createLogger, Logger, LogLevel } from "./logger.js";
import { AnthropicMessagesClient, anthropicClientLimits, ModelEvalAgent, ModelSkillResearcher } from "./model-agent.js";
import { loadProject } from "./project.js";
import { orchestrateBaseline, OrchestrateOptions, RunEvent } from "./orchestrator.js";
import type { SplitName } from "./eval-split.js";
import type { PhaseSummary, RunStats, SetNoise } from "./repeat-runs.js";
import { createRunLog } from "./run-log.js";
import { normalizeRunOptions, parseBudgetUsd, RunOptions } from "./run-options.js";
import { determinizationUsage, runDeterminizationCli } from "./determinization/cli.js";
import { readPackageVersion } from "./package-resources.js";

export interface CliOptions extends RunOptions {
  scoreDir?: string;
  modelClient?: "anthropic";
  budgetUsd?: number;
  json: boolean;
  verbose: boolean;
  writeRunLog: boolean;
  help: boolean;
}

function usage(): string {
  return [
    "Usage: skills-autoresearch [options]",
    "       skills-autoresearch determinize report [options]",
    "",
    "Options:",
    "  --project <dir>       Project root. Defaults to current directory.",
    "  --with-baseline       Import workspace/baseline instead of generating it.",
    "  --research            Run research iterations after baseline.",
    "  --force-research      Run research even when the baseline already reaches target_score.",
    "  --resume              Continue from validated baseline and iteration artifacts.",
    "  --with-cleanup        Remove generated research artifacts before starting a fresh run.",
    "  --seed-skill <dir>    Seed skill directory for research iterations.",
    "  --guidance-skill <dir> Reference skill directory for research iterations.",
    "  --score-dir <dir>     Directory of file-backed EvalScore JSON files.",
    "  --model-client <name> Use a model client. Supported: anthropic.",
    "  --budget-usd <amount> Stop before additional model calls once observed cost reaches this cap.",
    "  --verbose             Print debug-level run events.",
    "  --no-run-log          Do not write the complete local run log.",
    "  --json                Print the full orchestrator result as JSON.",
    "  --version             Show the installed package version.",
    "  -h, --help            Show this help.",
    "",
    "Determinization:",
    "  skills-autoresearch determinize report --help"
  ].join("\n");
}

export function parseCliArgs(argv: string[]): CliOptions {
  const parsed = parseArgs({
    args: argv,
    options: {
      project: { type: "string" },
      "with-baseline": { type: "boolean" },
      research: { type: "boolean" },
      "force-research": { type: "boolean" },
      resume: { type: "boolean" },
      "with-cleanup": { type: "boolean" },
      "seed-skill": { type: "string" },
      "guidance-skill": { type: "string" },
      "score-dir": { type: "string" },
      "model-client": { type: "string" },
      "budget-usd": { type: "string" },
      verbose: { type: "boolean" },
      "no-run-log": { type: "boolean" },
      json: { type: "boolean" },
      help: { type: "boolean", short: "h" }
    },
    strict: true,
    allowPositionals: false
  });

  if (parsed.values.help) {
    return {
      ...normalizeRunOptions({}),
      json: false,
      verbose: false,
      writeRunLog: true,
      help: true
    };
  }

  const options: CliOptions = {
    ...normalizeRunOptions({
      projectRoot: parsed.values.project,
      withBaseline: parsed.values["with-baseline"],
      runResearch: parsed.values.research,
      forceResearch: parsed.values["force-research"],
      resume: parsed.values.resume,
      withCleanup: parsed.values["with-cleanup"],
      seedSkillDir: parsed.values["seed-skill"],
      guidanceSkillDir: parsed.values["guidance-skill"],
      budgetUsd: parseBudgetUsd(parsed.values["budget-usd"])
    }),
    scoreDir: parsed.values["score-dir"],
    modelClient: parseModelClient(parsed.values["model-client"]),
    json: parsed.values.json ?? false,
    verbose: parsed.values.verbose ?? false,
    writeRunLog: !(parsed.values["no-run-log"] ?? false),
    help: parsed.values.help ?? false
  };

  if (options.scoreDir && options.modelClient) {
    throw new Error("Use either --score-dir or --model-client, not both.");
  }
  if (!options.resume && !options.withBaseline && !options.scoreDir && !options.modelClient) {
    throw new Error("Generating a baseline requires --score-dir or --model-client anthropic.");
  }
  if (!options.resume && options.runResearch && !options.scoreDir && !options.modelClient) {
    throw new Error("Research iterations require --score-dir or --model-client anthropic.");
  }

  return options;
}

function parseModelClient(value: string | boolean | undefined): "anthropic" | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (value === "anthropic") {
    return value;
  }
  throw new Error(`Unsupported model client: ${value}`);
}

export async function main(argv = process.argv.slice(2)): Promise<void> {
  if (argv.length === 1 && argv[0] === "--version") {
    console.log(await readPackageVersion());
    return;
  }
  if (argv[0] === "determinize") {
    if (argv[1] === "--help" || argv[1] === "-h") {
      createLogger().write("log", determinizationUsage());
      return;
    }
    await runDeterminizationCli(argv.slice(1));
    return;
  }
  const cli = parseCliArgs(argv);
  if (cli.help) {
    createLogger().write("log", usage());
    return;
  }
  const logger = createLogger(console, { verbose: cli.verbose });
  const runLog = cli.writeRunLog ? createRunLog(cli.projectRoot, "standalone-cli") : undefined;
  if (runLog) {
    if (!cli.json) {
      logger.write("log", `Run log: ${runLog.path}`);
    }
    runLog.append("run-start", { argv, projectRoot: cli.projectRoot });
  }

  try {
    // The client is built before the run loads the project, so read the configured limits here.
    const modelClient =
      cli.modelClient === "anthropic"
        ? new AnthropicMessagesClient(anthropicClientLimits((await loadProject(cli.projectRoot)).config))
        : undefined;
    const options: OrchestrateOptions = {
      projectRoot: cli.projectRoot,
      withBaseline: cli.withBaseline,
      runResearch: cli.runResearch,
      forceResearch: cli.forceResearch,
      resume: cli.resume,
      withCleanup: cli.withCleanup,
      seedSkillDir: cli.seedSkillDir,
      guidanceSkillDir: cli.guidanceSkillDir,
      budgetUsd: cli.budgetUsd,
      modelBacked: Boolean(modelClient),
      costSource: "pricing-table",
      onEvent: (event) => {
        runLog?.append("run-event", event);
        if (!cli.json) {
          const formatted = formatEvent(event);
          logger.write(formatted.level, formatted.message);
        }
      },
      agent: modelClient
        ? new ModelEvalAgent(modelClient)
        : cli.scoreDir
          ? new FileScoreAgent({ scoreDir: cli.scoreDir })
          : undefined,
      researcher: modelClient
        ? new ModelSkillResearcher(modelClient)
        : cli.runResearch
          ? new SnapshotResearcher()
          : undefined
    };

    const result = await orchestrateBaseline(options);
    runLog?.append("run-result", result);
    if (cli.json) {
      logger.write("log", JSON.stringify({ ...result, ...(runLog ? { runLogPath: runLog.path } : {}) }, null, 2));
      return;
    }

    logger.write(
      "log",
      `Final score: ${result.aggregate.overall.normalizedScore.toFixed(3)} ` +
        `(${result.aggregate.overall.score}/${result.aggregate.overall.maxScore})`
    );
    logger.write("log", `Model calls: ${formatCallCounts(result.cost.actual.calls)}`);
    if (result.cost.actual.costUsd !== undefined) {
      logger.write("log", `Observed model cost: $${result.cost.actual.costUsd.toFixed(4)}`);
    }
    if (result.bestIteration) {
      logger.write("log", `Best skill: ${result.bestIteration.skillDir}`);
    }
  } catch (error) {
    runLog?.append("run-error", { message: (error as Error).message, stack: (error as Error).stack });
    throw error;
  } finally {
    runLog?.close();
  }
}

export function writeEvents(events: RunEvent[], logger: Logger): void {
  for (const event of events) {
    const formatted = formatEvent(event);
    logger.write(formatted.level, formatted.message);
  }
}

function phaseLabel(event: {
  phase: "baseline" | "iteration" | "evaluation" | "calibration";
  iteration?: number;
  run?: number;
}): string {
  const run = event.run === undefined ? "" : ` run ${event.run}`;
  if (event.phase === "baseline") return `Baseline${run}`;
  if (event.phase === "evaluation") return `Evaluation${run}`;
  if (event.phase === "calibration") return `Calibration${run}`;
  return `Iteration ${event.iteration}${run}`;
}

/** The mean score, followed by its spread across runs when each eval ran more than once. */
function formatScore(stats: RunStats, summary: PhaseSummary): string {
  const score = `${stats.overall.mean.toFixed(3)}${formatSplitScores(summary)}`;
  if (stats.runs === 1) return score;
  const noisiest = [...stats.evals].sort((left, right) => right.stddev - left.stddev)[0];
  const spread = `mean of ${stats.runs} runs, standard deviation ${stats.overall.stddev.toFixed(3)}`;
  return noisiest && noisiest.stddev > 0
    ? `${score} (${spread}; widest spread: ${noisiest.evalId}, scores ${noisiest.scores.join(", ")})`
    : `${score} (${spread})`;
}

/** The train score and the test score beside the overall score, when the project has test evals. */
function formatSplitScores(summary: PhaseSummary): string {
  const { splits } = summary;
  if (!splits) return "";
  const set = (name: SplitName) =>
    `${name} ${splits[name].normalizedScore.toFixed(3)} on ${splits[name].evalCount} evals`;
  return ` [${set("train")}; ${set("test")}]`;
}

/** Each set's gap between runs. The suggested margin covers the wider one. */
function formatSplitNoise(splits: Record<SplitName, SetNoise> | undefined): string {
  return splits
    ? `Train gap ${splits.train.gap.toFixed(3)}, test gap ${splits.test.gap.toFixed(3)}: ` +
        "the suggestion covers the wider one. "
    : "";
}

export function formatEvent(event: RunEvent): { level: LogLevel; message: string } {
  switch (event.type) {
    case "project-loaded":
      return { level: "debug", message: `Loaded project: ${event.root}` };
    case "cleanup-completed":
      return { level: "log", message: `Prepared clean research workspace: ${event.removed.join(", ")}` };
    case "cost-preview":
      return {
        level: event.summary.planned.totalCalls > 20 ? "warn" : "log",
        message:
          `Model call preview: ${event.summary.planned.totalCalls} maximum planned call(s) ` +
          `across ${event.summary.planned.evalCount} eval(s), ` +
          `${event.summary.planned.maxIterations} max iteration(s), ` +
          `concurrency ${event.summary.planned.maxConcurrency}. ` +
          `By role: ${formatCallCounts(event.summary.planned.calls)}` +
          (event.summary.budgetUsd === undefined ? "" : `. Budget: $${event.summary.budgetUsd.toFixed(2)}`)
      };
    case "run-manifest-checked":
      return event.status === "recorded-without-verification"
        ? {
            level: "warn",
            message:
              `Resumed ${event.kind} run had no input manifest, so its earlier inputs cannot be checked. ` +
              `Recorded the current inputs: ${event.path}`
          }
        : {
            level: "debug",
            message: `${event.status === "verified" ? "Verified" : "Recorded"} ${event.kind} run inputs: ${event.path}`
          };
    case "baseline-imported":
      return { level: "log", message: `Imported baseline: ${event.scores} scores` };
    case "baseline-started":
      return { level: "log", message: `Generating baseline: ${event.evals} evals` };
    case "baseline-generated":
      return { level: "log", message: `Generated baseline: ${event.scores} scores` };
    case "baseline-resumed":
      return {
        level: "log",
        message: `Resumed baseline: reused ${event.scores} score(s), ${event.remaining} remaining`
      };
    case "eval-started": {
      const phase = phaseLabel(event);
      return { level: "log", message: `${phase}: eval ${event.index}/${event.total} started (${event.evalId})` };
    }
    case "eval-completed": {
      const phase = phaseLabel(event);
      return {
        level: "log",
        message: `${phase}: eval ${event.index}/${event.total} complete (${event.evalId}) → ${event.outputDir}`
      };
    }
    case "calibration-started":
      return {
        level: "log",
        message:
          `Calibrating scoring noise: ${event.evals} evals, ${event.runs} runs with no skill mounted, ` +
          "then run 1 judged a second time"
      };
    case "calibration-completed": {
      const { overall, judge } = event.report;
      if (event.report.atCeiling) {
        return {
          level: "warn",
          message:
            `Every one of the ${event.report.runs} runs scored the maximum, so this calibration measured the ceiling ` +
            "of the evals, not their noise. Add harder evals, then calibrate again"
        };
      }
      return {
        level: "log",
        message:
          `Scoring noise across ${event.report.runs} runs: lowest ${overall.lowest.toFixed(3)}, ` +
          `highest ${overall.highest.toFixed(3)}, gap ${overall.gap.toFixed(3)}. ` +
          `Judge alone: ${judge.disagreements.length} of ${judge.evals} evals scored differently when judged twice ` +
          `(gap ${judge.gap.toFixed(3)}). ` +
          formatSplitNoise(event.report.splits) +
          `Suggested noise_margin for runs_per_eval ${event.report.runsPerEval}: ` +
          `${event.report.suggestedNoiseMargin} (configured: ${event.report.noiseMargin})`
      };
    }
    case "evaluation-started":
      return {
        level: "log",
        message: `Evaluating skill "${event.label}" unchanged: ${event.evals} evals (${event.skillDir})`
      };
    case "evaluation-scored":
      return {
        level: "log",
        message: `Evaluation "${event.label}" score: ${formatScore(event.stats, event.aggregate)}`
      };
    case "aggregated":
      return {
        level: "log",
        message: `Aggregated score: ${formatScore(event.stats, event.aggregate)}`
      };
    case "baseline-noise-measured":
      return {
        level: "log",
        message:
          `Baseline scoring noise across ${event.runs} runs: lowest ${event.lowest.toFixed(3)}, ` +
          `highest ${event.highest.toFixed(3)}, gap ${event.gap.toFixed(3)}. ` +
          formatSplitNoise(event.splits) +
          `Suggested noise_margin: ${event.suggestedNoiseMargin} (configured: ${event.noiseMargin})`
      };
    case "scoring-noise-unmeasured":
      return {
        level: "warn",
        message:
          "Scoring noise is not measured: runs_per_eval is 1 and noise_margin is 0, so an iteration that scores " +
          "higher by chance counts as an improvement. Run calibrate to measure it, or set runs_per_eval to 2 or more"
      };
    case "scoring-noise-exceeds-headroom":
      return {
        level: "warn",
        message:
          `Baseline runs differ by ${event.gap.toFixed(3)}, more than the ${event.headroom.toFixed(3)} between the ` +
          `baseline's ${event.baselineScore.toFixed(3)} and the target of ${event.targetScore.toFixed(3)}. ` +
          "Reaching the target could be chance. Raise runs_per_eval or add evals"
      };
    case "split-set-without-headroom":
      return {
        level: "warn",
        message:
          `The baseline ${event.set} score is ${event.baselineScore.toFixed(3)}, which leaves no room to rise` +
          (event.noiseMargin > 0 ? ` by the noise margin of ${event.noiseMargin}` : "") +
          `. An iteration is accepted only when the train score and the test score both rise, so none can be. ` +
          `Add harder ${event.set} evals` +
          (event.noiseMargin > 0 ? " or lower noise_margin" : "")
      };
    case "iteration-rejected-by-split": {
      const moved = (scores: { baseline: number; candidate: number }) =>
        `${scores.baseline.toFixed(3)} to ${scores.candidate.toFixed(3)}`;
      const margin = event.noiseMargin > 0 ? ` by the noise margin of ${event.noiseMargin}` : "";
      if (event.reason === "train-not-ahead") {
        return {
          level: "warn",
          message:
            `Iteration ${event.iteration} not accepted: the train score did not rise${margin} ` +
            `(${moved(event.train)}; test ${moved(event.test)})`
        };
      }
      // A test score that rose by less than the margin is weak evidence, which is not the same as no gain.
      const testRose = event.test.candidate > event.test.baseline;
      return {
        level: "warn",
        message:
          `Iteration ${event.iteration} not accepted: the train score rose (${moved(event.train)}) and the test score ` +
          (testRose
            ? `rose by less than the noise margin of ${event.noiseMargin} (${moved(event.test)}). ` +
              "The gain on evals the researcher has not seen is within noise"
            : `did not rise (${moved(event.test)}). The change helps only the evals the researcher saw`)
      };
    }
    case "research-loop-ready":
      return {
        level: "debug",
        message: `Research loop ready: ${event.completedIterations}/${event.maxIterations} iterations complete`
      };
    case "iteration-started":
      return { level: "log", message: `Iteration ${event.iteration} started` };
    case "iteration-generated":
      return {
        level: "debug",
        message: `Iteration ${event.iteration} skill: ${event.candidateSkillDir}`
      };
    case "iteration-research-resumed":
      return {
        level: "log",
        message: `Iteration ${event.iteration}: reused completed research`
      };
    case "eval-score-resumed":
      return {
        level: "log",
        message: `Iteration ${event.iteration}: reused score for ${event.evalId}`
      };
    case "eval-producer-resumed":
      return {
        level: "log",
        message: `Iteration ${event.iteration}: reused producer output for ${event.evalId}`
      };
    case "eval-judge-resumed":
      return {
        level: "log",
        message: `Iteration ${event.iteration}: recovered judge score for ${event.evalId}`
      };
    case "iteration-summary-rebuilt":
      return {
        level: "log",
        message: `Iteration ${event.iteration}: rebuilt summary from persisted scores`
      };
    case "iteration-scored":
      return {
        level: "log",
        message: `Iteration ${event.iteration} score: ${formatScore(event.stats, event.aggregate)}`
      };
    case "baseline-target-score-reached":
      return {
        level: "log",
        message: `Baseline reached target: ${event.normalizedScore.toFixed(3)} >= ${event.targetScore.toFixed(3)}`
      };
    case "target-score-reached":
      return {
        level: "log",
        message:
          `Target reached at iteration ${event.iteration}: ` +
          `${event.scoreSet ? `${event.scoreSet} score ` : ""}${event.normalizedScore.toFixed(3)}`
      };
    case "target-score-blocked-by-regression":
      return {
        level: "warn",
        message:
          `Target score met at iteration ${event.iteration}${event.scoreSet ? ` on the ${event.scoreSet} score` : ""}, ` +
          `but ${event.regressions.length} eval(s) regressed from baseline`
      };
    case "target-score-within-noise-of-baseline":
      return {
        level: "warn",
        message:
          `Target score met at iteration ${event.iteration}, but ${event.normalizedScore.toFixed(3)} is not ahead of ` +
          `the baseline's ${event.baselineScore.toFixed(3)} by the noise margin of ${event.noiseMargin}`
      };
    case "max-iterations-reached":
      return {
        level: "warn",
        message: `Max iterations reached: ${event.completedIterations}/${event.maxIterations}`
      };
    case "budget-reached":
      return {
        level: "warn",
        message: `Budget reached after ${event.completedIterations} iteration(s): $${event.actualCostUsd.toFixed(4)} >= $${event.budgetUsd.toFixed(4)}`
      };
  }
}

import { mkdir, writeFile } from "node:fs/promises";
import { pricingForModel } from "./pricing.js";
import { ProjectInputs } from "./project.js";
import { runsPerEval } from "./repeat-runs.js";
import { projectLayout } from "./project-layout.js";
import { DEFAULT_MODEL } from "./model.js";
import { ModelConfig } from "./schemas.js";

export type ModelCallRole =
  "baseline_producer" | "baseline_judge" | "researcher" | "iteration_producer" | "iteration_judge";

export type ModelCallCounts = Record<ModelCallRole, number>;

export interface ModelCallPreview {
  evalCount: number;
  maxIterations: number;
  maxConcurrency: number;
  withBaseline: boolean;
  runResearch: boolean;
  modelBacked: boolean;
  calls: ModelCallCounts;
  totalCalls: number;
}

export interface ModelUsage {
  inputTokens?: number;
  outputTokens?: number;
  cacheCreationInputTokens?: number;
  cacheReadInputTokens?: number;
}

export interface ModelUsageSummary {
  inputTokens: number;
  outputTokens: number;
  cacheCreationInputTokens: number;
  cacheReadInputTokens: number;
}

export type ModelUsageByRole = Record<ModelCallRole, ModelUsageSummary>;

export interface ModelCallRecord {
  role: ModelCallRole;
  phase?: string;
  model: ModelConfig;
  usage?: ModelUsage;
  costUsd?: number;
}

export interface ModelRunCostSummary {
  budgetUsd?: number;
  planned: ModelCallPreview;
  actual: {
    calls: ModelCallCounts;
    totalCalls: number;
    usageByRole: ModelUsageByRole;
    totalUsage: ModelUsageSummary;
    costUsd?: number;
    records: ModelCallRecord[];
  };
}

export class BudgetExceededError extends Error {
  constructor(
    readonly budgetUsd: number,
    readonly actualCostUsd: number
  ) {
    super(`Model budget reached: observed $${actualCostUsd.toFixed(4)} >= configured budget $${budgetUsd.toFixed(4)}`);
  }
}

export const MODEL_CALL_ROLES: readonly ModelCallRole[] = [
  "baseline_producer",
  "baseline_judge",
  "researcher",
  "iteration_producer",
  "iteration_judge"
];

const EMPTY_USAGE: ModelUsageSummary = {
  inputTokens: 0,
  outputTokens: 0,
  cacheCreationInputTokens: 0,
  cacheReadInputTokens: 0
};

export function createModelCallPreview(
  project: ProjectInputs,
  options: {
    withBaseline?: boolean;
    runResearch?: boolean;
    evaluateSkill?: boolean;
    /** A calibration: this many no-skill runs of every eval, then one more judgement of the first run. */
    calibrationRuns?: number;
    modelBacked?: boolean;
  }
): ModelCallPreview {
  const evalCount = project.evals.evals.length;
  const maxIterations = project.config.max_iterations;
  const modelBacked = options.modelBacked ?? true;
  const calls = emptyCallCounts();
  // Every run of a phase makes one producer and one judge call per eval.
  const evalCalls = evalCount * runsPerEval(project.config);

  if (modelBacked && options.calibrationRuns !== undefined) {
    calls.baseline_producer = evalCount * options.calibrationRuns;
    calls.baseline_judge = evalCount * (options.calibrationRuns + 1);
  } else if (modelBacked) {
    if (!options.withBaseline) {
      calls.baseline_producer = evalCalls;
      calls.baseline_judge = evalCalls;
    }
    if (options.runResearch) {
      calls.researcher = maxIterations;
      calls.iteration_producer = evalCalls * maxIterations;
      calls.iteration_judge = evalCalls * maxIterations;
    }
    if (options.evaluateSkill) {
      // Scoring a fixed skill has no researcher.
      calls.iteration_producer = evalCalls;
      calls.iteration_judge = evalCalls;
    }
  }

  return {
    evalCount,
    maxIterations,
    maxConcurrency: project.config.max_concurrency,
    withBaseline: options.withBaseline ?? false,
    runResearch: options.runResearch ?? false,
    modelBacked,
    calls,
    totalCalls: sumCalls(calls)
  };
}

/**
 * Where a run's dollar cost comes from. `pricing-table`: the harness estimates
 * it from token usage and `pricing.ts`, as the direct Anthropic client does.
 * `provider-reported`: the runtime reports a cost with each call, as Flue does.
 */
export type CostSource = "pricing-table" | "provider-reported";

/**
 * A budget only stops a run when every call records a cost. With the pricing
 * table, a model without a price records none, so the run would spend without
 * limit while appearing capped. This refuses that run before its first model call.
 */
export function assertBudgetIsEnforceable(
  project: ProjectInputs,
  planned: ModelCallPreview,
  budgetUsd: number | undefined,
  costSource: CostSource
): void {
  if (budgetUsd === undefined || costSource !== "pricing-table" || !planned.modelBacked || planned.totalCalls === 0) {
    return;
  }
  const { model, models } = project.config;
  const fallback = model ?? DEFAULT_MODEL;
  const plannedRoles: Array<[string, ModelConfig, number]> = [
    ["producer", models?.producer ?? fallback, planned.calls.baseline_producer + planned.calls.iteration_producer],
    ["judge", models?.judge ?? fallback, planned.calls.baseline_judge + planned.calls.iteration_judge],
    ["researcher", models?.researcher ?? fallback, planned.calls.researcher]
  ];
  const unpriced = plannedRoles
    .filter(([, roleModel, calls]) => calls > 0 && pricingForModel(roleModel) === undefined)
    .map(([role, roleModel]) => `${role} (${roleModel.provider}/${roleModel.name})`);
  if (unpriced.length === 0) {
    return;
  }
  throw new Error(
    `Cannot enforce the $${budgetUsd.toFixed(2)} budget: the harness has no price for ${unpriced.join(", ")}, ` +
      "so those calls would record no cost and the run would never reach the budget. " +
      "Use a model the harness can price, run through the Flue CLI (which reports cost itself), " +
      "or remove budget_usd and --budget-usd to run without a cap."
  );
}

export class ModelRunCostTracker {
  readonly #budgetUsd: number | undefined;
  readonly #planned: ModelCallPreview;
  readonly #calls = emptyCallCounts();
  readonly #usageByRole = emptyUsageByRole();
  readonly #records: ModelCallRecord[] = [];
  #costUsd: number | undefined;

  constructor(planned: ModelCallPreview, budgetUsd?: number) {
    this.#planned = planned;
    this.#budgetUsd = budgetUsd;
  }

  get budgetUsd(): number | undefined {
    return this.#budgetUsd;
  }

  get planned(): ModelCallPreview {
    return this.#planned;
  }

  get actualCostUsd(): number | undefined {
    return this.#costUsd;
  }

  assertCanStartModelCall(): void {
    if (this.#budgetUsd === undefined || this.#costUsd === undefined) {
      return;
    }
    if (this.#costUsd >= this.#budgetUsd) {
      throw new BudgetExceededError(this.#budgetUsd, this.#costUsd);
    }
  }

  isBudgetReached(): boolean {
    return this.#budgetUsd !== undefined && this.#costUsd !== undefined && this.#costUsd >= this.#budgetUsd;
  }

  recordModelCall(record: ModelCallRecord): void {
    this.#calls[record.role]++;
    addUsage(this.#usageByRole[record.role], record.usage);
    const costUsd = record.costUsd ?? estimateUsageCostUsd(record.model, record.usage);
    if (costUsd !== undefined) {
      this.#costUsd = (this.#costUsd ?? 0) + costUsd;
    }
    this.#records.push({ ...record, costUsd });
  }

  summary(): ModelRunCostSummary {
    const usageByRole = cloneUsageByRole(this.#usageByRole);
    return {
      ...(this.#budgetUsd === undefined ? {} : { budgetUsd: this.#budgetUsd }),
      planned: this.#planned,
      actual: {
        calls: { ...this.#calls },
        totalCalls: sumCalls(this.#calls),
        usageByRole,
        totalUsage: totalUsage(usageByRole),
        ...(this.#costUsd === undefined ? {} : { costUsd: this.#costUsd }),
        records: this.#records.map((record) => ({
          ...record,
          usage: record.usage ? { ...record.usage } : undefined
        }))
      }
    };
  }
}

export async function persistCostSummary(projectRoot: string, summary: ModelRunCostSummary): Promise<void> {
  const { workspaceDir, costSummaryPath } = projectLayout(projectRoot);
  await mkdir(workspaceDir, { recursive: true });
  await writeFile(costSummaryPath, `${JSON.stringify(summary, null, 2)}\n`);
}

export function formatCallCounts(counts: ModelCallCounts): string {
  return MODEL_CALL_ROLES.map((role) => `${role}: ${counts[role]}`).join(", ");
}

export function estimateUsageCostUsd(model: ModelConfig, usage: ModelUsage | undefined): number | undefined {
  if (!usage || model.provider !== "anthropic") {
    return undefined;
  }
  const pricing = pricingForModel(model);
  if (!pricing) {
    return undefined;
  }
  return (
    ((usage.inputTokens ?? 0) * pricing.inputUsdPerMillion +
      (usage.outputTokens ?? 0) * pricing.outputUsdPerMillion +
      (usage.cacheCreationInputTokens ?? 0) * pricing.cacheCreationUsdPerMillion +
      (usage.cacheReadInputTokens ?? 0) * pricing.cacheReadUsdPerMillion) /
    1_000_000
  );
}

function emptyCallCounts(): ModelCallCounts {
  return {
    baseline_producer: 0,
    baseline_judge: 0,
    researcher: 0,
    iteration_producer: 0,
    iteration_judge: 0
  };
}

function emptyUsageByRole(): ModelUsageByRole {
  return {
    baseline_producer: { ...EMPTY_USAGE },
    baseline_judge: { ...EMPTY_USAGE },
    researcher: { ...EMPTY_USAGE },
    iteration_producer: { ...EMPTY_USAGE },
    iteration_judge: { ...EMPTY_USAGE }
  };
}

function addUsage(target: ModelUsageSummary, usage: ModelUsage | undefined): void {
  if (!usage) {
    return;
  }
  target.inputTokens += usage.inputTokens ?? 0;
  target.outputTokens += usage.outputTokens ?? 0;
  target.cacheCreationInputTokens += usage.cacheCreationInputTokens ?? 0;
  target.cacheReadInputTokens += usage.cacheReadInputTokens ?? 0;
}

function cloneUsageByRole(usageByRole: ModelUsageByRole): ModelUsageByRole {
  return {
    baseline_producer: { ...usageByRole.baseline_producer },
    baseline_judge: { ...usageByRole.baseline_judge },
    researcher: { ...usageByRole.researcher },
    iteration_producer: { ...usageByRole.iteration_producer },
    iteration_judge: { ...usageByRole.iteration_judge }
  };
}

function totalUsage(usageByRole: ModelUsageByRole): ModelUsageSummary {
  const summary = { ...EMPTY_USAGE };
  for (const role of MODEL_CALL_ROLES) {
    addUsage(summary, usageByRole[role]);
  }
  return summary;
}

function sumCalls(counts: ModelCallCounts): number {
  return MODEL_CALL_ROLES.reduce((sum, role) => sum + counts[role], 0);
}

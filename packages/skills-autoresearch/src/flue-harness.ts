import { join } from "node:path";
import { ModelCallRole, ModelRunCostSummary } from "./cost.js";
import type { FlueRoleDispatcher, FlueRoleResult } from "./flue-runtime.js";
import {
  applyOutputFiles,
  buildJudgeModelRequest,
  buildProduceModelRequest,
  buildResearchModelRequest,
  validateModelJudgeResponse,
  researchArtifactOperations
} from "./model-agent.js";
import { persistResearchArtifact, persistTranscript } from "./artifact-lifecycle.js";
import { orchestrateBaseline, OrchestrateOptions, SkillResearcher } from "./orchestrator.js";
import { EvalAgent, EvalAgentRequest } from "./runner.js";
import { EvalScore, ModelConfig, OutputFile } from "./schemas.js";

export interface FlueAutoresearchOptions extends Omit<OrchestrateOptions, "agent" | "researcher"> {
  dispatcher: FlueRoleDispatcher;
}

export type FlueWorkflowResult = {
  completedIterations: number;
  normalizedScore: number;
  /** Present when the project has test evals: the two scores of the skill `normalizedScore` describes. */
  trainScore?: number;
  testScore?: number;
  /** Iterations whose train score rose while the test score did not rise by the noise margin. */
  overfitIterations?: number[];
  bestSkillDir?: string;
  runLogPath?: string;
  cost: ModelRunCostSummary;
  events: string[];
};

export class FlueEvalAgent implements EvalAgent {
  readonly #dispatcher: FlueRoleDispatcher;

  constructor(dispatcher: FlueRoleDispatcher) {
    this.#dispatcher = dispatcher;
  }

  async run(request: EvalAgentRequest): Promise<EvalScore> {
    const produceRequest = await buildProduceModelRequest(request);
    request.costTracker?.assertCanStartModelCall();
    const producedResult = await this.#dispatcher.produce({
      prompt: produceRequest.prompt,
      model: toFlueModel(produceRequest.model)
    });
    const produced = producedResult.data;
    recordFlueCall(
      request.costTracker,
      request.baseline ? "baseline_producer" : "iteration_producer",
      produceRequest,
      producedResult
    );
    await applyOutputFiles(request.sandbox.outputDir, produced.output_files);
    await persistTranscript(join(request.sandbox.outputDir, "producer-flue-transcript.json"), produceRequest, produced);

    return this.judge(request, produced.output_files);
  }

  async judge(request: EvalAgentRequest, outputFiles: OutputFile[]): Promise<EvalScore> {
    const judgeRequest = await buildJudgeModelRequest(request, outputFiles);
    request.costTracker?.assertCanStartModelCall();
    const scoreResult = await this.#dispatcher.judge({
      prompt: judgeRequest.prompt,
      model: toFlueModel(judgeRequest.model)
    });
    const score = scoreResult.data;
    recordFlueCall(
      request.costTracker,
      request.baseline ? "baseline_judge" : "iteration_judge",
      judgeRequest,
      scoreResult
    );
    const validated = validateModelJudgeResponse(score, request.evalCase, request.track);
    await persistTranscript(join(request.sandbox.outputDir, "judge-flue-transcript.json"), judgeRequest, validated);
    return validated;
  }
}

export class FlueSkillResearcher implements SkillResearcher {
  readonly #dispatcher: FlueRoleDispatcher;

  constructor(dispatcher: FlueRoleDispatcher) {
    this.#dispatcher = dispatcher;
  }

  async improve(request: Parameters<SkillResearcher["improve"]>[0]): Promise<void> {
    const modelRequest = await buildResearchModelRequest(request);
    request.costTracker?.assertCanStartModelCall();
    const patchResult = await this.#dispatcher.research({
      prompt: modelRequest.prompt,
      model: toFlueModel(modelRequest.model)
    });
    const patch = patchResult.data;
    recordFlueCall(request.costTracker, "researcher", modelRequest, patchResult);
    await persistResearchArtifact(
      request,
      modelRequest,
      patch,
      patch,
      ".autoresearch-flue-transcript.json",
      researchArtifactOperations
    );
  }
}

function recordFlueCall(
  tracker: Parameters<SkillResearcher["improve"]>[0]["costTracker"],
  role: ModelCallRole,
  request: { phase?: string; model: ModelConfig },
  result: Pick<FlueRoleResult<unknown>, "usage" | "costUsd">
): void {
  // Prompt tokens arrive as cache writes or cache reads when the provider caches the prompt, so count those too.
  const tokens =
    (result.usage.inputTokens ?? 0) +
    (result.usage.outputTokens ?? 0) +
    (result.usage.cacheCreationInputTokens ?? 0) +
    (result.usage.cacheReadInputTokens ?? 0);
  if (tracker?.budgetUsd !== undefined && result.costUsd === 0 && tokens > 0) {
    // Flue prices calls from its model registry. A zero cost for real usage means the budget can never be reached.
    throw new Error(
      `Cannot enforce the $${tracker.budgetUsd.toFixed(2)} budget: Flue reported no cost for ` +
        `${request.model.provider}/${request.model.name} although the call used ${tokens} tokens. ` +
        "Use a model that Flue's model registry prices, or remove the budget to run without a cap."
    );
  }
  tracker?.recordModelCall({
    role,
    phase: request.phase,
    model: request.model,
    usage: result.usage,
    costUsd: result.costUsd
  });
}

function toFlueModel(model: { provider: string; name: string }): string {
  return `${model.provider}/${model.name}`;
}

export async function runFlueAutoresearch(options: FlueAutoresearchOptions) {
  return orchestrateBaseline({
    ...options,
    modelBacked: true,
    costSource: "provider-reported",
    agent: new FlueEvalAgent(options.dispatcher),
    researcher: options.runResearch ? new FlueSkillResearcher(options.dispatcher) : undefined
  });
}

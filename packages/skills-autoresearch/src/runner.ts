import { join } from "node:path";
import { ModelRunCostTracker } from "./cost.js";
import type { RoleInstructions } from "./flue-roles.js";
import { resolveModel } from "./model.js";
import { trackForEval } from "./project.js";
import { createEvalSandbox, EvalSandbox } from "./sandbox.js";
import { validateEvalScore } from "./score.js";
import { applyVerifier } from "./verifier.js";
import { EvalCase, EvalScore, ModelConfig, OutputFile, ProjectConfig, RoleModels, Track } from "./schemas.js";

export interface EvalRunRequest {
  config: ProjectConfig;
  projectRoot: string;
  evalCase: EvalCase;
  baseline: boolean;
  targetSkillDir?: string;
  outputRoot: string;
  /** `ProjectInputs.roleInstructions`: role file text, keyed by role label. */
  roleInstructions?: RoleInstructions;
  model?: Partial<ModelConfig>;
  costTracker?: ModelRunCostTracker;
}

export interface EvalAgentRequest {
  evalCase: EvalCase;
  track: Track;
  role: string;
  baseline?: boolean;
  modelRoles?: {
    judge?: string;
  };
  /** Text of the producer's and the judge's role files, when those files have a body. */
  roleInstructions?: {
    producer?: string;
    judge?: string;
  };
  targetSkill?: string;
  model: ModelConfig;
  models?: RoleModels;
  costTracker?: ModelRunCostTracker;
  sandbox: EvalSandbox;
}

export interface EvalAgent {
  run(request: EvalAgentRequest): Promise<EvalScore>;
  judge?(request: EvalAgentRequest, outputFiles: OutputFile[]): Promise<EvalScore>;
}

export async function runEval(request: EvalRunRequest, agent: EvalAgent): Promise<EvalScore> {
  const agentRequest = createEvalAgentRequest(request);
  return verifiedScore(request, agentRequest, await agent.run(agentRequest));
}

/** Checks the agent's score, applies the project's verifier when one is configured, and checks the result. */
async function verifiedScore(
  request: EvalRunRequest,
  agentRequest: EvalAgentRequest,
  judged: EvalScore
): Promise<EvalScore> {
  const verified = await applyVerifier(verifyOptionsForEval(request), checkedScore(judged, agentRequest));
  return checkedScore(verified, agentRequest);
}

export function verifyOptionsForEval(
  request: Pick<EvalRunRequest, "config" | "projectRoot" | "evalCase" | "outputRoot">
) {
  return {
    verifier: request.config.verifier,
    projectRoot: request.projectRoot,
    evalId: request.evalCase.id,
    evalOutputDir: join(request.outputRoot, request.evalCase.id)
  };
}

/**
 * Every score an agent returns is checked here, whichever agent produced it,
 * before the orchestrator persists or aggregates it.
 */
function checkedScore(score: EvalScore, request: EvalAgentRequest): EvalScore {
  validateEvalScore(score, request.evalCase, request.track, `Score for eval "${request.evalCase.id}"`);
  return score;
}

export async function judgeEval(
  request: EvalRunRequest,
  agent: EvalAgent,
  outputFiles: OutputFile[]
): Promise<EvalScore> {
  if (!agent.judge) {
    throw new Error(
      `Eval agent cannot resume the judge phase for "${request.evalCase.id}". ` +
        "Use a model-backed agent that supports judge-only resume."
    );
  }
  const agentRequest = createEvalAgentRequest(request);
  return verifiedScore(request, agentRequest, await agent.judge(agentRequest, outputFiles));
}

function createEvalAgentRequest(request: EvalRunRequest): EvalAgentRequest {
  const track = trackForEval(request.config, request.evalCase.eval_type);
  const model = resolveModel(request.config, request.model);
  const role = track.role;
  const sandbox = createEvalSandbox({
    evalId: request.evalCase.id,
    inputDir: join(request.projectRoot, "input"),
    referenceDir: join(request.projectRoot, "reference"),
    evalsDir: join(request.projectRoot, "evals"),
    outputDir: request.outputRoot,
    skillDir: request.baseline ? undefined : request.targetSkillDir
  });

  return {
    evalCase: request.evalCase,
    track,
    role,
    baseline: request.baseline,
    modelRoles: {
      judge: request.config.roles.judge
    },
    roleInstructions: {
      producer: request.roleInstructions?.[role],
      judge: request.roleInstructions?.[request.config.roles.judge]
    },
    targetSkill: request.baseline ? undefined : track.target_skill,
    model,
    models: request.config.models,
    costTracker: request.costTracker,
    sandbox
  };
}

export async function runWithConcurrency<TInput, TOutput>(
  inputs: TInput[],
  limit: number,
  worker: (input: TInput, index: number) => Promise<TOutput>
): Promise<TOutput[]> {
  const results: TOutput[] = [];
  results.length = inputs.length;
  let cursor = 0;
  let firstFailure: { error: unknown } | undefined;

  async function runNext(): Promise<void> {
    if (firstFailure) {
      return;
    }
    const index = cursor++;
    if (index >= inputs.length) {
      return;
    }
    try {
      results[index] = await worker(inputs[index], index);
    } catch (error) {
      firstFailure ??= { error };
      return;
    }
    await runNext();
  }

  await Promise.all(Array.from({ length: Math.min(limit, inputs.length) }, () => runNext()));
  if (firstFailure) {
    throw firstFailure.error;
  }
  return results;
}

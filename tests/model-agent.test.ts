import { mkdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  AnthropicMessagesClient,
  anthropicClientLimits,
  applyOutputFiles,
  buildJudgeModelRequest,
  buildProduceModelRequest,
  buildResearchModelRequest,
  ModelClient,
  ModelEvalAgent,
  ModelSkillResearcher,
  ModelRequest,
  parseModelProduceResponse,
  TruncatedModelResponseError,
  readGuidanceLedger,
  parseSkillResearchPatch,
  validateChangedScripts,
  validateSkillResearchPatch
} from "../packages/skills-autoresearch/src/model-agent.js";
import { EvalAgentRequest } from "../packages/skills-autoresearch/src/runner.js";
import { createEvalSandbox } from "../packages/skills-autoresearch/src/sandbox.js";
import { trackForEval } from "../packages/skills-autoresearch/src/project.js";
import { score, syntheticConfig, syntheticEvals, tempProject, writeFixture } from "./helpers.js";
import { loadProject } from "../packages/skills-autoresearch/src/project.js";
import { createModelCallPreview, ModelRunCostTracker } from "../packages/skills-autoresearch/src/cost.js";
import { ProjectConfigSchema, parseWithSchema } from "../packages/skills-autoresearch/src/schemas.js";

class MemoryModelClient implements ModelClient {
  requests: ModelRequest[] = [];
  readonly #responses: string[];

  constructor(...responses: string[]) {
    this.#responses = responses;
  }

  async complete(request: ModelRequest): Promise<string> {
    this.requests.push(request);
    const response = this.#responses.shift();
    if (!response) {
      throw new Error("No queued model response");
    }
    return response;
  }
}

test("buildProduceModelRequest includes eval, mounted files, and target skill context", async () => {
  const root = await tempProject();
  await writeFixture(root, syntheticConfig, syntheticEvals);
  const skillDir = join(root, "skill");
  const outputDir = join(root, "out");
  await mkdir(skillDir, { recursive: true });
  await writeFile(join(root, "input", "CHANGELOG.md"), "Added parser\n");
  await writeFile(join(skillDir, "SKILL.md"), "# Release skill\n");

  const evalCase = syntheticEvals.evals[0];
  const request = await buildProduceModelRequest({
    evalCase,
    track: trackForEval(syntheticConfig, evalCase.eval_type),
    role: "task-producer",
    targetSkill: "release-summary",
    model: { provider: "anthropic", name: "claude-sonnet-4-6" },
    models: { producer: { provider: "anthropic", name: "claude-haiku-4-5" } },
    sandbox: createEvalSandbox({
      evalId: evalCase.id,
      inputDir: join(root, "input"),
      referenceDir: join(root, "reference"),
      evalsDir: join(root, "evals"),
      outputDir,
      skillDir
    })
  });

  expect(request.system).toBe("task-producer");
  expect(request.model.name).toBe("claude-haiku-4-5");
  expect(request.prompt).toContain("CHANGELOG.md");
  expect(request.prompt).toContain("Added parser");
  expect(request.prompt).toContain("Target skill: release-summary");
  expect(request.prompt).toContain("SKILL.md");
  expect(request.prompt).toContain("Do not score your own work");
});

test("the producer receives skill files only, not the researcher's notes or transcripts", async () => {
  const root = await tempProject();
  await writeFixture(root, syntheticConfig, syntheticEvals);
  const skillDir = join(root, "skill");
  await mkdir(join(skillDir, "references"), { recursive: true });
  await writeFile(join(skillDir, "SKILL.md"), "# Release skill\n");
  await writeFile(join(skillDir, "RESEARCH.md"), "RESEARCH_NOTES_MARKER the clarity dimension lost points\n");
  await writeFile(join(skillDir, ".autoresearch-flue-transcript.json"), '{"marker":"TRANSCRIPT_MARKER"}\n');
  await writeFile(join(skillDir, "references", "RESEARCH.md"), "NESTED_SKILL_FILE_MARKER\n");

  const evalCase = syntheticEvals.evals[0];
  const request = await buildProduceModelRequest({
    evalCase,
    track: trackForEval(syntheticConfig, evalCase.eval_type),
    role: "task-producer",
    targetSkill: "release-summary",
    model: { provider: "anthropic", name: "claude-sonnet-4-6" },
    sandbox: createEvalSandbox({
      evalId: evalCase.id,
      inputDir: join(root, "input"),
      referenceDir: join(root, "reference"),
      evalsDir: join(root, "evals"),
      outputDir: join(root, "out"),
      skillDir
    })
  });

  expect(request.prompt).toContain("# Release skill");
  expect(request.prompt).toContain("NESTED_SKILL_FILE_MARKER");
  expect(request.prompt).not.toContain("RESEARCH_NOTES_MARKER");
  expect(request.prompt).not.toContain("TRANSCRIPT_MARKER");
  await expect(stat(join(request.workspaceDir!, "skill", "RESEARCH.md"))).rejects.toMatchObject({ code: "ENOENT" });
  await expect(stat(join(request.workspaceDir!, "skill", ".autoresearch-flue-transcript.json"))).rejects.toMatchObject({
    code: "ENOENT"
  });
});

async function perEvalInputFixture() {
  const root = await tempProject();
  const evals = {
    evals: [
      { ...syntheticEvals.evals[0], id: "notes-001", input_files: ["notes-001/CHANGELOG.md"] },
      { ...syntheticEvals.evals[0], id: "notes-002", input_files: ["notes-002/CHANGELOG.md"] },
      { ...syntheticEvals.evals[0], id: "notes-003" }
    ]
  };
  await writeFixture(root, syntheticConfig, evals);
  await mkdir(join(root, "input", "notes-001"), { recursive: true });
  await mkdir(join(root, "input", "notes-002"), { recursive: true });
  await writeFile(join(root, "input", "notes-001", "CHANGELOG.md"), "FIRST_EVAL_INPUT\n");
  await writeFile(join(root, "input", "notes-002", "CHANGELOG.md"), "SECOND_EVAL_INPUT\n");
  const requestFor = (index: number): EvalAgentRequest => {
    const evalCase = evals.evals[index];
    return {
      evalCase,
      track: trackForEval(syntheticConfig, evalCase.eval_type),
      role: "task-producer",
      model: { provider: "anthropic", name: "claude-sonnet-4-6" },
      sandbox: createEvalSandbox({
        evalId: evalCase.id,
        inputDir: join(root, "input"),
        referenceDir: join(root, "reference"),
        evalsDir: join(root, "evals"),
        outputDir: join(root, "out")
      })
    };
  };
  return { root, requestFor };
}

test("an eval that declares input files gives the producer and the judge only those files", async () => {
  const { requestFor } = await perEvalInputFixture();

  const produce = await buildProduceModelRequest(requestFor(0));
  expect(produce.prompt).toContain("FIRST_EVAL_INPUT");
  expect(produce.prompt).not.toContain("SECOND_EVAL_INPUT");

  const judge = await buildJudgeModelRequest(requestFor(0), [{ path: "RESULT.md", contents: "Summary\n" }]);
  expect(judge.prompt).toContain("Input files the producer was given:");
  expect(judge.prompt).toContain("FIRST_EVAL_INPUT");
  expect(judge.prompt).not.toContain("SECOND_EVAL_INPUT");
  expect(judge.prompt).toContain("Available paths: ./evals, ./input, ./reference, ./output.");
});

test("the judge sees the input files the producer received, not the project's files as they are now", async () => {
  const { root, requestFor } = await perEvalInputFixture();
  const outputFiles = [{ path: "RESULT.md", contents: "Summary\n" }];
  await buildProduceModelRequest(requestFor(0));
  await writeFile(join(root, "input", "notes-001", "CHANGELOG.md"), "EDITED_AFTER_THE_PRODUCER_RAN\n");

  const judge = await buildJudgeModelRequest(requestFor(0), outputFiles);
  expect(judge.prompt).toContain("FIRST_EVAL_INPUT");
  expect(judge.prompt).not.toContain("EDITED_AFTER_THE_PRODUCER_RAN");

  // A resumed run that runs only the judge builds the request again, and reads the same copy.
  const resumed = await buildJudgeModelRequest(requestFor(0), outputFiles);
  expect(resumed.prompt).toContain("FIRST_EVAL_INPUT");
  expect(resumed.prompt).not.toContain("EDITED_AFTER_THE_PRODUCER_RAN");
});

test("an input file edited while the producer call is pending does not reach the judge", async () => {
  const { root, requestFor } = await perEvalInputFixture();
  const requests: ModelRequest[] = [];
  const client: ModelClient = {
    async complete(request) {
      requests.push(request);
      if (request.phase?.startsWith("producer")) {
        await writeFile(join(root, "input", "notes-001", "CHANGELOG.md"), "EDITED_WHILE_THE_PRODUCER_RAN\n");
        return JSON.stringify({ output_files: [{ path: "RESULT.md", contents: "Summary\n" }] });
      }
      return JSON.stringify(score("notes-001", "summarise-changelog", "summarise"));
    }
  };

  await new ModelEvalAgent(client).run(requestFor(0));

  const [producer, judge] = requests;
  expect(producer.prompt).toContain("FIRST_EVAL_INPUT");
  expect(judge.prompt).toContain("FIRST_EVAL_INPUT");
  expect(judge.prompt).not.toContain("EDITED_WHILE_THE_PRODUCER_RAN");
});

test("the judge request fails when the producer's copy of the input files is gone", async () => {
  const { requestFor } = await perEvalInputFixture();
  await buildProduceModelRequest(requestFor(0));
  await rm(join(requestFor(0).sandbox.outputDir, ".phase-workspaces", "producer"), { recursive: true });

  await expect(buildJudgeModelRequest(requestFor(0), [{ path: "RESULT.md", contents: "Summary\n" }])).rejects.toThrow(
    'Cannot judge eval "notes-001": the copy of the input files its producer received is missing'
  );
});

test("an eval without declared input files keeps the shared input directory and a judge that does not see it", async () => {
  const { requestFor } = await perEvalInputFixture();

  const produce = await buildProduceModelRequest(requestFor(2));
  expect(produce.prompt).toContain("FIRST_EVAL_INPUT");
  expect(produce.prompt).toContain("SECOND_EVAL_INPUT");

  const judge = await buildJudgeModelRequest(requestFor(2), [{ path: "RESULT.md", contents: "Summary\n" }]);
  expect(judge.prompt).not.toContain("Input files the producer was given:");
  expect(judge.prompt).not.toContain("FIRST_EVAL_INPUT");
  expect(judge.prompt).toContain("Available paths: ./evals, ./reference, ./output.");
});

test("the producer prompt withholds grading criteria that the judge prompt keeps", async () => {
  const root = await tempProject();
  const evalCase = {
    ...syntheticEvals.evals[0],
    input: { file: "CHANGELOG.md" },
    expectations: { must_include: ["answer-key-term"] },
    scoring_dimensions: [{ id: "clarity", label: "Answer-key dimension label", max_score: 1 }]
  };
  await writeFixture(root, syntheticConfig, { evals: [evalCase] });
  await writeFile(join(root, "input", "CHANGELOG.md"), "Added parser\n");
  const agentRequest: EvalAgentRequest = {
    evalCase,
    track: trackForEval(syntheticConfig, evalCase.eval_type),
    role: "task-producer",
    model: { provider: "anthropic", name: "claude-sonnet-4-6" },
    sandbox: createEvalSandbox({
      evalId: evalCase.id,
      inputDir: join(root, "input"),
      referenceDir: join(root, "reference"),
      evalsDir: join(root, "evals"),
      outputDir: join(root, "out")
    })
  };

  const producerRequest = await buildProduceModelRequest(agentRequest);
  const judgeRequest = await buildJudgeModelRequest(agentRequest, [{ path: "RESULT.md", contents: "Summary\n" }]);

  expect(producerRequest.prompt).toContain('"id": "notes-001"');
  expect(producerRequest.prompt).toContain('"title": "Summarise changes"');
  expect(producerRequest.prompt).toContain('"file": "CHANGELOG.md"');
  expect(producerRequest.prompt).not.toContain("answer-key-term");
  expect(producerRequest.prompt).not.toContain("Answer-key dimension label");
  expect(producerRequest.prompt).not.toContain("expectations");
  expect(producerRequest.prompt).not.toContain("scoring_dimensions");
  expect(judgeRequest.prompt).toContain("answer-key-term");
  expect(judgeRequest.prompt).toContain("Answer-key dimension label");
});

test("ModelEvalAgent runs producer then judge and persists separate transcripts", async () => {
  const root = await tempProject();
  await writeFixture(root, syntheticConfig, syntheticEvals);
  const evalCase = syntheticEvals.evals[0];
  const evalScore = score(evalCase.id, evalCase.eval_type, "summarise");
  const client = new MemoryModelClient(
    JSON.stringify({
      output_files: [{ path: "RESULT.md", contents: "Summarised changes\n" }]
    }),
    JSON.stringify(evalScore)
  );
  const agent = new ModelEvalAgent(client);
  const sandbox = createEvalSandbox({
    evalId: evalCase.id,
    inputDir: join(root, "input"),
    referenceDir: join(root, "reference"),
    evalsDir: join(root, "evals"),
    outputDir: join(root, "out")
  });

  const result = await agent.run({
    evalCase,
    track: trackForEval(syntheticConfig, evalCase.eval_type),
    role: "task-producer",
    modelRoles: { judge: "eval-judge" },
    model: { provider: "anthropic", name: "claude-sonnet-4-6" },
    models: {
      producer: { provider: "anthropic", name: "claude-haiku-4-5" },
      judge: { provider: "anthropic", name: "claude-sonnet-4-6" }
    },
    sandbox
  });

  expect(result.eval_id).toBe(evalCase.id);
  expect(client.requests.map((request) => request.model.name)).toEqual(["claude-haiku-4-5", "claude-sonnet-4-6"]);
  await expect(readFile(join(sandbox.outputDir, "RESULT.md"), "utf8")).resolves.toBe("Summarised changes\n");
  await expect(readFile(join(sandbox.outputDir, "producer-transcript.json"), "utf8")).resolves.toContain(
    "task-producer"
  );
  await expect(readFile(join(sandbox.outputDir, "judge-transcript.json"), "utf8")).resolves.toContain("eval-judge");
});

test("parseModelProduceResponse requires output files and output writes reject unsafe paths", async () => {
  expect(() => parseModelProduceResponse(JSON.stringify({ output_files: [] }))).toThrow(
    /Invalid model producer response/
  );
  await expect(applyOutputFiles("/tmp/output", [{ path: "../escape.md", contents: "bad" }])).rejects.toThrow(
    /escapes target directory/
  );
});

test("buildJudgeModelRequest scores only producer output with judge model", async () => {
  const root = await tempProject();
  await writeFixture(root, syntheticConfig, syntheticEvals);
  const evalCase = syntheticEvals.evals[0];
  const request = await buildJudgeModelRequest(
    {
      evalCase,
      track: trackForEval(syntheticConfig, evalCase.eval_type),
      role: "task-producer",
      modelRoles: { judge: "eval-judge" },
      model: { provider: "anthropic", name: "claude-sonnet-4-6" },
      models: { judge: { provider: "anthropic", name: "claude-sonnet-4-6" } },
      sandbox: createEvalSandbox({
        evalId: evalCase.id,
        inputDir: join(root, "input"),
        referenceDir: join(root, "reference"),
        evalsDir: join(root, "evals"),
        outputDir: join(root, "out")
      })
    },
    [{ path: "RESULT.md", contents: "Output\n" }]
  );

  expect(request.system).toBe("eval-judge");
  expect(request.prompt).toContain("Producer output files");
  expect(request.prompt).toContain("Score only the producer output");
});

test("buildJudgeModelRequest bounds large producer outputs before judging", async () => {
  const root = await tempProject();
  await writeFixture(root, syntheticConfig, syntheticEvals);
  const evalCase = syntheticEvals.evals[0];
  const request = await buildJudgeModelRequest(
    {
      evalCase,
      track: trackForEval(syntheticConfig, evalCase.eval_type),
      role: "task-producer",
      model: { provider: "anthropic", name: "claude-sonnet-4-6" },
      sandbox: createEvalSandbox({
        evalId: evalCase.id,
        inputDir: join(root, "input"),
        referenceDir: join(root, "reference"),
        evalsDir: join(root, "evals"),
        outputDir: join(root, "out")
      })
    },
    [{ path: "RESULT.md", contents: "x".repeat(250_000) }]
  );

  expect(request.prompt.length).toBeLessThan(120_000);
  expect(request.prompt).toContain("truncated");
  expect(request.prompt).toContain("judge eval notes-001 producer output files/RESULT.md");
});

test("buildProduceModelRequest fails before provider calls when prompt budget is exceeded", async () => {
  const root = await tempProject();
  await writeFixture(root, syntheticConfig, {
    evals: [
      {
        ...syntheticEvals.evals[0],
        input: { huge: "x".repeat(800_000) }
      }
    ]
  });
  const evalCase = {
    ...syntheticEvals.evals[0],
    input: { huge: "x".repeat(800_000) }
  };

  await expect(
    buildProduceModelRequest({
      evalCase,
      track: trackForEval(syntheticConfig, evalCase.eval_type),
      role: "task-producer",
      model: { provider: "anthropic", name: "claude-sonnet-4-6" },
      sandbox: createEvalSandbox({
        evalId: evalCase.id,
        inputDir: join(root, "input"),
        referenceDir: join(root, "reference"),
        evalsDir: join(root, "evals"),
        outputDir: join(root, "out")
      })
    })
  ).rejects.toThrow(/prompt budget exceeded before producer eval notes-001/);
});

test("ModelSkillResearcher snapshots the skill, applies patch changes, and records transcript", async () => {
  const root = await tempProject();
  await writeFixture(root, syntheticConfig, syntheticEvals);
  const project = await loadProject(root);
  const previousSkillDir = join(root, "previous-skill");
  const candidateSkillDir = join(root, "candidate-skill");
  await mkdir(previousSkillDir, { recursive: true });
  await writeFile(join(previousSkillDir, "SKILL.md"), "# Previous\n");
  await writeFile(join(previousSkillDir, "RESEARCH.md"), "# Old research\n");
  await writeFile(join(previousSkillDir, ".autoresearch-transcript.json"), "{}\n");
  await writeFile(join(previousSkillDir, ".autoresearch-flue-transcript.json"), "{}\n");
  await writeFile(join(previousSkillDir, ".autoresearch-iteration.json"), "{}\n");
  const patch = {
    summary: "Improve the examples.",
    resource_decisions: [
      { path: "SKILL.md", placement: "skill", reason: "Keep the core workflow concise." },
      {
        path: "references/basic.md",
        placement: "reference",
        reason: "Keep detailed examples available on demand."
      },
      { path: "scripts/format.js", placement: "script", reason: "Reuse deterministic formatting logic." },
      { path: "scripts/manual.tool", placement: "script", reason: "Retain a project-specific helper." },
      { path: "assets/template.md", placement: "asset", reason: "Reuse the output template." }
    ],
    changes: [
      { path: "SKILL.md", contents: "# Updated\n" },
      { path: "references/basic.md", contents: "Use concise release notes.\n" },
      { path: "scripts/format.js", contents: "export const format = (value) => String(value).trim();\n" },
      { path: "scripts/manual.tool", contents: "project-specific helper\n" },
      { path: "assets/template.md", contents: "# Release\n\n{{summary}}\n" }
    ]
  };
  const client = new MemoryModelClient(JSON.stringify(patch));
  const researcher = new ModelSkillResearcher(client);

  const modelRequest = await buildResearchModelRequest({
    project,
    iteration: 1,
    previousSkillDir,
    candidateSkillDir,
    baselineScores: [],
    previousScores: [],
    previousAggregate: {
      tracks: [],
      overall: { score: 0, maxScore: 1, normalizedScore: 0, evalCount: 0 }
    }
  });

  expect(modelRequest.prompt).toContain("Current skill files");
  expect(modelRequest.prompt).toContain("# Previous");
  expect(modelRequest.prompt).toContain("Classify every changed file in resource_decisions");
  expect(modelRequest.prompt).toContain("stable domain facts or detailed guidance under references/");
  expect(modelRequest.prompt).toContain("fragile or repeated deterministic logic under scripts/");
  expect(modelRequest.prompt).toContain("reusable output templates or media under assets/");

  await researcher.improve({
    project,
    iteration: 1,
    previousSkillDir,
    candidateSkillDir,
    baselineScores: [],
    previousScores: [],
    previousAggregate: {
      tracks: [],
      overall: { score: 0, maxScore: 1, normalizedScore: 0, evalCount: 0 }
    }
  });

  await expect(readFile(join(candidateSkillDir, "SKILL.md"), "utf8")).resolves.toBe("# Updated\n");
  await expect(readFile(join(candidateSkillDir, "references", "basic.md"), "utf8")).resolves.toBe(
    "Use concise release notes.\n"
  );
  await expect(readFile(join(candidateSkillDir, "scripts", "format.js"), "utf8")).resolves.toContain("trim()");
  await expect(readFile(join(candidateSkillDir, "assets", "template.md"), "utf8")).resolves.toContain("{{summary}}");
  await expect(readFile(join(candidateSkillDir, "RESEARCH.md"), "utf8")).resolves.toContain("Improve the examples.");
  await expect(readFile(join(candidateSkillDir, "RESEARCH.md"), "utf8")).resolves.toContain(
    "`references/basic.md` — reference"
  );
  await expect(readFile(join(candidateSkillDir, "RESEARCH.md"), "utf8")).resolves.toContain(
    "`scripts/format.js` — passed"
  );
  await expect(readFile(join(candidateSkillDir, "RESEARCH.md"), "utf8")).resolves.toContain(
    "`scripts/manual.tool` — skipped"
  );
  await expect(readFile(join(candidateSkillDir, ".autoresearch-transcript.json"), "utf8")).resolves.toContain(
    "SKILL.md"
  );
  await expect(stat(join(candidateSkillDir, ".autoresearch-flue-transcript.json"))).rejects.toMatchObject({
    code: "ENOENT"
  });
  await expect(stat(join(candidateSkillDir, ".autoresearch-iteration.json"))).rejects.toMatchObject({ code: "ENOENT" });
  await expect(readFile(join(candidateSkillDir, "RESEARCH.md"), "utf8")).resolves.not.toContain("Old research");
});

test("buildResearchModelRequest uses progressive seed guidance and regression context", async () => {
  const root = await tempProject();
  await writeFixture(root, { ...syntheticConfig, research_start: "empty" }, syntheticEvals);
  const project = await loadProject(root);
  const previousSkillDir = join(root, "previous-skill");
  const guidanceSkillDir = join(root, "seed-skill");
  const guidanceLedgerPath = join(root, "workspace", "guidance-ledger.json");
  await mkdir(previousSkillDir, { recursive: true });
  await mkdir(guidanceSkillDir, { recursive: true });
  await writeFile(join(previousSkillDir, "SKILL.md"), "# Candidate\n");
  await writeFile(
    join(guidanceSkillDir, "SKILL.md"),
    "# Seed Skill\n\n## Breaking changes\n\nMention risky changes.\n\n## Tone\n\nBe concise.\n"
  );
  await mkdir(join(root, "workspace"), { recursive: true });
  await writeFile(
    guidanceLedgerPath,
    `${JSON.stringify(
      {
        entries: [
          {
            iteration: 1,
            source: "seed-reference/SKILL.md",
            section: "Breaking changes",
            action: "used",
            reason: "The first failure missed risk notes.",
            appliedTo: "SKILL.md"
          }
        ]
      },
      null,
      2
    )}\n`
  );

  const first = await buildResearchModelRequest({
    project,
    iteration: 1,
    previousSkillDir,
    candidateSkillDir: join(root, "candidate-1"),
    guidanceSkillDir,
    guidanceLedgerPath,
    baselineScores: [score("missing-case", "summarise-changelog", "summarise", 1)],
    previousScores: [],
    previousAggregate: {
      tracks: [],
      overall: { score: 0, maxScore: 1, normalizedScore: 0, evalCount: 0 }
    }
  });

  expect(first.prompt).toContain("Guidance ledger");
  expect(first.prompt).toContain("Seed/reference skill index");
  expect(first.prompt).toContain("Breaking changes");
  expect(first.prompt).not.toContain("Mention risky changes.");
  expect(first.prompt).toContain("Prefer the smallest effective change");
  expect(first.prompt).toContain("missing-case: baseline 1/1, previous 0/0");

  const second = await buildResearchModelRequest({
    project,
    iteration: 2,
    previousSkillDir,
    candidateSkillDir: join(root, "candidate-2"),
    guidanceSkillDir,
    guidanceLedgerPath,
    baselineScores: [],
    previousScores: [],
    previousAggregate: {
      tracks: [],
      overall: { score: 0, maxScore: 1, normalizedScore: 0, evalCount: 0 }
    }
  });

  expect(second.prompt).toContain("Guidance ledger");
  expect(second.prompt).toContain("Seed/reference skill index");
  expect(second.prompt).toContain("Breaking changes");
  expect(second.prompt).not.toContain("Mention risky changes.");
  expect(second.prompt).toContain("None requested yet.");
  expect(second.prompt).toContain(
    'add a guidance entry with action "requested" and source "seed-reference/<path from the index>"'
  );
  expect(second.prompt).not.toContain("available under ./seed-reference");

  // A "requested" ledger entry makes the next prompt carry that seed file in full.
  await writeFile(
    guidanceLedgerPath,
    JSON.stringify({
      entries: [
        { iteration: 2, source: "seed-reference/SKILL.md", action: "requested", reason: "Risk notes still fail." }
      ]
    })
  );
  const third = await buildResearchModelRequest({
    project,
    iteration: 3,
    previousSkillDir,
    candidateSkillDir: join(root, "candidate-3"),
    guidanceSkillDir,
    guidanceLedgerPath,
    baselineScores: [],
    previousScores: [],
    previousAggregate: {
      tracks: [],
      overall: { score: 0, maxScore: 1, normalizedScore: 0, evalCount: 0 }
    }
  });
  expect(third.prompt).toContain("Mention risky changes.");
  expect(third.prompt).not.toContain("None requested yet.");
});

test("ModelSkillResearcher appends guidance decisions to the ledger", async () => {
  const root = await tempProject();
  await writeFixture(root, syntheticConfig, syntheticEvals);
  const project = await loadProject(root);
  const previousSkillDir = join(root, "previous-skill");
  const candidateSkillDir = join(root, "candidate-skill");
  const guidanceLedgerPath = join(root, "workspace", "guidance-ledger.json");
  await mkdir(previousSkillDir, { recursive: true });
  await writeFile(join(previousSkillDir, "SKILL.md"), "# Previous\n");
  const client = new MemoryModelClient(
    JSON.stringify({
      summary: "Apply relevant seed guidance.",
      guidance: [
        {
          source: "seed-reference/SKILL.md",
          section: "Breaking changes",
          action: "used",
          reason: "Judge rationale called out missing breaking-change risk.",
          appliedTo: "SKILL.md"
        }
      ],
      resource_decisions: [{ path: "SKILL.md", placement: "skill", reason: "Apply the core guidance." }],
      changes: [{ path: "SKILL.md", contents: "# Updated\n" }]
    })
  );
  const researcher = new ModelSkillResearcher(client);

  await researcher.improve({
    project,
    iteration: 2,
    previousSkillDir,
    candidateSkillDir,
    guidanceLedgerPath,
    baselineScores: [],
    previousScores: [],
    previousAggregate: {
      tracks: [],
      overall: { score: 0, maxScore: 1, normalizedScore: 0, evalCount: 0 }
    }
  });

  await expect(readGuidanceLedger(guidanceLedgerPath)).resolves.toMatchObject({
    entries: [
      {
        iteration: 2,
        source: "seed-reference/SKILL.md",
        section: "Breaking changes",
        action: "used"
      }
    ]
  });
});

test("readGuidanceLedger reports invalid ledger files with context", async () => {
  const root = await tempProject();
  const guidanceLedgerPath = join(root, "workspace", "guidance-ledger.json");
  await mkdir(join(root, "workspace"), { recursive: true });
  await writeFile(guidanceLedgerPath, "{not json");

  await expect(readGuidanceLedger(guidanceLedgerPath)).rejects.toThrow(/Could not read guidance ledger/);
});

test("parseSkillResearchPatch rejects non-JSON responses and unsafe paths fail during research", async () => {
  expect(() => parseSkillResearchPatch("plain text")).toThrow(/not valid JSON/);

  const root = await tempProject();
  await writeFixture(root, syntheticConfig, syntheticEvals);
  const project = await loadProject(root);
  const previousSkillDir = join(root, "previous-skill");
  const candidateSkillDir = join(root, "candidate-skill");
  await mkdir(previousSkillDir, { recursive: true });
  await writeFile(join(previousSkillDir, "SKILL.md"), "# Previous\n");
  const client = new MemoryModelClient(
    JSON.stringify({ summary: "bad", changes: [{ path: "../escape.md", contents: "bad" }] })
  );
  const researcher = new ModelSkillResearcher(client);

  await expect(
    researcher.improve({
      project,
      iteration: 1,
      previousSkillDir,
      candidateSkillDir,
      baselineScores: [],
      previousScores: [],
      previousAggregate: {
        tracks: [],
        overall: { score: 0, maxScore: 1, normalizedScore: 0, evalCount: 0 }
      }
    })
  ).rejects.toThrow(/escapes target directory/);
  await expect(stat(candidateSkillDir)).rejects.toMatchObject({ code: "ENOENT" });
});

test("validateSkillResearchPatch requires complete, path-consistent resource decisions when reported", () => {
  const root = "/tmp/candidate-skill";
  const patch = parseSkillResearchPatch(
    JSON.stringify({
      summary: "Split stable detail from the core instructions.",
      resource_decisions: [
        { path: "references/rules.md", placement: "script", reason: "Incorrect category for this path." }
      ],
      changes: [
        { path: "SKILL.md", contents: "# Skill\n" },
        { path: "references/rules.md", contents: "# Rules\n" }
      ]
    })
  );

  expect(() => validateSkillResearchPatch(root, patch)).toThrow(/uses placement "script", expected "reference"/);

  const missing = parseSkillResearchPatch(
    JSON.stringify({
      summary: "Report only one of two placement decisions.",
      resource_decisions: [{ path: "SKILL.md", placement: "skill", reason: "Core workflow." }],
      changes: [
        { path: "SKILL.md", contents: "# Skill\n" },
        { path: "assets/template.md", contents: "Template\n" }
      ]
    })
  );
  expect(() => validateSkillResearchPatch(root, missing)).toThrow(
    /missing resource decisions for: assets\/template.md/
  );

  const omitted = parseSkillResearchPatch(
    JSON.stringify({
      summary: "Omit all placement decisions.",
      changes: [{ path: "SKILL.md", contents: "# Skill\n" }]
    })
  );
  expect(() => validateSkillResearchPatch(root, omitted)).toThrow(/missing resource decisions for: SKILL.md/);
});

test("validateChangedScripts records failed syntax checks without executing generated code", async () => {
  const root = await tempProject();
  await mkdir(join(root, "scripts"));
  await writeFile(join(root, "scripts", "broken.js"), "const = ;\n");
  const patch = parseSkillResearchPatch(
    JSON.stringify({
      summary: "Add deterministic logic.",
      resource_decisions: [{ path: "scripts/broken.js", placement: "script", reason: "Reuse deterministic logic." }],
      changes: [{ path: "scripts/broken.js", contents: "const = ;\n" }]
    })
  );

  await expect(validateChangedScripts(root, patch)).resolves.toMatchObject([
    {
      path: "scripts/broken.js",
      status: "failed",
      note: expect.stringContaining("syntax validation failed")
    }
  ]);
});

test.each(["ts", "mts", "cts"])("validateChangedScripts parses valid .%s TypeScript syntax", async (extension) => {
  const root = await tempProject();
  await mkdir(join(root, "scripts"));
  const relativePath = `scripts/valid.${extension}`;
  const contents = "interface Result { readonly value: number }\nconst result = { value: 1 } satisfies Result;\n";
  await writeFile(join(root, relativePath), contents);
  const patch = parseSkillResearchPatch(
    JSON.stringify({
      summary: "Add typed deterministic logic.",
      resource_decisions: [{ path: relativePath, placement: "script", reason: "Reuse deterministic logic." }],
      changes: [{ path: relativePath, contents }]
    })
  );

  await expect(validateChangedScripts(root, patch)).resolves.toEqual([
    {
      path: relativePath,
      status: "passed",
      validator: "TypeScript parser",
      note: "Focused syntax validation passed."
    }
  ]);
});

test("validateChangedScripts passes shell metacharacters as literal path arguments", async () => {
  const root = await tempProject();
  const scriptPath = "scripts/check; echo not-a-command.js";
  await mkdir(join(root, "scripts"));
  await writeFile(join(root, scriptPath), "const valid = true;\n");
  const patch = parseSkillResearchPatch(
    JSON.stringify({
      summary: "Add a script whose path contains shell metacharacters.",
      resource_decisions: [{ path: scriptPath, placement: "script", reason: "Exercise literal arguments." }],
      changes: [{ path: scriptPath, contents: "const valid = true;\n" }]
    })
  );

  const results = await validateChangedScripts(root, patch);

  expect(results).toMatchObject([
    {
      path: scriptPath,
      status: "passed",
      validator: "node --check"
    }
  ]);
  expect(JSON.stringify(results)).not.toContain(root);
});

test("AnthropicMessagesClient posts messages request and extracts text response", async () => {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const fetchStub: typeof fetch = async (url, init) => {
    calls.push({ url: String(url), init: init ?? {} });
    return new Response(
      JSON.stringify({
        content: [{ type: "text", text: "Done" }],
        usage: { input_tokens: 12, output_tokens: 3 }
      }),
      {
        status: 200
      }
    );
  };
  const client = new AnthropicMessagesClient({ apiKey: "test-key", fetch: fetchStub });

  const result = await client.complete({
    model: { provider: "anthropic", name: "claude-sonnet-4-6" },
    system: "system prompt",
    prompt: "user prompt"
  });

  expect(result).toMatchObject({ text: "Done", usage: { inputTokens: 12, outputTokens: 3 } });
  expect(calls[0].url).toBe("https://api.anthropic.com/v1/messages");
  expect((calls[0].init.headers as Record<string, string>)["x-api-key"]).toBe("test-key");
  expect(JSON.parse(String(calls[0].init.body))).toMatchObject({
    model: "claude-sonnet-4-6",
    system: "system prompt",
    messages: [{ role: "user", content: "user prompt" }]
  });
});

test("AnthropicMessagesClient retries rate limits and aborts a timed-out attempt", async () => {
  let attempts = 0;
  const retryingFetch: typeof fetch = async () => {
    attempts += 1;
    if (attempts === 1) return new Response("busy", { status: 429, headers: { "retry-after": "0" } });
    return new Response(JSON.stringify({ content: [{ type: "text", text: "Recovered" }] }), { status: 200 });
  };
  const request = {
    model: { provider: "anthropic" as const, name: "claude-sonnet-4-6" },
    system: "system prompt",
    prompt: "user prompt"
  };

  await expect(
    new AnthropicMessagesClient({ apiKey: "test-key", fetch: retryingFetch, maxAttempts: 2 }).complete(request)
  ).resolves.toMatchObject({ text: "Recovered" });
  expect(attempts).toBe(2);

  const hangingFetch: typeof fetch = async (_url, init) =>
    new Promise((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true });
    });
  await expect(
    new AnthropicMessagesClient({ apiKey: "test-key", fetch: hangingFetch, timeoutMs: 5, maxAttempts: 1 }).complete(
      request
    )
  ).rejects.toThrow("Anthropic request timed out");

  let backoffAttempts = 0;
  const backoffFetch: typeof fetch = async () => {
    backoffAttempts += 1;
    return new Response("busy", { status: 503, headers: { "retry-after": "5" } });
  };
  const controller = new AbortController();
  const completion = new AnthropicMessagesClient({ apiKey: "test-key", fetch: backoffFetch }).complete({
    ...request,
    signal: controller.signal
  });
  await vi.waitFor(() => expect(backoffAttempts).toBe(1));
  controller.abort(new Error("caller cancelled"));
  await expect(completion).rejects.toThrow("caller cancelled");
  expect(backoffAttempts).toBe(1);
});

test("AnthropicMessagesClient sends the configured output limit and defaults to 4096", async () => {
  const bodies: Array<{ max_tokens: number }> = [];
  const fetchStub: typeof fetch = async (_url, init) => {
    bodies.push(JSON.parse(String(init?.body)));
    return new Response(JSON.stringify({ content: [{ type: "text", text: "Done" }] }), { status: 200 });
  };
  const request = {
    model: { provider: "anthropic" as const, name: "claude-sonnet-4-6" },
    system: "",
    prompt: "user prompt"
  };

  await new AnthropicMessagesClient({ apiKey: "test-key", fetch: fetchStub }).complete(request);
  await new AnthropicMessagesClient({
    apiKey: "test-key",
    fetch: fetchStub,
    ...anthropicClientLimits({ model_limits: { max_output_tokens: 16_000 } })
  }).complete(request);

  expect(bodies.map((body) => body.max_tokens)).toEqual([4096, 16_000]);
});

test("anthropicClientLimits converts the configured timeout to milliseconds and leaves unset limits out", () => {
  expect(anthropicClientLimits({})).toEqual({});
  expect(anthropicClientLimits({ model_limits: { request_timeout_seconds: 300 } })).toEqual({ timeoutMs: 300_000 });
});

test("AnthropicMessagesClient names the config field when the response was cut off at the output limit", async () => {
  const fetchStub: typeof fetch = async () =>
    new Response(
      JSON.stringify({ content: [{ type: "text", text: '{"output_files": [' }], stop_reason: "max_tokens" }),
      {
        status: 200
      }
    );

  await expect(
    new AnthropicMessagesClient({ apiKey: "test-key", fetch: fetchStub, maxTokens: 512 }).complete({
      model: { provider: "anthropic", name: "claude-sonnet-4-6" },
      system: "",
      prompt: "user prompt",
      phase: "producer"
    })
  ).rejects.toThrow(
    "Anthropic response for producer was cut off at the 512 output token limit. Raise model_limits.max_output_tokens in config.json."
  );
});

test("buildProduceModelRequest stops on a symlink in a mounted directory instead of leaving the file out", async () => {
  const root = await tempProject();
  await writeFixture(root, syntheticConfig, syntheticEvals);
  await writeFile(join(root, "outside.md"), "Shared style guide.\n");
  await mkdir(join(root, "reference", "guides"), { recursive: true });
  await symlink(join(root, "outside.md"), join(root, "reference", "guides", "style.md"));

  const evalCase = syntheticEvals.evals[0];
  await expect(
    buildProduceModelRequest({
      evalCase,
      track: trackForEval(syntheticConfig, evalCase.eval_type),
      role: "task-producer",
      model: { provider: "anthropic", name: "claude-sonnet-4-6" },
      sandbox: createEvalSandbox({
        evalId: evalCase.id,
        inputDir: join(root, "input"),
        referenceDir: join(root, "reference"),
        evalsDir: join(root, "evals"),
        outputDir: join(root, "out")
      })
    })
  ).rejects.toThrow(/Mounted directory must not contain a symlink: reference[/\\]guides[/\\]style\.md/u);
});

test("buildResearchModelRequest stops on a symlinked directory in the guidance skill", async () => {
  const root = await tempProject();
  await writeFixture(root, syntheticConfig, syntheticEvals);
  const project = await loadProject(root);
  const previousSkillDir = join(root, "previous-skill");
  const guidanceSkillDir = join(root, "guidance-skill");
  await mkdir(previousSkillDir, { recursive: true });
  await mkdir(guidanceSkillDir, { recursive: true });
  await writeFile(join(previousSkillDir, "SKILL.md"), "# Candidate\n");
  await writeFile(join(guidanceSkillDir, "SKILL.md"), "# Guidance\n");
  await symlink(join(root, "reference"), join(guidanceSkillDir, "linked-references"));

  await expect(
    buildResearchModelRequest({
      project,
      iteration: 1,
      previousSkillDir,
      candidateSkillDir: join(root, "candidate-1"),
      guidanceSkillDir,
      baselineScores: [],
      previousScores: [],
      previousAggregate: {
        tracks: [],
        overall: { score: 0, maxScore: 1, normalizedScore: 0, evalCount: 0 }
      }
    })
  ).rejects.toThrow(/Mounted directory must not contain a symlink: seed-reference[/\\]linked-references/u);
});

test("model_limits rejects a timeout longer than a timer can hold", () => {
  const parse = (seconds: number) =>
    parseWithSchema(
      ProjectConfigSchema,
      { ...syntheticConfig, model_limits: { request_timeout_seconds: seconds } },
      "config.json"
    );
  expect(parse(2_147_483).model_limits?.request_timeout_seconds).toBe(2_147_483);
  expect(() => parse(2_147_484)).toThrow();
});

test("a response cut off at the output limit is still counted toward the run's cost", async () => {
  const root = await tempProject();
  await writeFixture(root, syntheticConfig, syntheticEvals);
  const project = await loadProject(root);
  const evalCase = syntheticEvals.evals[0];
  const usage = { inputTokens: 1200, outputTokens: 512 };
  const client: ModelClient = {
    async complete() {
      throw new TruncatedModelResponseError("cut off", usage);
    }
  };
  const costTracker = new ModelRunCostTracker(createModelCallPreview(project, { withBaseline: false }));

  await expect(
    new ModelEvalAgent(client).run({
      evalCase,
      track: trackForEval(syntheticConfig, evalCase.eval_type),
      role: "task-producer",
      model: { provider: "anthropic", name: "claude-sonnet-4-6" },
      costTracker,
      sandbox: createEvalSandbox({
        evalId: evalCase.id,
        inputDir: join(root, "input"),
        referenceDir: join(root, "reference"),
        evalsDir: join(root, "evals"),
        outputDir: join(root, "out")
      })
    })
  ).rejects.toThrow("cut off");

  expect(costTracker.summary().actual.totalCalls).toBe(1);
});

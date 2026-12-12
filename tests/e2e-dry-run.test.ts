import { mkdir, readFile, stat, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  ModelClient,
  ModelCompletion,
  ModelEvalAgent,
  ModelRequest,
  ModelSkillResearcher
} from "../packages/skills-autoresearch/src/model-agent.js";
import { orchestrateBaseline } from "../packages/skills-autoresearch/src/orchestrator.js";
import { score, syntheticConfig, syntheticEvals, tempProject, writeFixture } from "./helpers.js";

class QueueModelClient implements ModelClient {
  requests: ModelRequest[] = [];

  constructor(private readonly responses: ModelCompletion[]) {}

  async complete(request: ModelRequest): Promise<ModelCompletion> {
    this.requests.push(request);
    const response = this.responses.shift();
    if (!response) {
      throw new Error("No queued model response");
    }
    return response;
  }
}

test("dry run executes baseline, applies a candidate skill patch, and scores one iteration", async () => {
  const root = await tempProject();
  const config = {
    ...syntheticConfig,
    target_score: 0.8,
    max_iterations: 1
  };
  await writeFixture(root, config, syntheticEvals);

  const seedSkillDir = join(root, "seed-skill");
  await mkdir(seedSkillDir, { recursive: true });
  await writeFile(join(seedSkillDir, "SKILL.md"), "# Release Summary\n\nSummarise changes briefly.\n");

  const evalCase = syntheticEvals.evals[0];
  const client = new QueueModelClient([
    JSON.stringify({
      output_files: [{ path: "RESULT.md", contents: "Baseline summary was too thin.\n" }]
    }),
    JSON.stringify(score(evalCase.id, evalCase.eval_type, "summarise", 0.4)),
    JSON.stringify({
      summary: "Add concrete output guidance.",
      resource_decisions: [
        { path: "SKILL.md", placement: "skill", reason: "Keep the core procedure always available." },
        {
          path: "references/risk-guidance.md",
          placement: "reference",
          reason: "Load detailed risk guidance only when a changelog needs it."
        }
      ],
      changes: [
        {
          path: "SKILL.md",
          contents:
            "# Release Summary\n\nSummarise changes with concrete user-facing impact. Read references/risk-guidance.md when risk or migration impact is present.\n"
        },
        {
          path: "references/risk-guidance.md",
          contents: "Describe compatibility impact, migration steps, and verification guidance.\n"
        }
      ]
    }),
    JSON.stringify({
      output_files: [{ path: "RESULT.md", contents: "Improved summary with impact and risk notes.\n" }]
    }),
    JSON.stringify(score(evalCase.id, evalCase.eval_type, "summarise", 0.9))
  ]);

  const result = await orchestrateBaseline({
    projectRoot: root,
    agent: new ModelEvalAgent(client),
    researcher: new ModelSkillResearcher(client),
    runResearch: true,
    seedSkillDir
  });

  expect(result.completedIterations).toBe(1);
  expect(result.aggregate.overall.normalizedScore).toBe(0.9);
  expect(result.events.at(-1)).toMatchObject({ type: "target-score-reached", iteration: 1 });
  expect(result.events).toContainEqual({
    type: "eval-started",
    phase: "baseline",
    evalId: evalCase.id,
    index: 1,
    total: 1
  });
  expect(result.events).toContainEqual({
    type: "eval-completed",
    phase: "iteration",
    iteration: 1,
    evalId: evalCase.id,
    index: 1,
    total: 1,
    outputDir: join(root, "workspace", "iterations", "1", "outputs", evalCase.id)
  });
  expect(client.requests.map((request) => request.system)).toEqual(
    [
      ["baseline producer", "task-producer"],
      ["baseline judge", "eval-judge"],
      ["researcher", "skill-builder"],
      ["candidate producer", "task-producer"],
      ["candidate judge", "eval-judge"]
    ].map(([, system]) => system)
  );

  await expect(readFile(join(root, "workspace", "baseline", evalCase.id, "RESULT.md"), "utf8")).resolves.toBe(
    "Baseline summary was too thin.\n"
  );
  await expect(readFile(join(root, "workspace", "iterations", "1", "skill", "SKILL.md"), "utf8")).resolves.toContain(
    "concrete user-facing impact"
  );
  await expect(
    readFile(join(root, "workspace", "iterations", "1", "skill", "references", "risk-guidance.md"), "utf8")
  ).resolves.toContain("migration steps");
  await expect(readFile(join(root, "workspace", "iterations", "1", "skill", "RESEARCH.md"), "utf8")).resolves.toContain(
    "`references/risk-guidance.md` — reference"
  );
  await expect(
    readFile(join(root, "workspace", "iterations", "1", "outputs", evalCase.id, "RESULT.md"), "utf8")
  ).resolves.toBe("Improved summary with impact and risk notes.\n");
  await expect(
    readFile(join(root, "workspace", "iterations", "1", "skill", ".autoresearch-transcript.json"), "utf8")
  ).resolves.toContain("Add concrete output guidance");
});

test("dry run previews, tracks, persists, and stops after the observed budget is reached", async () => {
  const root = await tempProject();
  const config = {
    ...syntheticConfig,
    target_score: 0.8,
    max_iterations: 2,
    budget_usd: 0.01
  };
  await writeFixture(root, config, syntheticEvals);

  const seedSkillDir = join(root, "seed-skill");
  await mkdir(seedSkillDir, { recursive: true });
  await writeFile(join(seedSkillDir, "SKILL.md"), "# Release Summary\n");

  const evalCase = syntheticEvals.evals[0];
  const client = new QueueModelClient([
    {
      text: JSON.stringify({
        output_files: [{ path: "RESULT.md", contents: "Baseline summary was too thin.\n" }]
      }),
      usage: { inputTokens: 10, outputTokens: 10 }
    },
    {
      text: JSON.stringify(score(evalCase.id, evalCase.eval_type, "summarise", 0.4)),
      usage: { inputTokens: 10, outputTokens: 10 }
    },
    {
      text: JSON.stringify({
        summary: "Add concrete output guidance.",
        resource_decisions: [{ path: "SKILL.md", placement: "skill", reason: "Improve the core instructions." }],
        changes: [
          {
            path: "SKILL.md",
            contents: "# Release Summary\n\nSummarise changes with concrete user-facing impact and risk notes.\n"
          }
        ]
      }),
      usage: { inputTokens: 2_000, outputTokens: 1_000 }
    }
  ]);

  const result = await orchestrateBaseline({
    projectRoot: root,
    agent: new ModelEvalAgent(client),
    researcher: new ModelSkillResearcher(client),
    runResearch: true,
    seedSkillDir
  });

  expect(result.completedIterations).toBe(0);
  expect(result.events[1]).toMatchObject({
    type: "cost-preview",
    summary: {
      budgetUsd: 0.01,
      planned: {
        totalCalls: 8,
        calls: {
          baseline_producer: 1,
          baseline_judge: 1,
          researcher: 2,
          iteration_producer: 2,
          iteration_judge: 2
        }
      }
    }
  });
  expect(result.events).toContainEqual({
    type: "budget-reached",
    budgetUsd: 0.01,
    actualCostUsd: result.cost.actual.costUsd,
    completedIterations: 0
  });
  expect(result.cost.actual.calls).toMatchObject({
    baseline_producer: 1,
    baseline_judge: 1,
    researcher: 1,
    iteration_producer: 0,
    iteration_judge: 0
  });
  expect(result.cost.actual.costUsd).toBeGreaterThan(0.01);
  await expect(readFile(join(root, "workspace", "cost-summary.json"), "utf8")).resolves.toContain("baseline_producer");
});

test("baseline generation refuses to start over existing baseline artifacts before any model call", async () => {
  const root = await tempProject();
  await writeFixture(root, syntheticConfig, syntheticEvals);
  const baselineDir = join(root, "workspace", "baseline");
  await mkdir(baselineDir, { recursive: true });
  await writeFile(join(baselineDir, "scores-0.json"), "{}\n");
  await mkdir(join(baselineDir, syntheticEvals.evals[0].id));
  const client = new QueueModelClient([]);

  await expect(orchestrateBaseline({ projectRoot: root, agent: new ModelEvalAgent(client) })).rejects.toThrow(
    /workspace\/baseline already contains artifacts \(notes-001, scores-0\.json\).*--resume/su
  );
  expect(client.requests).toHaveLength(0);
});

test("baseline generation ignores files the harness does not write", async () => {
  const root = await tempProject();
  await writeFixture(root, syntheticConfig, syntheticEvals);
  await mkdir(join(root, "workspace", "baseline"), { recursive: true });
  await writeFile(join(root, "workspace", "baseline", ".DS_Store"), "");
  const evalCase = syntheticEvals.evals[0];
  const client = new QueueModelClient([
    JSON.stringify({ output_files: [{ path: "RESULT.md", contents: "Summary\n" }] }),
    JSON.stringify(score(evalCase.id, evalCase.eval_type, "summarise", 1))
  ]);

  const result = await orchestrateBaseline({ projectRoot: root, agent: new ModelEvalAgent(client) });

  expect(result.baselineScores).toHaveLength(1);
  expect(client.requests).toHaveLength(2);
});

test("a generated baseline writes its summary and imports cleanly on the next run", async () => {
  const root = await tempProject();
  await writeFixture(root, syntheticConfig, syntheticEvals);
  const evalCase = syntheticEvals.evals[0];
  const client = new QueueModelClient([
    JSON.stringify({ output_files: [{ path: "RESULT.md", contents: "Summary\n" }] }),
    JSON.stringify(score(evalCase.id, evalCase.eval_type, "summarise", 0.5))
  ]);

  const generated = await orchestrateBaseline({ projectRoot: root, agent: new ModelEvalAgent(client) });
  const summary = JSON.parse(await readFile(join(root, "workspace", "baseline", "summary.json"), "utf8")) as unknown;
  const imported = await orchestrateBaseline({ projectRoot: root, withBaseline: true });

  expect(summary).toEqual(generated.aggregate);
  expect(imported.baselineScores).toEqual(generated.baselineScores);
  expect(client.requests).toHaveLength(2);
});

test("research refuses a seed skill that contains a symlink before any model call", async () => {
  const root = await tempProject();
  await writeFixture(root, { ...syntheticConfig, target_score: 0.8, max_iterations: 1 }, syntheticEvals);
  const seedSkillDir = join(root, "seed-skill");
  await mkdir(seedSkillDir, { recursive: true });
  await writeFile(join(seedSkillDir, "SKILL.md"), "# Release Summary\n");
  await writeFile(join(root, "outside.md"), "Outside the skill.\n");
  await symlink(join(root, "outside.md"), join(seedSkillDir, "linked.md"));

  const client = new QueueModelClient([]);

  await expect(
    orchestrateBaseline({
      projectRoot: root,
      agent: new ModelEvalAgent(client),
      researcher: new ModelSkillResearcher(client),
      runResearch: true,
      seedSkillDir
    })
  ).rejects.toThrow(/Skill directory must not contain a symlink: .*linked\.md/u);

  expect(client.requests).toHaveLength(0);
  await expect(stat(join(root, "workspace", "baseline"))).rejects.toMatchObject({ code: "ENOENT" });
});

test("research reports a missing seed skill before any model call", async () => {
  const root = await tempProject();
  await writeFixture(root, { ...syntheticConfig, target_score: 0.8, max_iterations: 1 }, syntheticEvals);
  const client = new QueueModelClient([]);

  await expect(
    orchestrateBaseline({
      projectRoot: root,
      agent: new ModelEvalAgent(client),
      researcher: new ModelSkillResearcher(client),
      runResearch: true,
      seedSkillDir: join(root, "missing-skill")
    })
  ).rejects.toThrow(/Seed skill directory was not found/u);

  expect(client.requests).toHaveLength(0);
  await expect(stat(join(root, "workspace", "baseline"))).rejects.toMatchObject({ code: "ENOENT" });
});

test("a baseline-only run does not need a seed skill", async () => {
  const root = await tempProject();
  await writeFixture(root, syntheticConfig, syntheticEvals);
  const evalCase = syntheticEvals.evals[0];
  const client = new QueueModelClient([
    JSON.stringify({ output_files: [{ path: "RESULT.md", contents: "Baseline summary.\n" }] }),
    JSON.stringify(score(evalCase.id, evalCase.eval_type, "summarise", 0.4))
  ]);

  const result = await orchestrateBaseline({
    projectRoot: root,
    agent: new ModelEvalAgent(client),
    runResearch: false
  });

  expect(result.aggregate.overall.normalizedScore).toBe(0.4);
});

test("research rejects a seed or guidance path that is a file before any model call", async () => {
  const root = await tempProject();
  await writeFixture(root, { ...syntheticConfig, target_score: 0.8, max_iterations: 1 }, syntheticEvals);
  const seedSkillDir = join(root, "seed-skill");
  await mkdir(seedSkillDir, { recursive: true });
  await writeFile(join(seedSkillDir, "SKILL.md"), "# Release Summary\n");
  const file = join(root, "SKILL.md");
  await writeFile(file, "# A file, not a skill directory\n");
  const client = new QueueModelClient([]);
  const run = (skills: { seedSkillDir: string; guidanceSkillDir?: string }) =>
    orchestrateBaseline({
      projectRoot: root,
      agent: new ModelEvalAgent(client),
      researcher: new ModelSkillResearcher(client),
      runResearch: true,
      ...skills
    });

  await expect(run({ seedSkillDir: file })).rejects.toThrow(/Seed skill directory is not a directory/u);
  await expect(run({ seedSkillDir, guidanceSkillDir: file })).rejects.toThrow(
    /Guidance skill directory is not a directory/u
  );
  expect(client.requests).toHaveLength(0);
});

test("a budget with a model the harness cannot price fails before any model call", async () => {
  const root = await tempProject();
  await writeFixture(
    root,
    {
      ...syntheticConfig,
      budget_usd: 1,
      models: { judge: { provider: "anthropic", name: "claude-unpriced-test-model" } }
    },
    syntheticEvals
  );
  const client = new QueueModelClient([]);

  await expect(orchestrateBaseline({ projectRoot: root, agent: new ModelEvalAgent(client) })).rejects.toThrow(
    "Cannot enforce the $1.00 budget: the harness has no price for judge (anthropic/claude-unpriced-test-model)"
  );
  expect(client.requests).toEqual([]);
  await expect(stat(join(root, "workspace"))).rejects.toMatchObject({ code: "ENOENT" });
});

test("an unpriced model is allowed without a budget, and when the runtime reports cost itself", async () => {
  const config = {
    ...syntheticConfig,
    model: { provider: "anthropic" as const, name: "claude-unpriced-test-model" }
  };
  const evalCase = syntheticEvals.evals[0];
  const responses = (): ModelCompletion[] => [
    { text: JSON.stringify({ output_files: [{ path: "RESULT.md", contents: "Summary.\n" }] }) },
    { text: JSON.stringify(score(evalCase.id, evalCase.eval_type, "summarise", 0.4)) }
  ];

  const noBudgetRoot = await tempProject();
  await writeFixture(noBudgetRoot, config, syntheticEvals);
  await expect(
    orchestrateBaseline({ projectRoot: noBudgetRoot, agent: new ModelEvalAgent(new QueueModelClient(responses())) })
  ).resolves.toMatchObject({ baselineScores: [{ total_score: 0.4 }] });

  const providerCostRoot = await tempProject();
  await writeFixture(providerCostRoot, { ...config, budget_usd: 1 }, syntheticEvals);
  await expect(
    orchestrateBaseline({
      projectRoot: providerCostRoot,
      costSource: "provider-reported",
      agent: new ModelEvalAgent(new QueueModelClient(responses()))
    })
  ).resolves.toMatchObject({ baselineScores: [{ total_score: 0.4 }] });
});

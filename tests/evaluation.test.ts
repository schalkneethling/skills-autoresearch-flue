import { lstat, mkdir, readFile, stat, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { evaluateSkill } from "../packages/skills-autoresearch/src/evaluation.js";
import {
  ModelClient,
  ModelCompletion,
  ModelEvalAgent,
  ModelRequest
} from "../packages/skills-autoresearch/src/model-agent.js";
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

const evalCase = syntheticEvals.evals[0];

function producerThenJudge(totalScore: number): ModelCompletion[] {
  return [
    JSON.stringify({ output_files: [{ path: "RESULT.md", contents: "Summary\n" }] }),
    JSON.stringify(score(evalCase.id, evalCase.eval_type, "summarise", totalScore))
  ];
}

async function projectWithSkill(skillName = "seed-skill"): Promise<{ root: string; skillDir: string }> {
  const root = await tempProject();
  await writeFixture(root, { ...syntheticConfig, origin_skill: skillName }, syntheticEvals);
  const skillDir = join(root, skillName);
  await mkdir(skillDir, { recursive: true });
  await writeFile(join(skillDir, "SKILL.md"), "# Fixed skill\n\nUnchanged guidance marker.\n");
  return { root, skillDir };
}

test("evaluateSkill scores the unchanged skill and persists an auditable evaluation", async () => {
  const { root, skillDir } = await projectWithSkill();
  const client = new QueueModelClient(producerThenJudge(0.5));

  const result = await evaluateSkill({ projectRoot: root, agent: new ModelEvalAgent(client) });

  const evaluationDir = join(root, "workspace", "evaluations", "seed-skill");
  expect(result.label).toBe("seed-skill");
  expect(result.evaluationDir).toBe(evaluationDir);
  expect(result.skillDir).toBe(skillDir);
  expect(result.aggregate.overall.normalizedScore).toBe(0.5);
  expect(client.requests).toHaveLength(2);
  expect(client.requests[0].prompt).toContain("Unchanged guidance marker.");
  expect(client.requests[0].prompt).toContain("Target skill:");

  await expect(readFile(join(evaluationDir, "skill", "SKILL.md"), "utf8")).resolves.toContain(
    "Unchanged guidance marker."
  );
  await expect(readFile(join(skillDir, "SKILL.md"), "utf8")).resolves.toBe(
    "# Fixed skill\n\nUnchanged guidance marker.\n"
  );
  expect(JSON.parse(await readFile(join(evaluationDir, "scores-0.json"), "utf8"))).toEqual(result.scores[0]);
  expect(JSON.parse(await readFile(join(evaluationDir, "summary.json"), "utf8"))).toEqual(result.aggregate);
  expect(JSON.parse(await readFile(join(evaluationDir, "cost-summary.json"), "utf8"))).toMatchObject({
    planned: { calls: { researcher: 0, iteration_producer: 1, iteration_judge: 1 }, totalCalls: 2 },
    actual: { totalCalls: 2 }
  });
  await expect(readFile(join(evaluationDir, "outputs", evalCase.id, "RESULT.md"), "utf8")).resolves.toBe("Summary\n");
  await expect(stat(join(root, "workspace", "iterations"))).rejects.toMatchObject({ code: "ENOENT" });
  expect(result.events.map((event) => event.type)).toEqual([
    "project-loaded",
    "cost-preview",
    "evaluation-started",
    "eval-started",
    "eval-completed",
    "evaluation-scored"
  ]);
});

test("evaluateSkill takes an explicit skill directory and label", async () => {
  const { root } = await projectWithSkill();
  const otherSkill = join(root, "other-skill");
  await mkdir(otherSkill, { recursive: true });
  await writeFile(join(otherSkill, "SKILL.md"), "# Other skill\n");
  const client = new QueueModelClient(producerThenJudge(1));

  const result = await evaluateSkill({
    projectRoot: root,
    skillDir: otherSkill,
    label: "other-run-2",
    agent: new ModelEvalAgent(client)
  });

  expect(result.evaluationDir).toBe(join(root, "workspace", "evaluations", "other-run-2"));
  expect(client.requests[0].prompt).toContain("# Other skill");
});

test("evaluateSkill refuses an existing label before any model call", async () => {
  const { root } = await projectWithSkill();
  await mkdir(join(root, "workspace", "evaluations", "seed-skill"), { recursive: true });
  const client = new QueueModelClient([]);

  await expect(evaluateSkill({ projectRoot: root, agent: new ModelEvalAgent(client) })).rejects.toThrow(
    /evaluation "seed-skill" already exists.*--label/su
  );
  expect(client.requests).toHaveLength(0);
});

test("evaluateSkill rejects labels that are not a single safe path segment", async () => {
  const { root } = await projectWithSkill();
  const agent = new ModelEvalAgent(new QueueModelClient([]));

  for (const label of ["../escape", "a/b", "", ".hidden", "with space"]) {
    await expect(evaluateSkill({ projectRoot: root, label, agent })).rejects.toThrow(/Evaluation label/u);
  }
});

test("evaluateSkill reports a missing skill directory before any model call", async () => {
  const root = await tempProject();
  await writeFixture(root, { ...syntheticConfig, origin_skill: "missing-skill" }, syntheticEvals);
  const client = new QueueModelClient([]);

  await expect(evaluateSkill({ projectRoot: root, agent: new ModelEvalAgent(client) })).rejects.toThrow(
    /Skill directory was not found/u
  );
  expect(client.requests).toHaveLength(0);
});

test("evaluateSkill lets only one of two concurrent runs with the same label make model calls", async () => {
  const { root } = await projectWithSkill();
  const first = new QueueModelClient(producerThenJudge(1));
  const second = new QueueModelClient(producerThenJudge(1));

  const results = await Promise.allSettled([
    evaluateSkill({ projectRoot: root, agent: new ModelEvalAgent(first) }),
    evaluateSkill({ projectRoot: root, agent: new ModelEvalAgent(second) })
  ]);

  const rejected = results.filter((result) => result.status === "rejected");
  expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
  expect(rejected).toHaveLength(1);
  expect(String(rejected[0].reason)).toMatch(/evaluation "seed-skill" already exists/u);
  expect(first.requests.length + second.requests.length).toBe(2);
});

test("evaluateSkill rejects an empty skill directory instead of scoring origin_skill", async () => {
  const { root } = await projectWithSkill();
  const client = new QueueModelClient([]);

  await expect(evaluateSkill({ projectRoot: root, skillDir: "", agent: new ModelEvalAgent(client) })).rejects.toThrow(
    /--skill must not be empty/u
  );
  expect(client.requests).toHaveLength(0);
});

test("evaluateSkill rejects a skill that contains a symlink and leaves the label free", async () => {
  const { root, skillDir } = await projectWithSkill();
  const outside = join(root, "outside.md");
  await writeFile(outside, "Outside the skill.\n");
  await mkdir(join(skillDir, "references"));
  await symlink(outside, join(skillDir, "references", "linked.md"));
  const client = new QueueModelClient([]);

  await expect(evaluateSkill({ projectRoot: root, agent: new ModelEvalAgent(client) })).rejects.toThrow(
    /must not contain a symlink: .*references.*linked\.md/u
  );
  expect(client.requests).toHaveLength(0);
  await expect(stat(join(root, "workspace", "evaluations", "seed-skill"))).rejects.toMatchObject({ code: "ENOENT" });
});

test("evaluateSkill rejects a linked directory without walking into it", async () => {
  const { root, skillDir } = await projectWithSkill();
  await symlink(root, join(skillDir, "loop"));

  await expect(
    evaluateSkill({ projectRoot: root, agent: new ModelEvalAgent(new QueueModelClient([])) })
  ).rejects.toThrow(/must not contain a symlink: .*loop/u);
});

test("evaluateSkill snapshots the real files when the skill directory itself is a link", async () => {
  const { root, skillDir } = await projectWithSkill();
  const link = join(root, "linked-skill");
  await symlink(skillDir, link);
  const client = new QueueModelClient(producerThenJudge(1));

  const result = await evaluateSkill({ projectRoot: root, skillDir: link, agent: new ModelEvalAgent(client) });

  const snapshot = join(result.evaluationDir, "skill");
  expect((await lstat(snapshot)).isSymbolicLink()).toBe(false);
  await expect(readFile(join(snapshot, "SKILL.md"), "utf8")).resolves.toContain("Unchanged guidance marker.");
});

test("evaluateSkill rejects a skill path that is a file before any model call", async () => {
  const { root, skillDir } = await projectWithSkill();
  const client = new QueueModelClient([]);

  await expect(
    evaluateSkill({ projectRoot: root, skillDir: join(skillDir, "SKILL.md"), agent: new ModelEvalAgent(client) })
  ).rejects.toThrow(/Skill directory is not a directory/u);
  expect(client.requests).toHaveLength(0);
});

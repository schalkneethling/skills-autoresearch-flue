import { mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { orchestrateBaseline, SkillResearcher } from "../packages/skills-autoresearch/src/orchestrator.js";
import { loadProject } from "../packages/skills-autoresearch/src/project.js";
import { createRunManifest } from "../packages/skills-autoresearch/src/run-manifest.js";
import { EvalAgent } from "../packages/skills-autoresearch/src/runner.js";
import { copySkillSnapshot } from "../packages/skills-autoresearch/src/skill-snapshot.js";
import { score, syntheticConfig, syntheticEvals, tempProject, writeFixture } from "./helpers.js";

const agent: EvalAgent = {
  async run(request) {
    return score(request.evalCase.id, request.evalCase.eval_type, request.track.id, request.targetSkill ? 0.4 : 0.2);
  }
};

/** Fails on its first call, like a provider error that interrupts a run after the manifest is written. */
function interruptedAgent(): EvalAgent {
  return {
    async run() {
      throw new Error("provider quota exhausted");
    }
  };
}

const researcher: SkillResearcher = {
  async improve(request) {
    await copySkillSnapshot(request.previousSkillDir, request.candidateSkillDir);
    await writeFile(
      join(request.candidateSkillDir, ".autoresearch-transcript.json"),
      JSON.stringify({
        request: { phase: `research iteration ${request.iteration}` },
        response: JSON.stringify({ summary: "kept", changes: [{ path: "SKILL.md", contents: "# Seed\n" }] })
      })
    );
  }
};

async function projectWithSeed(config = { ...syntheticConfig, max_iterations: 1 }) {
  const root = await tempProject();
  await writeFixture(root, config, syntheticEvals);
  await writeFile(join(root, "input", "CHANGELOG.md"), "Added parser\n");
  const seedSkillDir = join(root, "seed-skill");
  await mkdir(seedSkillDir, { recursive: true });
  await writeFile(join(seedSkillDir, "SKILL.md"), "# Seed\n");
  return { root, seedSkillDir, config };
}

/** Generates the baseline, then adds what an imported baseline needs: a task, input, and output per eval. */
async function generateImportableBaseline(root: string): Promise<void> {
  await orchestrateBaseline({ projectRoot: root, agent });
  const evalDir = join(root, "workspace", "baseline", "notes-001");
  await mkdir(join(evalDir, "input"), { recursive: true });
  await mkdir(join(evalDir, "output"), { recursive: true });
  await writeFile(join(evalDir, "task.md"), "Summarise changes\n");
}

const manifestStatuses = (events: Array<{ type: string }>) =>
  events.filter((event) => event.type === "run-manifest-checked").map((event) => (event as any).status);

test("a manifest fingerprints config, evals, inputs, references, roles, prompts, and for research the seed and baseline", async () => {
  const { root, seedSkillDir } = await projectWithSeed();
  await orchestrateBaseline({ projectRoot: root, agent });
  const project = await loadProject(root);

  const baseline = await createRunManifest({ kind: "baseline", project });
  const research = await createRunManifest({ kind: "research", project, seedSkillDir });

  expect(Object.keys(baseline.fingerprints)).toEqual([
    "config.json",
    "evals/eval-cases.json",
    "evals/rubric.md",
    "harness/prompts",
    "harness/version",
    "input/CHANGELOG.md",
    "reference/context.md",
    "roles/eval-judge.md",
    "roles/skill-builder.md",
    "roles/task-producer.md"
  ]);
  expect(baseline.fingerprints["harness/prompts"]).toMatch(/^[a-f0-9]{64}$/);
  expect(Object.keys(research.fingerprints)).toEqual(
    expect.arrayContaining(["seed-skill/SKILL.md", "workspace/baseline/scores-0.json"])
  );
});

test("a generated baseline records its inputs, and resume refuses to continue after one changed", async () => {
  const { root } = await projectWithSeed();

  await expect(orchestrateBaseline({ projectRoot: root, agent: interruptedAgent() })).rejects.toThrow(
    "provider quota exhausted"
  );
  const manifestPath = join(root, "workspace", "baseline", "run-manifest.json");
  expect(JSON.parse(await readFile(manifestPath, "utf8"))).toMatchObject({ schema_version: 1, kind: "baseline" });

  await writeFile(join(root, "input", "CHANGELOG.md"), "Added parser and a breaking change\n");
  await writeFile(join(root, "reference", "extra.md"), "New reference\n");
  await rm(join(root, "reference", "context.md"));

  const resumed = orchestrateBaseline({ projectRoot: root, agent, resume: true });
  await expect(resumed).rejects.toThrow(
    "Cannot resume: the inputs of this baseline run changed since it started (workspace/baseline/run-manifest.json)."
  );
  await expect(resumed).rejects.toThrow("Changed: input/CHANGELOG.md");
  await expect(resumed).rejects.toThrow("Added: reference/extra.md");
  await expect(resumed).rejects.toThrow("Removed: reference/context.md");
  await expect(resumed).rejects.toThrow("move workspace/baseline aside");
});

test("resume continues when the inputs are unchanged", async () => {
  const { root } = await projectWithSeed();
  await expect(orchestrateBaseline({ projectRoot: root, agent: interruptedAgent() })).rejects.toThrow();

  const resumed = await orchestrateBaseline({ projectRoot: root, agent, resume: true });

  expect(manifestStatuses(resumed.events)).toEqual(["verified"]);
  expect(resumed.baselineScores).toHaveLength(1);
});

test("a research run records its inputs, and resume refuses a changed seed skill, config, or model", async () => {
  const { root, seedSkillDir, config } = await projectWithSeed();
  await generateImportableBaseline(root);
  const research = { projectRoot: root, withBaseline: true, runResearch: true, seedSkillDir, researcher };

  await expect(orchestrateBaseline({ ...research, agent: interruptedAgent() })).rejects.toThrow(
    "provider quota exhausted"
  );
  const manifestPath = join(root, "workspace", "iterations", "run-manifest.json");
  expect(JSON.parse(await readFile(manifestPath, "utf8"))).toMatchObject({ kind: "research" });

  await writeFile(join(seedSkillDir, "SKILL.md"), "# Seed, edited after the run started\n");
  await expect(orchestrateBaseline({ ...research, agent, resume: true })).rejects.toThrow(
    "Changed: seed-skill/SKILL.md"
  );
  await writeFile(join(seedSkillDir, "SKILL.md"), "# Seed\n");

  await writeFile(
    join(root, "config.json"),
    `${JSON.stringify({ ...config, model: { provider: "anthropic", name: "claude-haiku-4-5" } }, null, 2)}\n`
  );
  const changedModel = orchestrateBaseline({ ...research, agent, resume: true });
  await expect(changedModel).rejects.toThrow("Changed: config.json");
  await expect(changedModel).rejects.toThrow("start again with --with-cleanup");
  await writeFile(join(root, "config.json"), `${JSON.stringify(config, null, 2)}\n`);

  const resumed = await orchestrateBaseline({ ...research, agent, resume: true });
  expect(manifestStatuses(resumed.events)).toEqual(["verified"]);
  expect(resumed.completedIterations).toBe(1);
});

test("a fresh research run refuses to mix with an earlier run's artifacts unless they are cleaned up", async () => {
  const { root, seedSkillDir } = await projectWithSeed();
  await generateImportableBaseline(root);
  const research = { projectRoot: root, withBaseline: true, runResearch: true, seedSkillDir, researcher };
  await expect(orchestrateBaseline({ ...research, agent: interruptedAgent() })).rejects.toThrow();

  await writeFile(join(root, "input", "CHANGELOG.md"), "Different input\n");

  await expect(orchestrateBaseline({ ...research, agent })).rejects.toThrow(
    "Cannot start a fresh research run: workspace/iterations/run-manifest.json records an earlier run with different inputs."
  );
  const cleaned = await orchestrateBaseline({ ...research, agent, withCleanup: true });
  expect(manifestStatuses(cleaned.events)).toEqual(["written"]);
});

test("resuming a run that predates manifests records the current inputs and says they were not verified", async () => {
  const { root } = await projectWithSeed();
  await expect(orchestrateBaseline({ projectRoot: root, agent: interruptedAgent() })).rejects.toThrow();
  const manifestPath = join(root, "workspace", "baseline", "run-manifest.json");
  await rm(manifestPath);

  const resumed = await orchestrateBaseline({ projectRoot: root, agent, resume: true });

  expect(manifestStatuses(resumed.events)).toEqual(["recorded-without-verification"]);
  await expect(readFile(manifestPath, "utf8")).resolves.toContain('"kind": "baseline"');
});

test("a linked input file is fingerprinted by its target's contents, so editing the target is detected", async () => {
  const { root } = await projectWithSeed();
  const target = join(root, "shared-guide.md");
  await writeFile(target, "Version A\n");
  await symlink(target, join(root, "reference", "guide.md"));
  const project = await loadProject(root);

  const before = await createRunManifest({ kind: "baseline", project });
  await writeFile(target, "Version B\n");
  const after = await createRunManifest({ kind: "baseline", project });

  expect(before.fingerprints["reference/guide.md"]).toBeDefined();
  expect(after.fingerprints["reference/guide.md"]).not.toBe(before.fingerprints["reference/guide.md"]);
});

import { mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { formatEvent } from "../packages/skills-autoresearch/src/cli.js";
import { createModelCallPreview } from "../packages/skills-autoresearch/src/cost.js";
import { evaluateSkill } from "../packages/skills-autoresearch/src/evaluation.js";
import { orchestrateBaseline, SkillResearcher } from "../packages/skills-autoresearch/src/orchestrator.js";
import { loadProject } from "../packages/skills-autoresearch/src/project.js";
import { inspectSummaryArtifact } from "../packages/skills-autoresearch/src/resume.js";
import {
  beatsBaseline,
  computeRunStats,
  findScoreRegressions,
  noiseAdvice,
  replacesBest,
  suggestedNoiseMargin,
  summarizeRuns,
  withoutNoiseRange
} from "../packages/skills-autoresearch/src/repeat-runs.js";
import { EvalAgent } from "../packages/skills-autoresearch/src/runner.js";
import { ProjectConfigSchema, parseWithSchema } from "../packages/skills-autoresearch/src/schemas.js";
import { copySkillSnapshot } from "../packages/skills-autoresearch/src/skill-snapshot.js";
import { score, syntheticConfig, syntheticEvals, tempProject, writeFixture } from "./helpers.js";

const twoEvals = {
  evals: [syntheticEvals.evals[0], { ...syntheticEvals.evals[0], id: "notes-002" }]
};

const copyingResearcher: SkillResearcher = {
  async improve(request) {
    await copySkillSnapshot(request.previousSkillDir, request.candidateSkillDir);
  }
};

function notesScore(evalId: string, total: number) {
  return score(evalId, "summarise-changelog", "summarise", total);
}

function stats(runs: Array<Record<string, number>>) {
  return computeRunStats(
    syntheticConfig,
    runs.map((run) => Object.entries(run).map(([evalId, total]) => notesScore(evalId, total)))
  );
}

/**
 * Returns each phase's scripted totals in call order. A phase is "baseline"
 * or "candidate", and each eval has its own queue per phase, so the nth call
 * for an eval in a phase is that eval's nth run.
 */
function scriptedAgent(script: Record<"baseline" | "candidate", Record<string, number[]>>): EvalAgent & {
  calls: string[];
} {
  const position = new Map<string, number>();
  const calls: string[] = [];
  return {
    calls,
    async run(request) {
      const phase = request.targetSkill ? "candidate" : "baseline";
      const key = `${phase}:${request.evalCase.id}`;
      const index = position.get(key) ?? 0;
      position.set(key, index + 1);
      calls.push(`${key}:${index + 1}`);
      const total = script[phase][request.evalCase.id]?.[index];
      if (total === undefined) throw new Error(`No scripted score for ${key} run ${index + 1}`);
      await request.sandbox.writeFile(join(request.sandbox.outputDir, "RESULT.md"), `run ${index + 1}\n`);
      return score(request.evalCase.id, request.evalCase.eval_type, request.track.id, total);
    }
  };
}

async function writeSeed(root: string): Promise<string> {
  const seedSkillDir = join(root, "seed-skill");
  await mkdir(seedSkillDir, { recursive: true });
  await writeFile(join(seedSkillDir, "SKILL.md"), "# Seed\n");
  return seedSkillDir;
}

async function readJson(path: string): Promise<unknown> {
  return JSON.parse(await readFile(path, "utf8")) as unknown;
}

test("config accepts runs_per_eval and noise_margin and rejects values outside their range", () => {
  const parse = (extra: Record<string, unknown>) =>
    parseWithSchema(ProjectConfigSchema, { ...syntheticConfig, ...extra }, "config.json");

  expect(parse({}).runs_per_eval).toBeUndefined();
  expect(parse({ runs_per_eval: 3, noise_margin: 0.03 })).toMatchObject({ runs_per_eval: 3, noise_margin: 0.03 });
  expect(() => parse({ runs_per_eval: 0 })).toThrow(/runs_per_eval/);
  expect(() => parse({ runs_per_eval: 1.5 })).toThrow(/runs_per_eval/);
  expect(() => parse({ runs_per_eval: 21 })).toThrow(/runs_per_eval/);
  expect(() => parse({ noise_margin: -0.01 })).toThrow(/noise_margin/);
  expect(() => parse({ noise_margin: 1.5 })).toThrow(/noise_margin/);
});

test("run stats report the mean and sample standard deviation per eval and overall", () => {
  const result = stats([
    { "notes-001": 0.4, "notes-002": 1 },
    { "notes-001": 0.6, "notes-002": 1 },
    { "notes-001": 0.8, "notes-002": 1 }
  ]);

  expect(result.runs).toBe(3);
  expect(result.evals[0]).toMatchObject({ evalId: "notes-001", maxScore: 1, scores: [0.4, 0.6, 0.8] });
  expect(result.evals[0].mean).toBeCloseTo(0.6);
  expect(result.evals[0].stddev).toBeCloseTo(0.2);
  expect(result.evals[1]).toMatchObject({ mean: 1, stddev: 0 });
  expect(result.overall.normalizedScores.map((value) => Number(value.toFixed(2)))).toEqual([0.7, 0.8, 0.9]);
  expect(result.overall.mean).toBeCloseTo(0.8);
  expect(result.overall.stddev).toBeCloseTo(0.1);
});

test("run stats refuse runs that score different evals", () => {
  expect(() => stats([{ "notes-001": 0.4, "notes-002": 1 }, { "notes-001": 0.4 }])).toThrow(
    "run 2 does not score the same evals as run 1"
  );
});

test("with single runs and no margin, any drop is a regression and any gain replaces the best", () => {
  const baseline = stats([{ "notes-001": 0.5, "notes-002": 0.4 }]);
  const candidate = stats([{ "notes-001": 0.6, "notes-002": 0.39 }]);

  expect(findScoreRegressions(baseline, candidate)).toEqual([
    { evalId: "notes-002", baselineScore: 0.4, candidateScore: 0.39 }
  ]);
  expect(findScoreRegressions(baseline, baseline)).toEqual([]);
  expect(replacesBest(0.5, undefined, 0, 0.8)).toBe(true);
  expect(replacesBest(0.51, 0.5, 0, 0.8)).toBe(true);
  expect(replacesBest(0.5, 0.5, 0, 0.8)).toBe(false);
});

test("with single runs and no margin, the baseline's overall score does not decide", () => {
  // An imported baseline may use another max_score, so its normalized score is not comparable. No regression is the whole rule.
  const baseline = computeRunStats(syntheticConfig, [
    [score("notes-001", "summarise-changelog", "summarise", 0.45, 0.5)]
  ]);
  const candidate = stats([{ "notes-001": 0.6 }]);

  expect(baseline.overall.mean).toBeCloseTo(0.9);
  expect(findScoreRegressions(baseline, candidate)).toEqual([]);
  expect(beatsBaseline(candidate, baseline)).toBe(true);
});

test("a drop inside the noise margin or inside the standard error of the means is not a regression", () => {
  const baseline = stats([{ "notes-001": 0.5 }]);
  expect(findScoreRegressions(baseline, stats([{ "notes-001": 0.48 }]), 0.03)).toEqual([]);
  expect(findScoreRegressions(baseline, stats([{ "notes-001": 0.46 }]), 0.03)).toHaveLength(1);

  // Means 0.6 and 0.5. The noisy baseline's standard deviation is 0.2, so the standard error is 0.2 / sqrt(3) = 0.115.
  const noisyBaseline = stats([{ "notes-001": 0.4 }, { "notes-001": 0.6 }, { "notes-001": 0.8 }]);
  const steadyBaseline = stats([{ "notes-001": 0.6 }, { "notes-001": 0.6 }, { "notes-001": 0.6 }]);
  const candidate = stats([{ "notes-001": 0.5 }, { "notes-001": 0.5 }, { "notes-001": 0.5 }]);
  expect(findScoreRegressions(noisyBaseline, candidate)).toEqual([]);
  expect(findScoreRegressions(steadyBaseline, candidate)).toHaveLength(1);
});

test("a candidate whose own runs disagree widely cannot hide a large drop", () => {
  const baseline = stats([{ "notes-001": 1 }, { "notes-001": 1 }]);
  const erratic = stats([{ "notes-001": 0.2 }, { "notes-001": 0.9 }]);

  expect(findScoreRegressions(baseline, erratic)).toEqual([
    { evalId: "notes-001", baselineScore: 1, candidateScore: 0.55 }
  ]);
});

test("once an allowance exists, a candidate must be ahead of the baseline overall by the margin", () => {
  const baseline = stats([{ "notes-001": 0.5 }]);
  expect(beatsBaseline(stats([{ "notes-001": 0.52 }]), baseline, 0.03)).toBe(false);
  expect(beatsBaseline(stats([{ "notes-001": 0.54 }]), baseline, 0.03)).toBe(true);

  const repeated = stats([{ "notes-001": 0.4 }, { "notes-001": 0.6 }]);
  expect(beatsBaseline(stats([{ "notes-001": 0.45 }, { "notes-001": 0.45 }]), repeated)).toBe(false);
  expect(beatsBaseline(stats([{ "notes-001": 0.5 }, { "notes-001": 0.5 }]), repeated)).toBe(true);
});

test("the best iteration is replaced by a gain above the margin or by reaching the target", () => {
  expect(replacesBest(0.52, 0.5, 0.03, 0.8)).toBe(false);
  expect(replacesBest(0.54, 0.5, 0.03, 0.8)).toBe(true);
  expect(replacesBest(0.81, 0.79, 0.03, 0.8)).toBe(true);
  expect(replacesBest(0.82, 0.81, 0.03, 0.8)).toBe(false);
});

test("the mean that decisions use is the score the summary reports", () => {
  const config = { ...syntheticConfig };
  const runsOf = (totals: number[]) =>
    totals.map((total) => [score("notes-001", "summarise-changelog", "summarise", total, 10)]);
  // Averaging each run's normalized score gives 0.10000000000000002 and 0.09999999999999999 for these equal means.
  const baseline = computeRunStats(config, runsOf([1, 1, 1]));
  const candidate = computeRunStats(config, runsOf([0, 0, 3]));

  expect(candidate.overall.mean).toBe(baseline.overall.mean);
  expect(beatsBaseline(candidate, baseline)).toBe(true);
});

test("the call preview multiplies producer and judge calls by runs_per_eval, but not researcher calls", async () => {
  const root = await tempProject();
  await writeFixture(root, { ...syntheticConfig, runs_per_eval: 3, max_iterations: 2 }, twoEvals);
  const project = await loadProject(root);

  expect(createModelCallPreview(project, { withBaseline: false, runResearch: true }).calls).toEqual({
    baseline_producer: 6,
    baseline_judge: 6,
    researcher: 2,
    iteration_producer: 12,
    iteration_judge: 12
  });
  expect(createModelCallPreview(project, { withBaseline: true, evaluateSkill: true }).calls).toMatchObject({
    iteration_producer: 6,
    iteration_judge: 6
  });
});

test("an eval may not be named after the repeat-runs directory", async () => {
  const root = await tempProject();
  await writeFixture(root, syntheticConfig, { evals: [{ ...syntheticEvals.evals[0], id: "repeat-runs" }] });

  await expect(loadProject(root)).rejects.toThrow('Eval id "repeat-runs" is reserved');
});

test("a project rejects eval ids that would write outside the run's own output directory", async () => {
  for (const id of ["../../baseline/notes-001", "..", "./notes-001", "nested/../../escape", "/tmp/notes-001"]) {
    const root = await tempProject();
    await writeFixture(root, syntheticConfig, { evals: [{ ...syntheticEvals.evals[0], id }] });
    await expect(loadProject(root)).rejects.toThrow(/cannot be used as a directory name inside the output directory/u);
  }
  // Dots inside a name are not path segments.
  const root = await tempProject();
  await writeFixture(root, syntheticConfig, { evals: [{ ...syntheticEvals.evals[0], id: "notes.v1..draft" }] });
  await expect(loadProject(root)).resolves.toBeTruthy();
});

test("a single-run baseline writes the same artifacts as before repeat runs existed", async () => {
  const root = await tempProject();
  await writeFixture(root, syntheticConfig, twoEvals);
  const agent = scriptedAgent({ baseline: { "notes-001": [0.5], "notes-002": [0.4] }, candidate: {} });

  const result = await orchestrateBaseline({ projectRoot: root, agent });

  const baselineDir = join(root, "workspace", "baseline");
  const summary = (await readJson(join(baselineDir, "summary.json"))) as Record<string, unknown>;
  expect(Object.keys(summary).sort()).toEqual(["overall", "tracks"]);
  expect(result.aggregate).toEqual(summary);
  await expect(stat(join(baselineDir, "repeat-runs"))).rejects.toMatchObject({ code: "ENOENT" });
  const evalEvents = result.events.filter((event) => event.type === "eval-started");
  expect(evalEvents.every((event) => !("run" in event))).toBe(true);
});

test("a repeated baseline keeps each run's artifacts apart and summarizes their mean and spread", async () => {
  const root = await tempProject();
  await writeFixture(root, { ...syntheticConfig, runs_per_eval: 3 }, twoEvals);
  const agent = scriptedAgent({
    baseline: { "notes-001": [0.4, 0.6, 0.8], "notes-002": [1, 1, 1] },
    candidate: {}
  });

  const result = await orchestrateBaseline({ projectRoot: root, agent });

  const baselineDir = join(root, "workspace", "baseline");
  expect(agent.calls).toHaveLength(6);
  expect(await readJson(join(baselineDir, "scores-0.json"))).toMatchObject({ eval_id: "notes-001", total_score: 0.4 });
  expect(await readJson(join(baselineDir, "repeat-runs", "2", "scores-0.json"))).toMatchObject({ total_score: 0.6 });
  expect(await readJson(join(baselineDir, "repeat-runs", "3", "scores-0.json"))).toMatchObject({ total_score: 0.8 });
  expect(await readJson(join(baselineDir, "repeat-runs", "3", "scores-1.json"))).toMatchObject({
    eval_id: "notes-002",
    total_score: 1
  });

  expect(result.baselineScores.map((item) => item.total_score)).toEqual([0.4, 1]);
  expect(result.aggregate.overall.normalizedScore).toBeCloseTo(0.8);
  expect(result.aggregate.repeat_runs?.evals[0].stddev).toBeCloseTo(0.2);
  expect(result.aggregate.repeat_runs?.overall.stddev).toBeCloseTo(0.1);
  expect(await readJson(join(baselineDir, "summary.json"))).toEqual(result.aggregate);

  expect(
    result.events.flatMap((event) => (event.type === "eval-started" ? [`${event.run}:${event.evalId}`] : []))
  ).toEqual(["1:notes-001", "1:notes-002", "2:notes-001", "2:notes-002", "3:notes-001", "3:notes-002"]);
  const aggregated = result.events.find((event) => event.type === "aggregated");
  expect(aggregated && formatEvent(aggregated).message).toBe(
    "Aggregated score: 0.800 (mean of 3 runs, standard deviation 0.100; widest spread: notes-001, scores 0.4, 0.6, 0.8)"
  );
});

test("resume produces only the missing run of a repeated baseline", async () => {
  const root = await tempProject();
  await writeFixture(root, { ...syntheticConfig, runs_per_eval: 2 }, twoEvals);
  const first = scriptedAgent({ baseline: { "notes-001": [0.4, 0.6], "notes-002": [1, 1] }, candidate: {} });
  await orchestrateBaseline({ projectRoot: root, agent: first });
  const baselineDir = join(root, "workspace", "baseline");
  await rm(join(baselineDir, "repeat-runs", "2", "scores-1.json"));
  await rm(join(baselineDir, "repeat-runs", "2", "notes-002"), { recursive: true, force: true });
  await rm(join(baselineDir, "summary.json"));

  const second = scriptedAgent({ baseline: { "notes-002": [0.5] }, candidate: {} });
  const result = await orchestrateBaseline({ projectRoot: root, resume: true, agent: second });

  expect(second.calls).toEqual(["baseline:notes-002:1"]);
  expect(result.aggregate.repeat_runs?.evals.map((item) => item.scores)).toEqual([
    [0.4, 0.6],
    [1, 0.5]
  ]);
});

test("--with-baseline imports every run and refuses a baseline with fewer runs than configured", async () => {
  const root = await tempProject();
  await writeFixture(root, { ...syntheticConfig, runs_per_eval: 2 }, twoEvals);
  const agent = scriptedAgent({ baseline: { "notes-001": [0.4, 0.6], "notes-002": [1, 1] }, candidate: {} });
  const generated = await orchestrateBaseline({ projectRoot: root, agent });
  // The scripted agent leaves no producer transcript, so each eval directory needs the hand-assembled layout to import.
  const baselineDir = join(root, "workspace", "baseline");
  for (const runDir of [baselineDir, join(baselineDir, "repeat-runs", "2")]) {
    for (const evalCase of twoEvals.evals) {
      await mkdir(join(runDir, evalCase.id, "input"), { recursive: true });
      await mkdir(join(runDir, evalCase.id, "output"), { recursive: true });
      await writeFile(join(runDir, evalCase.id, "task.md"), "Summarise the changes.\n");
    }
  }

  const imported = await orchestrateBaseline({ projectRoot: root, withBaseline: true });
  expect(imported.aggregate).toEqual(generated.aggregate);

  // A baseline scored with more runs than the config now asks for is refused, because its summary covers them all.
  await writeFile(join(root, "config.json"), JSON.stringify({ ...syntheticConfig, runs_per_eval: 1 }));
  await expect(orchestrateBaseline({ projectRoot: root, withBaseline: true })).rejects.toThrow(
    /runs_per_eval is 1, but .*repeat-runs holds other runs: 2/
  );

  await writeFile(join(root, "config.json"), JSON.stringify({ ...syntheticConfig, runs_per_eval: 2 }));
  await rm(join(baselineDir, "repeat-runs"), { recursive: true });
  await expect(orchestrateBaseline({ projectRoot: root, withBaseline: true })).rejects.toThrow(
    /runs_per_eval is 2, but baseline run 2 is incomplete/
  );
});

test("research accepts a candidate whose single low run sits inside the baseline's spread", async () => {
  const root = await tempProject();
  await writeFixture(root, { ...syntheticConfig, runs_per_eval: 3, max_iterations: 1, target_score: 0.99 }, twoEvals);
  const seedSkillDir = await writeSeed(root);
  // notes-002 means: baseline 0.6 with spread 0.2, candidate 0.5. Under the single-run rule this drop would block the candidate.
  const agent = scriptedAgent({
    baseline: { "notes-001": [0.2, 0.2, 0.2], "notes-002": [0.4, 0.6, 0.8] },
    candidate: { "notes-001": [0.9, 0.9, 0.9], "notes-002": [0.5, 0.5, 0.5] }
  });

  const result = await orchestrateBaseline({
    projectRoot: root,
    agent,
    researcher: copyingResearcher,
    runResearch: true,
    seedSkillDir
  });

  expect(result.iterations[0].regressions).toEqual([]);
  expect(result.bestIteration?.iteration).toBe(1);
  expect(result.aggregate.overall.normalizedScore).toBeCloseTo(0.7);
  const iterationDir = join(root, "workspace", "iterations", "1");
  expect(await readJson(join(iterationDir, "repeat-runs", "3", "scores-1.json"))).toMatchObject({ total_score: 0.5 });
  await expect(stat(join(iterationDir, "repeat-runs", "2", "outputs"))).resolves.toBeDefined();
  expect(await readJson(join(iterationDir, "summary.json"))).toEqual(result.iterations[0].aggregate);
});

test("research rejects a candidate whose gain does not exceed the noise margin", async () => {
  const root = await tempProject();
  await writeFixture(root, { ...syntheticConfig, noise_margin: 0.03, max_iterations: 1, target_score: 0.99 }, twoEvals);
  const seedSkillDir = await writeSeed(root);
  const agent = scriptedAgent({
    baseline: { "notes-001": [0.5], "notes-002": [0.5] },
    candidate: { "notes-001": [0.52], "notes-002": [0.52] }
  });

  const result = await orchestrateBaseline({
    projectRoot: root,
    agent,
    researcher: copyingResearcher,
    runResearch: true,
    seedSkillDir
  });

  expect(result.iterations[0].regressions).toEqual([]);
  expect(result.bestIteration).toBeUndefined();
});

test("reaching the target inside the noise margin of the baseline does not stop the run", async () => {
  const root = await tempProject();
  await writeFixture(root, { ...syntheticConfig, noise_margin: 0.05, max_iterations: 2, target_score: 0.8 }, twoEvals);
  const seedSkillDir = await writeSeed(root);
  // Baseline 0.78. Iteration 1 reaches the target at 0.81, only 0.03 ahead. Iteration 2 is clearly ahead at 0.9.
  const agent = scriptedAgent({
    baseline: { "notes-001": [0.78], "notes-002": [0.78] },
    candidate: { "notes-001": [0.81, 0.9], "notes-002": [0.81, 0.9] }
  });

  const result = await orchestrateBaseline({
    projectRoot: root,
    agent,
    researcher: copyingResearcher,
    runResearch: true,
    forceResearch: true,
    seedSkillDir
  });

  expect(result.events).toContainEqual(
    expect.objectContaining({ type: "target-score-within-noise-of-baseline", iteration: 1, noiseMargin: 0.05 })
  );
  expect(result.events).toContainEqual(expect.objectContaining({ type: "target-score-reached", iteration: 2 }));
  expect(result.bestIteration?.iteration).toBe(2);
});

test("the iteration that reaches the target is the best skill, even when its gain on the previous best is small", async () => {
  const root = await tempProject();
  await writeFixture(root, { ...syntheticConfig, noise_margin: 0.03, max_iterations: 2, target_score: 0.8 }, twoEvals);
  const seedSkillDir = await writeSeed(root);
  const agent = scriptedAgent({
    baseline: { "notes-001": [0.5], "notes-002": [0.5] },
    candidate: { "notes-001": [0.79, 0.81], "notes-002": [0.79, 0.81] }
  });

  const result = await orchestrateBaseline({
    projectRoot: root,
    agent,
    researcher: copyingResearcher,
    runResearch: true,
    seedSkillDir
  });

  expect(result.events).toContainEqual(expect.objectContaining({ type: "target-score-reached", iteration: 2 }));
  expect(result.bestIteration?.iteration).toBe(2);
});

test("resume reuses the completed runs of a repeated iteration", async () => {
  const root = await tempProject();
  await writeFixture(root, { ...syntheticConfig, runs_per_eval: 2, max_iterations: 1, target_score: 0.99 }, twoEvals);
  const seedSkillDir = await writeSeed(root);
  const script = {
    baseline: { "notes-001": [0.2, 0.2], "notes-002": [0.2, 0.2] },
    candidate: { "notes-001": [0.6, 0.8], "notes-002": [0.6, 0.6] }
  };
  // Resume treats research as complete only when the candidate carries a research transcript.
  const researcher: SkillResearcher = {
    async improve(request) {
      await copySkillSnapshot(request.previousSkillDir, request.candidateSkillDir);
      await writeFile(
        join(request.candidateSkillDir, ".autoresearch-transcript.json"),
        JSON.stringify({
          request: { phase: `research iteration ${request.iteration}` },
          response: JSON.stringify({ summary: "complete", changes: [{ path: "SKILL.md", contents: "# Seed\n" }] })
        })
      );
    }
  };
  const options = { projectRoot: root, researcher, runResearch: true, seedSkillDir };
  const first = await orchestrateBaseline({ ...options, agent: scriptedAgent(script) });
  const iterationDir = join(root, "workspace", "iterations", "1");

  // The stored summary carries the per-run detail, and resume checks it against the one recomputed from every run.
  const idle = scriptedAgent({ baseline: {}, candidate: {} });
  const resumed = await orchestrateBaseline({ ...options, resume: true, agent: idle });

  expect(idle.calls).toEqual([]);
  expect(resumed.iterations[0].aggregate).toEqual(first.iterations[0].aggregate);
  expect(await readJson(join(iterationDir, "summary.json"))).toEqual(first.iterations[0].aggregate);
});

test("evaluateSkill repeats each eval and reports the mean", async () => {
  const root = await tempProject();
  await writeFixture(root, { ...syntheticConfig, runs_per_eval: 2, origin_skill: "seed-skill" }, twoEvals);
  await writeSeed(root);
  const agent = scriptedAgent({ baseline: {}, candidate: { "notes-001": [0.4, 0.8], "notes-002": [1, 1] } });

  const result = await evaluateSkill({ projectRoot: root, agent });

  expect(result.aggregate.overall.normalizedScore).toBeCloseTo(0.8);
  expect(result.stats.evals[0].scores).toEqual([0.4, 0.8]);
  expect(await readJson(join(result.evaluationDir, "repeat-runs", "2", "scores-0.json"))).toMatchObject({
    total_score: 0.8
  });
  expect(await readJson(join(result.evaluationDir, "summary.json"))).toEqual(result.aggregate);
  expect(result.cost.planned.calls).toMatchObject({ iteration_producer: 4, iteration_judge: 4 });
});

test("run stats record the lowest and highest overall score and the gap between them", () => {
  const repeated = stats([{ "notes-001": 0.7 }, { "notes-001": 0.9 }, { "notes-001": 0.8 }]);
  expect(repeated.overall.lowest).toBeCloseTo(0.7);
  expect(repeated.overall.highest).toBeCloseTo(0.9);
  expect(repeated.overall.gap).toBeCloseTo(0.2);

  const single = stats([{ "notes-001": 0.7 }]);
  expect(single.overall).toMatchObject({ lowest: 0.7, highest: 0.7, gap: 0 });
});

test("the suggested noise margin is the gap divided by the square root of the run count, rounded up", () => {
  // A single run measures nothing.
  expect(suggestedNoiseMargin(stats([{ "notes-001": 0.7 }]))).toBeUndefined();
  // Gap 0.2 over 3 runs: 0.2 / sqrt(3) = 0.1155, rounded up to 0.116.
  expect(suggestedNoiseMargin(stats([{ "notes-001": 0.7 }, { "notes-001": 0.9 }, { "notes-001": 0.8 }]))).toBe(0.116);
  // Gap 0.04 over 4 runs is exactly 0.02, which must not round up to 0.021.
  expect(
    suggestedNoiseMargin(
      stats([{ "notes-001": 0.5 }, { "notes-001": 0.5 }, { "notes-001": 0.5 }, { "notes-001": 0.54 }])
    )
  ).toBe(0.02);
  // Identical runs measured no noise.
  expect(suggestedNoiseMargin(stats([{ "notes-001": 0.5 }, { "notes-001": 0.5 }]))).toBe(0);
});

test("noise advice warns about unmeasured noise and about noise wider than the room left to the target", () => {
  const single = stats([{ "notes-001": 0.5 }]);
  expect(noiseAdvice({ target_score: 0.8 }, single)).toEqual([{ type: "scoring-noise-unmeasured" }]);
  // A margin the author chose by hand is their decision, so it is not second-guessed.
  expect(noiseAdvice({ target_score: 0.8, noise_margin: 0.03 }, single)).toEqual([]);

  // Mean 0.75, gap 0.1, and only 0.05 left to a target of 0.8.
  const noisy = stats([{ "notes-001": 0.7 }, { "notes-001": 0.8 }]);
  const [advice] = noiseAdvice({ target_score: 0.8 }, noisy);
  expect(advice).toMatchObject({ type: "scoring-noise-exceeds-headroom", baselineScore: 0.75, targetScore: 0.8 });
  expect(advice.type === "scoring-noise-exceeds-headroom" && advice.gap).toBeCloseTo(0.1);
  expect(advice.type === "scoring-noise-exceeds-headroom" && advice.headroom).toBeCloseTo(0.05);

  // The same noise with 0.2 left to the target leaves room for a real gain.
  expect(noiseAdvice({ target_score: 0.95 }, noisy)).toEqual([]);
  // Runs of 0.7 and 0.9 leave exactly 0.2 to a target of 1. Floating-point error must not turn that tie into a warning.
  expect(noiseAdvice({ target_score: 1 }, stats([{ "notes-001": 0.7 }, { "notes-001": 0.9 }]))).toEqual([]);
  // A baseline already at the target has no room to compare the noise with.
  expect(noiseAdvice({ target_score: 0.7 }, noisy)).toEqual([]);
});

test("a repeated baseline reports its measured noise and a suggested margin", async () => {
  const root = await tempProject();
  await writeFixture(root, { ...syntheticConfig, runs_per_eval: 3, noise_margin: 0.01 }, twoEvals);
  const agent = scriptedAgent({
    baseline: { "notes-001": [0.4, 0.6, 0.8], "notes-002": [1, 1, 1] },
    candidate: {}
  });

  const result = await orchestrateBaseline({ projectRoot: root, agent });

  // Overall scores per run are 0.7, 0.8 and 0.9.
  const summary = (await readJson(join(root, "workspace", "baseline", "summary.json"))) as {
    repeat_runs: { overall: { lowest: number; highest: number; gap: number } };
  };
  expect(summary.repeat_runs.overall.lowest).toBeCloseTo(0.7);
  expect(summary.repeat_runs.overall.highest).toBeCloseTo(0.9);
  expect(summary.repeat_runs.overall.gap).toBeCloseTo(0.2);

  const measured = result.events.find((event) => event.type === "baseline-noise-measured");
  expect(measured && formatEvent(measured)).toEqual({
    level: "log",
    message:
      "Baseline scoring noise across 3 runs: lowest 0.700, highest 0.900, gap 0.200. " +
      "Suggested noise_margin: 0.116 (configured: 0.01)"
  });
});

test("a single-run baseline reports no noise measurement", async () => {
  const root = await tempProject();
  await writeFixture(root, syntheticConfig, twoEvals);
  const agent = scriptedAgent({ baseline: { "notes-001": [0.5], "notes-002": [0.5] }, candidate: {} });

  const result = await orchestrateBaseline({ projectRoot: root, agent });

  expect(result.events.some((event) => event.type === "baseline-noise-measured")).toBe(false);
  // The warning belongs to research, where a chance gain would be kept. A baseline alone keeps nothing.
  expect(result.events.some((event) => event.type === "scoring-noise-unmeasured")).toBe(false);
});

test("research warns before the first iteration when scoring noise is unmeasured", async () => {
  const root = await tempProject();
  await writeFixture(root, { ...syntheticConfig, max_iterations: 1, target_score: 0.99 }, twoEvals);
  const seedSkillDir = await writeSeed(root);
  const agent = scriptedAgent({
    baseline: { "notes-001": [0.5], "notes-002": [0.5] },
    candidate: { "notes-001": [0.6], "notes-002": [0.6] }
  });

  const result = await orchestrateBaseline({
    projectRoot: root,
    agent,
    researcher: copyingResearcher,
    runResearch: true,
    seedSkillDir
  });

  const types = result.events.map((event) => event.type);
  expect(types).toContain("scoring-noise-unmeasured");
  expect(types.indexOf("scoring-noise-unmeasured")).toBeLessThan(types.indexOf("iteration-started"));
  const warning = result.events.find((event) => event.type === "scoring-noise-unmeasured");
  expect(warning && formatEvent(warning).level).toBe("warn");
});

test("research warns when the baseline's runs differ by more than the room left to the target", async () => {
  const root = await tempProject();
  await writeFixture(
    root,
    { ...syntheticConfig, runs_per_eval: 2, noise_margin: 0.03, max_iterations: 1, target_score: 0.8 },
    twoEvals
  );
  const seedSkillDir = await writeSeed(root);
  // Baseline runs score 0.7 and 0.8: a mean of 0.75 with a gap of 0.1, and 0.05 left to the target.
  const agent = scriptedAgent({
    baseline: { "notes-001": [0.7, 0.8], "notes-002": [0.7, 0.8] },
    candidate: { "notes-001": [0.9, 0.9], "notes-002": [0.9, 0.9] }
  });

  const result = await orchestrateBaseline({
    projectRoot: root,
    agent,
    researcher: copyingResearcher,
    runResearch: true,
    seedSkillDir
  });

  const warning = result.events.find((event) => event.type === "scoring-noise-exceeds-headroom");
  expect(warning && formatEvent(warning)).toEqual({
    level: "warn",
    message:
      "Baseline runs differ by 0.100, more than the 0.050 between the baseline's 0.750 and the target of 0.800. " +
      "Reaching the target could be chance. Raise runs_per_eval or add evals"
  });
  expect(result.events.some((event) => event.type === "scoring-noise-unmeasured")).toBe(false);
});

test("resume accepts a repeated-run summary written before the noise range was recorded", async () => {
  const root = await tempProject();
  const summaryPath = join(root, "summary.json");
  const { summary } = summarizeRuns(syntheticConfig, [[notesScore("notes-001", 0.7)], [notesScore("notes-001", 0.9)]]);
  const older = withoutNoiseRange(summary);
  expect(Object.keys(older.repeat_runs?.overall ?? {}).sort()).toEqual(["mean", "normalizedScores", "stddev"]);

  await writeFile(summaryPath, JSON.stringify(older));
  await expect(inspectSummaryArtifact(summaryPath, summary)).resolves.toMatchObject({ status: "complete" });

  // An older summary whose scores differ is still stale.
  const { summary: other } = summarizeRuns(syntheticConfig, [
    [notesScore("notes-001", 0.5)],
    [notesScore("notes-001", 0.9)]
  ]);
  await expect(inspectSummaryArtifact(summaryPath, other)).resolves.toMatchObject({ status: "invalid" });
});

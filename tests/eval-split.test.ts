import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { calibrateNoise } from "../packages/skills-autoresearch/src/calibration.js";
import { formatEvent } from "../packages/skills-autoresearch/src/cli.js";
import { evalSplit } from "../packages/skills-autoresearch/src/eval-split.js";
import { evaluateSkill } from "../packages/skills-autoresearch/src/evaluation.js";
import { buildResearchModelRequest } from "../packages/skills-autoresearch/src/model-agent.js";
import {
  orchestrateBaseline,
  SkillResearcher,
  SkillResearchRequest
} from "../packages/skills-autoresearch/src/orchestrator.js";
import { loadProject } from "../packages/skills-autoresearch/src/project.js";
import { projectLayout } from "../packages/skills-autoresearch/src/project-layout.js";
import {
  beatsBaseline,
  decideIteration,
  noiseAdvice,
  replacesBest,
  suggestedNoiseMargin,
  summarizeRuns
} from "../packages/skills-autoresearch/src/repeat-runs.js";
import { EvalAgent } from "../packages/skills-autoresearch/src/runner.js";
import { EvalCasesFileSchema, parseWithSchema } from "../packages/skills-autoresearch/src/schemas.js";
import { copySkillSnapshot } from "../packages/skills-autoresearch/src/skill-snapshot.js";
import { score, syntheticConfig, syntheticEvals, tempProject, writeFixture } from "./helpers.js";

const TRAIN = ["notes-001", "notes-002"];
const TEST = ["held-out-003", "held-out-004"];

/** Two train evals and two test evals. Every part of a test eval carries a marker a prompt must never contain. */
const splitEvals = {
  evals: [
    ...TRAIN.map((id) => ({ ...syntheticEvals.evals[0], id })),
    ...TEST.map((id) => ({
      ...syntheticEvals.evals[0],
      id,
      title: `HELD-OUT title of ${id}`,
      input: { changelog: `HELD-OUT input of ${id}` },
      expectations: { must_include: [`HELD-OUT expectation of ${id}`] },
      split: "test" as const
    }))
  ]
};
const split = { train: TRAIN, test: TEST };
/** A test eval's id, or any text taken from one. The researcher's own notice says "held-out evals", which is not a leak. */
const HELD_OUT_MARKERS = /held-out-00|HELD-OUT/u;

function runOf(totals: Record<string, number>) {
  return Object.entries(totals).map(([evalId, total]) => score(evalId, "summarise-changelog", "summarise", total));
}

/** Summarizes runs given as `[train 1, train 2, test 1, test 2]` totals. */
function summary(...runs: Array<[number, number, number, number]>) {
  return summarizeRuns(
    syntheticConfig,
    runs.map((totals) => runOf(Object.fromEntries([...TRAIN, ...TEST].map((id, index) => [id, totals[index]])))),
    split
  );
}

/**
 * Scores each eval from a queue per phase, as the repeat-run tests do. The
 * rationale and summary name the eval, so a leaked test score is detectable.
 */
function scriptedAgent(script: Record<"baseline" | "candidate", Record<string, number[]>>): EvalAgent {
  const position = new Map<string, number>();
  return {
    async run(request) {
      const phase = request.targetSkill ? "candidate" : "baseline";
      const evalId = request.evalCase.id;
      const key = `${phase}:${evalId}`;
      const index = position.get(key) ?? 0;
      position.set(key, index + 1);
      const total = script[phase][evalId]?.[index];
      if (total === undefined) throw new Error(`No scripted score for ${key} run ${index + 1}`);
      await request.sandbox.writeFile(join(request.sandbox.outputDir, "RESULT.md"), `output for ${evalId}\n`);
      return {
        ...score(evalId, request.evalCase.eval_type, request.track.id, total),
        dimensions: [{ id: "clarity", score: total, max_score: 1, rationale: `rationale for ${evalId}` }],
        summary: `summary for ${evalId}`
      };
    }
  };
}

async function writeSeed(root: string): Promise<string> {
  const seedSkillDir = join(root, "seed-skill");
  await mkdir(seedSkillDir, { recursive: true });
  await writeFile(join(seedSkillDir, "SKILL.md"), "# Seed\n");
  return seedSkillDir;
}

async function readTree(directory: string): Promise<string> {
  const entries = await readdir(directory, { recursive: true, withFileTypes: true });
  const files = entries.filter((entry) => entry.isFile());
  const contents = await Promise.all(files.map((file) => readFile(join(file.parentPath, file.name), "utf8")));
  return files.map((file, index) => `${join(file.parentPath, file.name)}\n${contents[index]}`).join("\n");
}

/** Records everything a researcher is given, in the request and in the prompt and workspace built from it. */
function recordingResearcher() {
  const requests: SkillResearchRequest[] = [];
  const prompts: string[] = [];
  const workspaces: string[] = [];
  const researcher: SkillResearcher = {
    async improve(request) {
      requests.push(request);
      const modelRequest = await buildResearchModelRequest(request);
      prompts.push(modelRequest.prompt);
      workspaces.push(await readTree(projectLayout(request.project.root).researchWorkspaceDir(request.iteration)));
      await copySkillSnapshot(request.previousSkillDir, request.candidateSkillDir);
    }
  };
  return { researcher, requests, prompts, workspaces };
}

test("an eval may be marked train or test, and a project without a test eval has no split", () => {
  const parse = (value: unknown) => parseWithSchema(EvalCasesFileSchema, value, "eval-cases.json");

  expect(evalSplit(parse(syntheticEvals))).toBeUndefined();
  expect(evalSplit(parse({ evals: [{ ...syntheticEvals.evals[0], split: "train" }] }))).toBeUndefined();
  // An eval without the field is a train eval, so a project marks only its test evals.
  expect(evalSplit(parse(splitEvals))).toEqual(split);
  expect(() => parse({ evals: [{ ...syntheticEvals.evals[0], split: "validation" }] })).toThrow(/split/u);
});

test("a project fails to load when the split leaves the researcher no train eval", async () => {
  const allTest = await tempProject();
  await writeFixture(allTest, syntheticConfig, { evals: [{ ...syntheticEvals.evals[0], split: "test" }] });
  await expect(loadProject(allTest)).rejects.toThrow(/Every eval is marked "split": "test"/u);

  // The second track has a train eval nowhere: its only eval is a test eval.
  const trackWithoutTrain = await tempProject();
  const config = {
    ...syntheticConfig,
    tracks: [...syntheticConfig.tracks, { ...syntheticConfig.tracks[0], id: "fix", eval_type: "detect-and-fix" }]
  };
  await writeFixture(trackWithoutTrain, config, {
    evals: [
      syntheticEvals.evals[0],
      { ...syntheticEvals.evals[0], id: "fix-001", eval_type: "detect-and-fix", split: "test" }
    ]
  });
  await expect(loadProject(trackWithoutTrain)).rejects.toThrow(
    /Every eval of track "fix" \(eval_type "detect-and-fix"\) is marked "split": "test"/u
  );

  const usable = await tempProject();
  await writeFixture(usable, syntheticConfig, splitEvals);
  await expect(loadProject(usable)).resolves.toBeTruthy();
});

test("a project fails to load when two evals share an id, so a test eval cannot hide behind a train eval's id", async () => {
  const root = await tempProject();
  await writeFixture(root, syntheticConfig, {
    evals: [syntheticEvals.evals[0], { ...syntheticEvals.evals[0], title: "HELD-OUT", split: "test" }]
  });

  await expect(loadProject(root)).rejects.toThrow('Eval id "notes-001" is used by more than one eval');
});

test("a summary records the train score and the test score beside the overall score", () => {
  const result = summary([0.4, 0.8, 0.2, 0.4]);

  expect(result.summary.overall.normalizedScore).toBeCloseTo(0.45);
  expect(result.summary.splits?.train).toMatchObject({ evalCount: 2, maxScore: 2, evalIds: TRAIN });
  expect(result.summary.splits?.train.normalizedScore).toBeCloseTo(0.6);
  expect(result.summary.splits?.test).toMatchObject({ evalCount: 2, maxScore: 2, evalIds: TEST });
  expect(result.summary.splits?.test.normalizedScore).toBeCloseTo(0.3);
  // The train summary is what the researcher is given, so it holds train evals only.
  expect(result.splits?.train.stats.evals.map((evalStats) => evalStats.evalId)).toEqual(TRAIN);
  expect(JSON.stringify(result.splits?.train.summary)).not.toMatch(HELD_OUT_MARKERS);
  // Without a split the summary is unchanged.
  expect(summarizeRuns(syntheticConfig, [runOf({ "notes-001": 1 })]).summary).not.toHaveProperty("splits");
});

test("an iteration is accepted only when the train score and the test score both rise", () => {
  const baseline = summary([0.4, 0.4, 0.4, 0.4]);

  const both = decideIteration(baseline, summary([0.8, 0.8, 0.6, 0.6]));
  expect(both).toMatchObject({ accepted: true, regressions: [] });
  expect(both.rejection).toBeUndefined();
  // The score that picks the best iteration is the test score, not the overall 0.7.
  expect(both.score).toBeCloseTo(0.6);

  // Train rose and test stayed flat: the change does not carry over.
  expect(decideIteration(baseline, summary([0.8, 0.8, 0.4, 0.4]))).toMatchObject({
    accepted: false,
    rejection: "test-not-ahead"
  });
  expect(decideIteration(baseline, summary([0.4, 0.4, 0.8, 0.8]))).toMatchObject({
    accepted: false,
    rejection: "train-not-ahead"
  });
  // A regressed test eval rejects the iteration although both set scores rose.
  const regressed = decideIteration(baseline, summary([0.9, 0.9, 1, 0.3]));
  expect(regressed).toMatchObject({ accepted: false, rejection: "regressed" });
  expect(regressed.regressions.map((regression) => regression.evalId)).toEqual(["held-out-004"]);
});

test("a train gain the test evals do not share is reported even when an eval regressed", () => {
  const baseline = summary([0.4, 0.4, 0.4, 0.4]);
  // Train rose. The test mean stayed at 0.4, and one test eval fell from 0.4 to 0.2.
  const decision = decideIteration(baseline, summary([0.8, 0.8, 0.6, 0.2]));

  expect(decision).toMatchObject({ accepted: false, rejection: "regressed", notAhead: "test" });
  // An accepted iteration and a project without a split name no set.
  expect(decideIteration(baseline, summary([0.8, 0.8, 0.6, 0.6])).notAhead).toBeUndefined();
  const plain = (total: number) => summarizeRuns(syntheticConfig, [runOf({ "notes-001": total })]);
  expect(decideIteration(plain(0.5), plain(0.4)).notAhead).toBeUndefined();
});

test("the warning separates a test score that did not rise from one that rose by less than the margin", () => {
  const event = {
    type: "iteration-rejected-by-split",
    iteration: 2,
    reason: "test-not-ahead",
    train: { baseline: 0.4, candidate: 0.8 },
    noiseMargin: 0.1
  } as const;

  expect(formatEvent({ ...event, test: { baseline: 0.4, candidate: 0.45 } }).message).toBe(
    "Iteration 2 not accepted: the train score rose (0.400 to 0.800) and the test score rose by less than the " +
      "noise margin of 0.1 (0.400 to 0.450). The gain on evals the researcher has not seen is within noise"
  );
  expect(formatEvent({ ...event, test: { baseline: 0.4, candidate: 0.4 } }).message).toBe(
    "Iteration 2 not accepted: the train score rose (0.400 to 0.800) and the test score did not rise " +
      "(0.400 to 0.400). The change helps only the evals the researcher saw"
  );
  expect(
    formatEvent({
      ...event,
      reason: "train-not-ahead",
      train: { baseline: 0.4, candidate: 0.4 },
      test: { baseline: 0.4, candidate: 0.8 }
    }).message
  ).toBe(
    "Iteration 2 not accepted: the train score did not rise by the noise margin of 0.1 (0.400 to 0.400; test 0.400 to 0.800)"
  );
});

test("with a noise margin each set must rise by the margin or more", () => {
  const baseline = summary([0.4, 0.4, 0.4, 0.4]);

  // Test rose by 0.05, less than the margin of 0.1.
  expect(decideIteration(baseline, summary([0.8, 0.8, 0.45, 0.45]), 0.1)).toMatchObject({
    accepted: false,
    rejection: "test-not-ahead"
  });
  expect(decideIteration(baseline, summary([0.8, 0.8, 0.6, 0.6]), 0.1).accepted).toBe(true);
  // A rise equal to the margin counts. In floating point 0.9 - 0.8 is slightly less than 0.1.
  expect(decideIteration(summary([0.8, 0.8, 0.8, 0.8]), summary([0.9, 0.9, 0.9, 0.9]), 0.1).accepted).toBe(true);
});

test("without a split the decision is the rule that existed before, and it tolerates floating-point error", () => {
  const plain = (total: number) => summarizeRuns(syntheticConfig, [runOf({ "notes-001": total })]);

  // With single runs and no margin, a tie with the baseline is not a rejection.
  expect(decideIteration(plain(0.5), plain(0.5))).toMatchObject({ accepted: true, score: 0.5 });
  expect(decideIteration(plain(0.5), plain(0.55), 0.1)).toMatchObject({
    accepted: false,
    rejection: "not-ahead-of-baseline"
  });
  expect(decideIteration(plain(0.5), plain(0.4))).toMatchObject({ accepted: false, rejection: "regressed" });

  // 0.9 - 0.8 is 0.09999999999999998, which must still count as ahead by a margin of 0.1.
  expect(beatsBaseline(plain(0.9).stats, plain(0.8).stats, 0.1)).toBe(true);
  // 0.8 - 0.7 is 0.10000000000000009, which must not count as ahead by more than 0.1.
  expect(replacesBest(0.8, 0.7, 0.1, 1)).toBe(false);
  expect(replacesBest(0.81, 0.7, 0.1, 1)).toBe(true);
});

test("research keeps every test eval and its scores away from the researcher", async () => {
  const root = await tempProject();
  await writeFixture(root, { ...syntheticConfig, max_iterations: 2, target_score: 0.99 }, splitEvals);
  const seedSkillDir = await writeSeed(root);
  const { researcher, requests, prompts, workspaces } = recordingResearcher();
  const agent = scriptedAgent({
    baseline: { "notes-001": [0.4], "notes-002": [0.4], "held-out-003": [0.4], "held-out-004": [0.4] },
    candidate: {
      "notes-001": [0.8, 0.8],
      "notes-002": [0.8, 0.8],
      "held-out-003": [0.4, 0.6],
      "held-out-004": [0.4, 0.6]
    }
  });

  await orchestrateBaseline({ projectRoot: root, agent, researcher, runResearch: true, seedSkillDir });

  expect(requests).toHaveLength(2);
  for (const request of requests) {
    expect(request.heldOutEvals).toBe(2);
    expect(request.project.evals.evals.map((evalCase) => evalCase.id)).toEqual(TRAIN);
    expect(request.baselineScores.map((item) => item.eval_id)).toEqual(TRAIN);
    expect(request.previousScores.map((item) => item.eval_id)).toEqual(TRAIN);
    expect(request.previousAggregate.overall.evalCount).toBe(2);
    expect(JSON.stringify(request)).not.toMatch(HELD_OUT_MARKERS);
  }
  // Iteration 2 is told the train score of iteration 1, not the overall score of 0.6.
  expect(requests[1].previousAggregate.overall.normalizedScore).toBeCloseTo(0.8);

  for (const text of [...prompts, ...workspaces]) {
    expect(text).not.toMatch(HELD_OUT_MARKERS);
    expect(text).toContain("notes-001");
    expect(text).toContain("rationale for notes-002");
  }
  expect(prompts[0]).toContain("Some evals are held out and are not shown to you.");
  // The workspace copy of eval-cases.json lists the train evals only.
  const researcherCases = JSON.parse(
    await readFile(join(projectLayout(root).researchWorkspaceDir(2), "evals", "eval-cases.json"), "utf8")
  ) as { evals: Array<{ id: string }> };
  expect(researcherCases.evals.map((evalCase) => evalCase.id)).toEqual(TRAIN);
});

test("research rejects an iteration whose train score rose while its test score did not", async () => {
  const root = await tempProject();
  await writeFixture(root, { ...syntheticConfig, max_iterations: 2, target_score: 0.99 }, splitEvals);
  const seedSkillDir = await writeSeed(root);
  const agent = scriptedAgent({
    baseline: { "notes-001": [0.4], "notes-002": [0.4], "held-out-003": [0.4], "held-out-004": [0.4] },
    candidate: {
      "notes-001": [0.8, 0.8],
      "notes-002": [0.8, 0.8],
      "held-out-003": [0.4, 0.6],
      "held-out-004": [0.4, 0.6]
    }
  });

  const result = await orchestrateBaseline({
    projectRoot: root,
    agent,
    researcher: recordingResearcher().researcher,
    runResearch: true,
    seedSkillDir
  });

  expect(result.iterations.map((iteration) => iteration.rejection)).toEqual(["test-not-ahead", undefined]);
  expect(result.bestIteration?.iteration).toBe(2);
  expect(result.aggregate.splits?.train.normalizedScore).toBeCloseTo(0.8);
  expect(result.aggregate.splits?.test.normalizedScore).toBeCloseTo(0.6);

  const rejected = result.events.filter((event) => event.type === "iteration-rejected-by-split");
  expect(rejected).toHaveLength(1);
  expect(formatEvent(rejected[0])).toEqual({
    level: "warn",
    message:
      "Iteration 1 not accepted: the train score rose (0.400 to 0.800) and the test score did not rise " +
      "(0.400 to 0.400). The change helps only the evals the researcher saw"
  });
  const scored = result.events.filter((event) => event.type === "iteration-scored");
  expect(formatEvent(scored[1]).message).toBe(
    "Iteration 2 score: 0.700 [train 0.800 on 2 evals; test 0.600 on 2 evals]"
  );

  const persisted = JSON.parse(await readFile(join(root, "workspace", "iterations", "1", "summary.json"), "utf8")) as {
    splits: Record<string, { normalizedScore: number; evalIds: string[] }>;
  };
  expect(persisted.splits.test).toMatchObject({ normalizedScore: 0.4, evalIds: TEST });
  expect(persisted.splits.train.evalIds).toEqual(TRAIN);
});

test("the target is checked against the test score, and the best iteration is the one with the best test score", async () => {
  const root = await tempProject();
  await writeFixture(root, { ...syntheticConfig, max_iterations: 3, target_score: 0.7 }, splitEvals);
  const seedSkillDir = await writeSeed(root);
  const agent = scriptedAgent({
    baseline: { "notes-001": [0.2], "notes-002": [0.2], "held-out-003": [0.2], "held-out-004": [0.2] },
    candidate: {
      // Iteration 1: overall 0.75 passes the target, but the test score of 0.5 does not, so the run goes on.
      // Iteration 2: a higher train score with a lower test score of 0.4 does not replace iteration 1.
      // Iteration 3: the test score of 0.8 reaches the target.
      "notes-001": [1, 1, 1],
      "notes-002": [1, 1, 1],
      "held-out-003": [0.5, 0.4, 0.8],
      "held-out-004": [0.5, 0.4, 0.8]
    }
  });

  const result = await orchestrateBaseline({
    projectRoot: root,
    agent,
    researcher: recordingResearcher().researcher,
    runResearch: true,
    seedSkillDir
  });

  expect(result.iterations).toHaveLength(3);
  expect(result.iterations.map((iteration) => iteration.rejection)).toEqual([undefined, undefined, undefined]);
  expect(result.bestIteration?.iteration).toBe(3);
  const reached = result.events.filter((event) => event.type === "target-score-reached");
  expect(reached).toHaveLength(1);
  expect(reached[0]).toMatchObject({ iteration: 3, scoreSet: "test" });
  expect(formatEvent(reached[0]).message).toBe("Target reached at iteration 3: test score 0.800");
});

test("a later iteration with a lower test score does not replace the best one", async () => {
  const root = await tempProject();
  await writeFixture(root, { ...syntheticConfig, max_iterations: 2, target_score: 0.99 }, splitEvals);
  const seedSkillDir = await writeSeed(root);
  const agent = scriptedAgent({
    baseline: { "notes-001": [0.2], "notes-002": [0.2], "held-out-003": [0.2], "held-out-004": [0.2] },
    // Iteration 2 has the higher overall score (0.65 against 0.55) and the lower test score (0.4 against 0.5).
    candidate: {
      "notes-001": [0.6, 0.9],
      "notes-002": [0.6, 0.9],
      "held-out-003": [0.5, 0.4],
      "held-out-004": [0.5, 0.4]
    }
  });

  const result = await orchestrateBaseline({
    projectRoot: root,
    agent,
    researcher: recordingResearcher().researcher,
    runResearch: true,
    seedSkillDir
  });

  expect(result.iterations.map((iteration) => iteration.rejection)).toEqual([undefined, undefined]);
  expect(result.bestIteration?.iteration).toBe(1);
});

test("resume reaches the same decisions from the persisted scores, without a model call", async () => {
  const root = await tempProject();
  await writeFixture(root, { ...syntheticConfig, max_iterations: 2, target_score: 0.99 }, splitEvals);
  const seedSkillDir = await writeSeed(root);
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
  const first = await orchestrateBaseline({
    ...options,
    agent: scriptedAgent({
      baseline: { "notes-001": [0.4], "notes-002": [0.4], "held-out-003": [0.4], "held-out-004": [0.4] },
      candidate: {
        "notes-001": [0.8, 0.8],
        "notes-002": [0.8, 0.8],
        "held-out-003": [0.4, 0.6],
        "held-out-004": [0.4, 0.6]
      }
    })
  });

  // An agent with no scripted score fails on any call, so a completed resume proves none was made.
  const resumed = await orchestrateBaseline({
    ...options,
    resume: true,
    agent: scriptedAgent({ baseline: {}, candidate: {} })
  });

  expect(resumed.iterations.map((iteration) => iteration.rejection)).toEqual(["test-not-ahead", undefined]);
  expect(resumed.bestIteration?.iteration).toBe(2);
  expect(resumed.iterations.map((iteration) => iteration.aggregate)).toEqual(
    first.iterations.map((iteration) => iteration.aggregate)
  );
});

test("a project without a split gives the researcher every eval, and its prompt is unchanged", async () => {
  const root = await tempProject();
  const evals = { evals: [syntheticEvals.evals[0], { ...syntheticEvals.evals[0], id: "notes-002" }] };
  await writeFixture(root, { ...syntheticConfig, max_iterations: 1, target_score: 0.99 }, evals);
  const seedSkillDir = await writeSeed(root);
  const { researcher, requests, prompts } = recordingResearcher();
  const agent = scriptedAgent({
    baseline: { "notes-001": [0.4], "notes-002": [0.4] },
    candidate: { "notes-001": [0.8], "notes-002": [0.8] }
  });

  const result = await orchestrateBaseline({ projectRoot: root, agent, researcher, runResearch: true, seedSkillDir });

  expect(requests[0].heldOutEvals).toBeUndefined();
  expect(requests[0].baselineScores.map((item) => item.eval_id)).toEqual(["notes-001", "notes-002"]);
  expect(prompts[0]).not.toContain("held out");
  expect(result.iterations[0]).not.toHaveProperty("splits");
  expect(result.aggregate).not.toHaveProperty("splits");
  // The researcher's copy of eval-cases.json is the project's file, byte for byte.
  await expect(
    readFile(join(projectLayout(root).researchWorkspaceDir(1), "evals", "eval-cases.json"), "utf8")
  ).resolves.toBe(await readFile(join(root, "evals", "eval-cases.json"), "utf8"));
});

test("the suggested noise margin covers the wider of the train gap and the test gap", () => {
  // Overall scores per run: 0.5, 0.5, 0.5. Train moves 0.4 to 0.6 and test moves 0.6 to 0.4, so they cancel overall.
  const baseline = summary([0.4, 0.4, 0.6, 0.6], [0.5, 0.5, 0.5, 0.5], [0.6, 0.6, 0.4, 0.4]);

  expect(baseline.stats.overall.gap).toBeCloseTo(0);
  expect(suggestedNoiseMargin(baseline.stats)).toBe(0);
  // 0.2 / sqrt(3) is 0.1155, rounded up.
  expect(suggestedNoiseMargin(baseline.stats, baseline.splits)).toBe(0.116);
});

test("research warns when a set's baseline score leaves no room to rise", () => {
  const config = { noise_margin: 0.1, target_score: 0.99 };
  // Test evals already score the maximum, so no iteration can raise the test score.
  const atCeiling = summary([0.4, 0.4, 1, 1]);
  expect(noiseAdvice(config, atCeiling.stats, atCeiling.splits)).toEqual([
    { type: "split-set-without-headroom", set: "test", baselineScore: 1, noiseMargin: 0.1 }
  ]);
  // 0.95 leaves 0.05, less than the margin of 0.1.
  const nearCeiling = summary([0.4, 0.4, 0.95, 0.95]);
  expect(noiseAdvice(config, nearCeiling.stats, nearCeiling.splits)).toMatchObject([{ set: "test" }]);
  const withRoom = summary([0.4, 0.4, 0.8, 0.8]);
  expect(noiseAdvice(config, withRoom.stats, withRoom.splits)).toEqual([]);

  expect(formatEvent({ type: "split-set-without-headroom", set: "test", baselineScore: 1, noiseMargin: 0.1 })).toEqual({
    level: "warn",
    message:
      "The baseline test score is 1.000, which leaves no room to rise by the noise margin of 0.1. " +
      "An iteration is accepted only when the train score and the test score both rise, so none can be. " +
      "Add harder test evals or lower noise_margin"
  });
});

test("calibrate and evaluate report each set", async () => {
  const root = await tempProject();
  await writeFixture(root, syntheticConfig, splitEvals);
  const transcripts: EvalAgent = {
    ...scriptedAgent({
      baseline: {
        "notes-001": [0.4, 0.6],
        "notes-002": [0.4, 0.6],
        "held-out-003": [0.2, 0.8],
        "held-out-004": [1, 1]
      },
      candidate: { "notes-001": [0.8], "notes-002": [0.8], "held-out-003": [0.6], "held-out-004": [0.6] }
    })
  };
  const run = transcripts.run.bind(transcripts);
  // calibrate judges run 1 again, which needs a producer transcript and an agent that can judge alone.
  const agent: EvalAgent = {
    async run(request) {
      const result = await run(request);
      await writeFile(
        join(request.sandbox.outputDir, "producer-flue-transcript.json"),
        JSON.stringify({
          request: { phase: `producer eval ${request.evalCase.id}` },
          response: { output_files: [{ path: "RESULT.md", contents: `output for ${request.evalCase.id}\n` }] }
        })
      );
      return result;
    },
    async judge(request) {
      const first = { "notes-001": 0.4, "notes-002": 0.4, "held-out-003": 0.2, "held-out-004": 1 }[request.evalCase.id];
      return score(request.evalCase.id, request.evalCase.eval_type, request.track.id, first);
    }
  };

  const calibration = await calibrateNoise({ projectRoot: root, agent, runs: 2 });

  // Train moves 0.4 to 0.6 (gap 0.2). Test moves 0.6 to 0.9 (gap 0.3), and the suggestion covers that wider gap.
  expect(calibration.report.splits?.train).toMatchObject({ evals: 2 });
  expect(calibration.report.splits?.train.gap).toBeCloseTo(0.2);
  expect(calibration.report.splits?.test.gap).toBeCloseTo(0.3);
  expect(calibration.report.overall.gap).toBeCloseTo(0.25);
  expect(calibration.report.suggestedNoiseMargin).toBe(0.3);
  const completed = calibration.events.find((event) => event.type === "calibration-completed");
  expect(completed && formatEvent(completed).message).toContain(
    "Train gap 0.200, test gap 0.300: the suggestion covers the wider one. Suggested noise_margin for runs_per_eval 1: 0.3"
  );

  const seedSkillDir = await writeSeed(root);
  const evaluation = await evaluateSkill({ projectRoot: root, agent, skillDir: seedSkillDir, label: "seed" });
  expect(evaluation.aggregate.splits?.train.normalizedScore).toBeCloseTo(0.8);
  expect(evaluation.aggregate.splits?.test.normalizedScore).toBeCloseTo(0.6);
});

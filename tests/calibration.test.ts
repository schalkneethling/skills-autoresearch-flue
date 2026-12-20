import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { calibrateNoise, type CalibrationReport } from "../packages/skills-autoresearch/src/calibration.js";
import { formatEvent } from "../packages/skills-autoresearch/src/cli.js";
import { EvalAgent } from "../packages/skills-autoresearch/src/runner.js";
import { score, syntheticConfig, syntheticEvals, tempProject, writeFixture } from "./helpers.js";

const twoEvals = {
  evals: [syntheticEvals.evals[0], { ...syntheticEvals.evals[0], id: "notes-002" }]
};

/**
 * Produces and judges like a model-backed agent: `run` writes the output and
 * a producer transcript, then returns the eval's next scripted total. `judge`
 * returns the eval's scripted second verdict and records what it was given.
 */
function calibrationAgent(script: { runs: Record<string, number[]>; rejudge: Record<string, number> }) {
  const position = new Map<string, number>();
  const judged: Array<{ evalId: string; outputDir: string; contents: string[] }> = [];
  let producerCalls = 0;
  const agent: EvalAgent = {
    async run(request) {
      producerCalls++;
      const evalId = request.evalCase.id;
      const index = position.get(evalId) ?? 0;
      position.set(evalId, index + 1);
      const total = script.runs[evalId]?.[index];
      if (total === undefined) throw new Error(`No scripted score for ${evalId} run ${index + 1}`);
      const contents = `${evalId} run ${index + 1}\n`;
      await request.sandbox.writeFile(join(request.sandbox.outputDir, "RESULT.md"), contents);
      await writeFile(
        join(request.sandbox.outputDir, "producer-flue-transcript.json"),
        JSON.stringify({
          request: { phase: `producer eval ${evalId}` },
          response: { output_files: [{ path: "RESULT.md", contents }] }
        })
      );
      await writeFile(join(request.sandbox.outputDir, "judge-flue-transcript.json"), "first judgement\n");
      return score(evalId, request.evalCase.eval_type, request.track.id, total);
    },
    async judge(request, outputFiles) {
      const evalId = request.evalCase.id;
      judged.push({
        evalId,
        outputDir: request.sandbox.outputDir,
        contents: outputFiles.map((file) => file.contents)
      });
      // A real judge writes its transcript with exclusive create, so a copied first transcript would fail here.
      await writeFile(join(request.sandbox.outputDir, "judge-flue-transcript.json"), "second judgement\n", {
        flag: "wx"
      });
      return score(evalId, request.evalCase.eval_type, request.track.id, script.rejudge[evalId]);
    }
  };
  return { agent, judged, producerCalls: () => producerCalls };
}

async function readJson<T>(path: string): Promise<T> {
  return JSON.parse(await readFile(path, "utf8")) as T;
}

test("calibration measures the gap across runs and the judge's share of it", async () => {
  const root = await tempProject();
  await writeFixture(root, syntheticConfig, twoEvals);
  // Overall scores per run: 0.7, 0.8 and 0.9. The second judgement of run 1 moves notes-001 from 0.4 to 0.6.
  const { agent, judged, producerCalls } = calibrationAgent({
    runs: { "notes-001": [0.4, 0.6, 0.8], "notes-002": [1, 1, 1] },
    rejudge: { "notes-001": 0.6, "notes-002": 1 }
  });

  const result = await calibrateNoise({ projectRoot: root, agent });

  expect(producerCalls()).toBe(6);
  expect(judged.map((call) => call.evalId)).toEqual(["notes-001", "notes-002"]);
  // The judge scored run 1's output again, not a later run's.
  expect(judged.map((call) => call.contents)).toEqual([["notes-001 run 1\n"], ["notes-002 run 1\n"]]);

  const report = result.report;
  expect(report.runs).toBe(3);
  expect(report.overall.lowest).toBeCloseTo(0.7);
  expect(report.overall.highest).toBeCloseTo(0.9);
  expect(report.overall.gap).toBeCloseTo(0.2);
  expect(report.judge.evals).toBe(2);
  expect(report.judge.firstNormalizedScore).toBeCloseTo(0.7);
  expect(report.judge.secondNormalizedScore).toBeCloseTo(0.8);
  expect(report.judge.gap).toBeCloseTo(0.1);
  expect(report.judge.disagreements).toEqual([
    {
      evalId: "notes-001",
      maxScore: 1,
      firstScore: 0.4,
      secondScore: 0.6,
      dimensions: [{ id: "clarity", firstScore: 0.4, secondScore: 0.6 }]
    }
  ]);
  // The project compares single runs, so the margin is the gap itself.
  expect(report).toMatchObject({ runsPerEval: 1, noiseMargin: 0, suggestedNoiseMargin: 0.2 });

  const calibrationDir = join(root, "workspace", "calibration");
  expect(result.calibrationDir).toBe(calibrationDir);
  expect(await readJson<CalibrationReport>(join(calibrationDir, "summary.json"))).toEqual(report);
  expect(await readJson<{ total_score: number }>(join(calibrationDir, "scores-0.json"))).toMatchObject({
    total_score: 0.4
  });
  expect(
    await readJson<{ total_score: number }>(join(calibrationDir, "repeat-runs", "3", "scores-0.json"))
  ).toMatchObject({ total_score: 0.8 });
  expect(await readJson<{ total_score: number }>(join(calibrationDir, "rejudge", "scores-0.json"))).toMatchObject({
    total_score: 0.6
  });
  await expect(stat(join(calibrationDir, "cost-summary.json"))).resolves.toBeTruthy();
});

test("the second judgement scores a copy and leaves run 1 as it was", async () => {
  const root = await tempProject();
  await writeFixture(root, syntheticConfig, syntheticEvals);
  const { agent, judged } = calibrationAgent({ runs: { "notes-001": [0.5, 0.5] }, rejudge: { "notes-001": 0.5 } });

  const { calibrationDir, report } = await calibrateNoise({ projectRoot: root, agent, runs: 2 });

  const firstOutputDir = join(calibrationDir, "outputs", "notes-001");
  const copyDir = join(calibrationDir, "rejudge", "outputs", "notes-001");
  expect(judged[0].outputDir).toBe(copyDir);
  await expect(readFile(join(firstOutputDir, "judge-flue-transcript.json"), "utf8")).resolves.toBe("first judgement\n");
  await expect(readFile(join(copyDir, "judge-flue-transcript.json"), "utf8")).resolves.toBe("second judgement\n");
  await expect(readFile(join(copyDir, "RESULT.md"), "utf8")).resolves.toBe("notes-001 run 1\n");
  // A judge that agrees with itself measured no judge noise.
  expect(report.judge).toMatchObject({ gap: 0, disagreements: [] });
  expect(report.suggestedNoiseMargin).toBe(0);
  // Steady scores below the maximum are a real measurement, not a ceiling.
  expect(report.atCeiling).toBe(false);
});

test("calibration warns when every run scores the maximum, because a ceiling hides the noise", async () => {
  const root = await tempProject();
  await writeFixture(root, syntheticConfig, syntheticEvals);
  const { agent } = calibrationAgent({ runs: { "notes-001": [1, 1] }, rejudge: { "notes-001": 1 } });

  const result = await calibrateNoise({ projectRoot: root, agent, runs: 2 });

  expect(result.report).toMatchObject({ atCeiling: true, suggestedNoiseMargin: 0 });
  const completed = result.events.find((event) => event.type === "calibration-completed");
  expect(completed && formatEvent(completed)).toEqual({
    level: "warn",
    message:
      "Every one of the 2 runs scored the maximum, so this calibration measured the ceiling of the evals, " +
      "not their noise. Add harder evals, then calibrate again"
  });
});

test("the suggested margin is for the project's own runs_per_eval, not the calibration's run count", async () => {
  const root = await tempProject();
  await writeFixture(root, { ...syntheticConfig, runs_per_eval: 4, noise_margin: 0.01 }, syntheticEvals);
  // A gap of 0.2 measured over 2 calibration runs. The project compares means of 4 runs: 0.2 / sqrt(4) = 0.1.
  const { agent } = calibrationAgent({ runs: { "notes-001": [0.6, 0.8] }, rejudge: { "notes-001": 0.6 } });

  const { report } = await calibrateNoise({ projectRoot: root, agent, runs: 2 });

  expect(report).toMatchObject({ runs: 2, runsPerEval: 4, noiseMargin: 0.01, suggestedNoiseMargin: 0.1 });
});

test("calibration does not read or write the baseline", async () => {
  const root = await tempProject();
  await writeFixture(root, syntheticConfig, syntheticEvals);
  const baselineDir = join(root, "workspace", "baseline");
  await mkdir(baselineDir, { recursive: true });
  await writeFile(join(baselineDir, "summary.json"), "untouched\n");
  const { agent } = calibrationAgent({ runs: { "notes-001": [0.5, 0.7] }, rejudge: { "notes-001": 0.5 } });

  await calibrateNoise({ projectRoot: root, agent, runs: 2 });

  await expect(readFile(join(baselineDir, "summary.json"), "utf8")).resolves.toBe("untouched\n");
});

test("calibration refuses invalid run counts, an agent that cannot judge alone, and an existing calibration", async () => {
  const root = await tempProject();
  await writeFixture(root, syntheticConfig, syntheticEvals);
  const script = { runs: { "notes-001": [0.5, 0.5, 0.5] }, rejudge: { "notes-001": 0.5 } };
  const { agent, producerCalls } = calibrationAgent(script);

  await expect(calibrateNoise({ projectRoot: root, agent, runs: 1 })).rejects.toThrow(/from 2 to 20, got 1/u);
  await expect(calibrateNoise({ projectRoot: root, agent, runs: 21 })).rejects.toThrow(/from 2 to 20, got 21/u);
  await expect(calibrateNoise({ projectRoot: root, agent, runs: 2.5 })).rejects.toThrow(/whole number/u);
  await expect(calibrateNoise({ projectRoot: root, agent: { run: agent.run }, runs: 2 })).rejects.toThrow(
    /judges each output twice/u
  );
  // None of the refusals above made a model call or claimed the directory.
  expect(producerCalls()).toBe(0);

  await calibrateNoise({ projectRoot: root, agent, runs: 2 });
  const callsAfterFirst = producerCalls();
  await expect(calibrateNoise({ projectRoot: root, agent: calibrationAgent(script).agent })).rejects.toThrow(
    /a calibration already exists at .*workspace\/calibration/u
  );
  expect(producerCalls()).toBe(callsAfterFirst);
});

test("calibration previews its model calls and reports its result in one line", async () => {
  const root = await tempProject();
  await writeFixture(root, { ...syntheticConfig, noise_margin: 0.05 }, twoEvals);
  const { agent } = calibrationAgent({
    runs: { "notes-001": [0.4, 0.6, 0.8], "notes-002": [1, 1, 1] },
    rejudge: { "notes-001": 0.6, "notes-002": 1 }
  });

  const result = await calibrateNoise({ projectRoot: root, agent });

  // Two evals: 3 producer calls each, and 3 judgements plus the repeat judgement each.
  expect(result.cost.planned.calls).toMatchObject({ baseline_producer: 6, baseline_judge: 8 });
  expect(result.cost.planned.totalCalls).toBe(14);

  const started = result.events.find((event) => event.type === "calibration-started");
  expect(started && formatEvent(started).message).toBe(
    "Calibrating scoring noise: 2 evals, 3 runs with no skill mounted, then run 1 judged a second time"
  );
  const progress = result.events.find((event) => event.type === "eval-started");
  expect(progress && formatEvent(progress).message).toContain("Calibration run 1");
  const completed = result.events.find((event) => event.type === "calibration-completed");
  expect(completed && formatEvent(completed)).toEqual({
    level: "log",
    message:
      "Scoring noise across 3 runs: lowest 0.700, highest 0.900, gap 0.200. " +
      "Judge alone: 1 of 2 evals scored differently when judged twice (gap 0.100). " +
      "Suggested noise_margin for runs_per_eval 1: 0.2 (configured: 0.05)"
  });
});

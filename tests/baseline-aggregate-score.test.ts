import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { aggregateScores } from "../packages/skills-autoresearch/src/aggregate.js";
import { importBaselineArtefacts } from "../packages/skills-autoresearch/src/baseline.js";
import { parseEvalScore } from "../packages/skills-autoresearch/src/score.js";
import { trackForEval } from "../packages/skills-autoresearch/src/project.js";
import { score, securityConfig, securityEvals, tempProject } from "./helpers.js";

test("imports baseline artefacts and reports missing files without overwriting", async () => {
  const root = await tempProject();
  const baseline = join(root, "workspace", "baseline");
  await mkdir(join(baseline, "eval-1", "input"), { recursive: true });
  await mkdir(join(baseline, "eval-1", "output"), { recursive: true });
  await writeFile(join(baseline, "eval-1", "task.md"), "Task");
  await writeFile(join(baseline, "eval-1", "input", "SPEC.md"), "Input");
  await writeFile(join(baseline, "eval-1", "output", "SPEC.md"), "Output");
  await writeFile(join(baseline, "scores-0.json"), JSON.stringify(score("eval-1", "summarise-changelog", "summarise")));
  await writeFile(join(baseline, "summary.json"), JSON.stringify({ average: 1 }));
  await writeFile(join(baseline, "summary-summarise.json"), JSON.stringify({ average: 1 }));
  await writeFile(join(baseline, "analysis-summarise.md"), "Analysis");

  const imported = await importBaselineArtefacts(baseline, ["eval-1", "eval-2"]);

  expect(imported.scores).toHaveLength(1);
  expect(imported.summaries.summary).toEqual({ average: 1 });
  expect(imported.analyses.summarise).toBe("Analysis");
  expect(imported.evalArtefacts["eval-1"].taskPath).toContain("task.md");
  expect(imported.missing.some((item) => item.includes("eval-2"))).toBe(true);
});

test("imports every summary and analysis file beside the scores", async () => {
  const baseline = join(await tempProject(), "workspace", "baseline");
  await mkdir(join(baseline, "eval-1", "input"), { recursive: true });
  await mkdir(join(baseline, "eval-1", "output"), { recursive: true });
  await writeFile(join(baseline, "eval-1", "task.md"), "Task");
  await writeFile(join(baseline, "scores-0.json"), JSON.stringify(score("eval-1", "detect-and-fix", "audit", 3, 3)));
  await writeFile(join(baseline, "scores-1.json"), JSON.stringify(score("eval-2", "secure-author", "authoring", 1, 3)));
  await writeFile(join(baseline, "summary.json"), JSON.stringify({ average: 2 }));
  await writeFile(join(baseline, "summary-audit.json"), JSON.stringify({ eval_type: "detect-and-fix" }));
  await writeFile(join(baseline, "analysis-audit.md"), "The audit track.");
  await writeFile(join(baseline, "analysis-authoring.md"), "The authoring track.");

  const imported = await importBaselineArtefacts(baseline, ["eval-1"]);

  expect(imported.missing).toEqual([]);
  expect(imported.scores.map((item) => item.eval_id)).toEqual(["eval-1", "eval-2"]);
  expect(imported.summaries.summary).toEqual({ average: 2 });
  expect(imported.summaries["summary-audit"]).toEqual({ eval_type: "detect-and-fix" });
  expect(imported.analyses).toEqual({ audit: "The audit track.", authoring: "The authoring track." });
  expect(imported.evalArtefacts["eval-1"].outputDir).toContain(join("eval-1", "output"));
});

test("refuses a score file in the format the first harness versions wrote, and says what to do", async () => {
  const baseline = join(await tempProject(), "workspace", "baseline");
  await mkdir(baseline, { recursive: true });
  const scorePath = join(baseline, "scores-0.json");
  await writeFile(
    scorePath,
    JSON.stringify({
      eval_id: 1,
      eval_name: "An eval scored by an early harness version",
      eval_type: "detect-and-fix",
      composite_score: 2.5,
      scores: { quality: { score: 1, justification: "Imported" } }
    })
  );

  await expect(importBaselineArtefacts(baseline, [])).rejects.toThrow(
    `Invalid baseline score ${scorePath}: the file uses the score format of the first harness versions ` +
      "(`scores` and `composite_score` in place of `dimensions` and `total_score`), which the harness no longer reads. " +
      "Rewrite it in the current format, or generate a new baseline with the baseline command."
  );
});

test("a malformed score is reported once, with its file and the fields that are wrong", async () => {
  const baseline = join(await tempProject(), "workspace", "baseline");
  await mkdir(baseline, { recursive: true });
  await writeFile(join(baseline, "scores-7.json"), JSON.stringify({ eval_id: false, scores: "invalid" }));

  const error = await importBaselineArtefacts(baseline, []).catch((cause: unknown) => cause);

  expect(error).toBeInstanceOf(Error);
  expect(error).not.toBeInstanceOf(AggregateError);
  expect((error as Error).message).toContain("scores-7.json");
  expect((error as Error).message).toContain("eval_id");
});

test("aggregates arbitrary configured tracks", () => {
  const report = aggregateScores(securityConfig, [
    score("xss-001", "detect-and-fix", "audit", 2, 2),
    score("author-001", "secure-author", "authoring", 2, 3)
  ]);

  expect(report.tracks.map((track) => track.trackId)).toEqual(["audit", "authoring"]);
  expect(report.overall.normalizedScore).toBe(0.8);
});

test("aggregates by track id before falling back to eval type", () => {
  const scores = [
    score("audit-001", "detect-and-fix", "audit", 2, 2),
    score("untracked-001", "detect-and-fix", undefined as unknown as string, 1, 2),
    score("other-001", "detect-and-fix", "other", 2, 2)
  ];
  expect(() => aggregateScores(securityConfig, scores)).toThrow(
    "Cannot aggregate scores without a configured track: other-001 (other)"
  );
  const report = aggregateScores(securityConfig, scores.slice(0, 2));

  expect(report.tracks.find((track) => track.trackId === "audit")).toMatchObject({
    score: 3,
    maxScore: 4,
    evalCount: 2
  });
  expect(report.overall.evalCount).toBe(2);
});

test("parses judge score JSON and rejects unknown dimensions", () => {
  const evalCase = securityEvals.evals[0];
  const track = trackForEval(securityConfig, evalCase.eval_type);
  const response = JSON.stringify({
    eval_id: "xss-001",
    eval_type: "detect-and-fix",
    track_id: "audit",
    total_score: 2,
    max_score: 2,
    dimensions: [{ id: "finding", score: 2, max_score: 2, rationale: "Found it" }],
    summary: "Pass"
  });

  expect(parseEvalScore(response, evalCase, track).total_score).toBe(2);

  const bad = response.replace("finding", "unknown");
  expect(() => parseEvalScore(bad, evalCase, track)).toThrow(/unknown dimensions/);
  expect(() => parseEvalScore(`\`\`\`json\n${response}\n\`\`\``, evalCase, track)).toThrow(/not valid JSON/);
});

test("rejects a judge score whose total exceeds its maximum or disagrees with its dimensions", () => {
  const evalCase = securityEvals.evals[0];
  const track = trackForEval(securityConfig, evalCase.eval_type);
  const judged = (overrides: Record<string, unknown>) =>
    JSON.stringify({
      eval_id: "xss-001",
      eval_type: "detect-and-fix",
      track_id: "audit",
      total_score: 2,
      max_score: 2,
      dimensions: [{ id: "finding", score: 2, max_score: 2, rationale: "Found it" }],
      summary: "Pass",
      ...overrides
    });

  expect(() => parseEvalScore(judged({ total_score: 5 }), evalCase, track)).toThrow(
    "Judge score has total_score 5, but its dimension scores add up to 2"
  );
  expect(() => parseEvalScore(judged({ max_score: 1 }), evalCase, track)).toThrow(
    "Judge score has max_score 1, expected 2"
  );
  expect(() =>
    parseEvalScore(
      judged({ total_score: 5, dimensions: [{ id: "finding", score: 5, max_score: 2, rationale: "Inflated" }] }),
      evalCase,
      track
    )
  ).toThrow('dimension "finding" has score 5, above its max_score 2');
  expect(() => parseEvalScore(judged({ dimensions: [] }), evalCase, track)).toThrow();
});

test("imports a harness-generated eval directory without task.md, input, or output", async () => {
  const baseline = join(await tempProject(), "baseline");
  await mkdir(join(baseline, "generated"), { recursive: true });
  await mkdir(join(baseline, "incomplete", "output"), { recursive: true });
  await writeFile(join(baseline, "generated", "producer-flue-transcript.json"), "{}");
  await writeFile(join(baseline, "summary.json"), "{}");
  await writeFile(join(baseline, "scores-0.json"), JSON.stringify(score("generated", "type", "track")));

  const imported = await importBaselineArtefacts(baseline, ["generated", "incomplete"]);

  expect(imported.missing).toEqual([join(baseline, "incomplete", "input"), join(baseline, "incomplete", "task.md")]);
});

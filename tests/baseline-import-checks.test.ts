import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { ModelClient, ModelCompletion, ModelEvalAgent } from "../packages/skills-autoresearch/src/model-agent.js";
import { orchestrateBaseline } from "../packages/skills-autoresearch/src/orchestrator.js";
import { VerifierConfig } from "../packages/skills-autoresearch/src/schemas.js";
import { score, syntheticConfig, syntheticEvals, tempProject, writeFixture } from "./helpers.js";

/** A score the project accepts: its one dimension scores 0.9 of 1, and the total says the same. */
const consistent = score("notes-001", "summarise-changelog", "summarise", 0.9);
const REMEDY =
  "Correct the file, or move workspace/baseline aside and generate a new baseline with the baseline command.";

/** A baseline assembled by hand: score files, a summary, and a task, input and output per eval. */
async function handAssembledBaseline(
  scoreFiles: unknown[],
  config: unknown = syntheticConfig,
  evals: unknown = syntheticEvals
) {
  const root = await tempProject("baseline-import-");
  await writeFixture(root, config, evals);
  const baselineDir = join(root, "workspace", "baseline");
  const evalDir = join(baselineDir, "notes-001");
  await mkdir(join(evalDir, "input"), { recursive: true });
  await mkdir(join(evalDir, "output"), { recursive: true });
  await writeFile(join(evalDir, "task.md"), "Summarise changes\n");
  await writeFile(join(baselineDir, "summary.json"), "{}\n");
  await Promise.all(
    scoreFiles.map((contents, index) => writeFile(join(baselineDir, `scores-${index}.json`), JSON.stringify(contents)))
  );
  return { root, baselineDir, scorePath: (index: number) => join(baselineDir, `scores-${index}.json`) };
}

const importBaseline = (root: string) => orchestrateBaseline({ projectRoot: root, withBaseline: true });

test("an imported score whose numbers agree is accepted", async () => {
  const { root } = await handAssembledBaseline([consistent]);

  const result = await importBaseline(root);

  expect(result.baselineScores).toEqual([consistent]);
});

test("an imported score is rejected when its total disagrees with its dimension scores", async () => {
  // The issue's example: the output earned 0.9, and the file claims 0.2, so every iteration above 0.2 would pass.
  const { root, scorePath } = await handAssembledBaseline([{ ...consistent, total_score: 0.2 }]);

  await expect(importBaseline(root)).rejects.toThrow(
    `Imported baseline score ${scorePath(0)} has total_score 0.2, but its dimension scores add up to 0.9. ${REMEDY}`
  );
});

test.each([
  ["a maximum the eval does not configure", { ...consistent, max_score: 3 }, "has max_score 3, expected 1"],
  [
    "a dimension the eval does not configure",
    { ...consistent, dimensions: [{ ...consistent.dimensions[0], id: "tone" }] },
    "has unknown dimensions: tone"
  ],
  ["another track", { ...consistent, track_id: "other" }, 'has track_id "other", expected "summarise"'],
  ["another eval type", { ...consistent, eval_type: "other" }, 'has eval_type "other", expected "summarise-changelog"']
])("an imported score with %s is rejected", async (_name, imported, reason) => {
  const { root, scorePath } = await handAssembledBaseline([imported]);

  await expect(importBaseline(root)).rejects.toThrow(`Imported baseline score ${scorePath(0)} ${reason}`);
});

test("an imported score for an eval the project does not have is rejected", async () => {
  const { root, scorePath } = await handAssembledBaseline([consistent, { ...consistent, eval_id: "removed-009" }]);

  await expect(importBaseline(root)).rejects.toThrow(
    `Imported baseline score ${scorePath(1)} is for eval "removed-009", which is not in evals/eval-cases.json. ${REMEDY}`
  );
});

test("a second imported score for the same eval is rejected", async () => {
  const { root, scorePath } = await handAssembledBaseline([consistent, { ...consistent, total_score: 0.9 }]);

  await expect(importBaseline(root)).rejects.toThrow(
    `Imported baseline score ${scorePath(1)} is a second score for eval "notes-001" in the same run. ${REMEDY}`
  );
});

test("a score in the older format is checked like any other, and the error says how it was converted", async () => {
  const { root, scorePath } = await handAssembledBaseline([
    { eval_id: "notes-001", eval_type: "summarise-changelog", scores: { clarity: { score: 2, justification: "Old" } } }
  ]);

  await expect(importBaseline(root)).rejects.toThrow(
    `Imported baseline score ${scorePath(0)} has track_id "summarise-changelog", expected "summarise". ` +
      "The file uses the older score format, which the harness converts with a maximum of 3 for every dimension " +
      `and the eval type as the track id. ${REMEDY}`
  );
});

test("a converted score must still pass the score schema", async () => {
  // A project configured the way the conversion assumes: the track id is the eval type, and the dimension's maximum is 3.
  const config = { ...syntheticConfig, tracks: [{ ...syntheticConfig.tracks[0], id: "summarise-changelog" }] };
  const evals = {
    evals: [{ ...syntheticEvals.evals[0], scoring_dimensions: [{ id: "clarity", label: "Clarity", max_score: 3 }] }]
  };
  const olderFormat = (clarity: number) => ({
    eval_id: "notes-001",
    eval_type: "summarise-changelog",
    scores: { clarity: { score: clarity, justification: "Old" } }
  });

  const accepted = await handAssembledBaseline([olderFormat(2)], config, evals);
  expect((await importBaseline(accepted.root)).baselineScores[0]).toMatchObject({ total_score: 2, max_score: 3 });

  const negative = await handAssembledBaseline([olderFormat(-1)], config, evals);
  await expect(importBaseline(negative.root)).rejects.toThrow(
    `Invalid baseline score ${negative.scorePath(0)}: neither current nor legacy validation succeeded`
  );
});

/** Passes when RESULT.md mentions "risk". */
const VERIFY_SCRIPT = `
import { readFileSync } from "node:fs";
import { join } from "node:path";
const result = readFileSync(join(process.env.AUTORESEARCH_OUTPUT_DIR, "RESULT.md"), "utf8");
if (!result.includes("risk")) { console.error("RESULT.md does not mention risk"); process.exit(1); }
`;

const verifier: VerifierConfig = {
  command: ["node", "verify.mjs"],
  timeout_seconds: 30,
  failed_score_cap: 0.25,
  show_output_to_researcher: false
};

class QueueModelClient implements ModelClient {
  constructor(private readonly responses: ModelCompletion[]) {}
  async complete(): Promise<ModelCompletion> {
    const response = this.responses.shift();
    if (!response) throw new Error("No queued model response");
    return response;
  }
}

/** A baseline the harness generated: the output fails the verifier, so the judge's 0.8 is capped at 0.25. */
async function generatedBaseline(config: unknown, runs = 1) {
  const root = await tempProject("baseline-import-");
  await writeFixture(root, config, syntheticEvals);
  await writeFile(join(root, "verify.mjs"), VERIFY_SCRIPT);
  const responses = Array.from({ length: runs }, () => [
    JSON.stringify({ output_files: [{ path: "RESULT.md", contents: "Parser added.\n" }] }),
    JSON.stringify(score("notes-001", "summarise-changelog", "summarise", 0.8))
  ]).flat();
  await orchestrateBaseline({ projectRoot: root, agent: new ModelEvalAgent(new QueueModelClient(responses)) });
  const baselineDir = join(root, "workspace", "baseline");
  return { root, baselineDir, scorePath: join(baselineDir, "scores-0.json") };
}

async function editJson(path: string, edit: (value: any) => unknown): Promise<void> {
  await writeFile(path, JSON.stringify(edit(JSON.parse(await readFile(path, "utf8")))));
}

test("with a verifier configured, a generated baseline is imported with its capped score", async () => {
  const { root } = await generatedBaseline({ ...syntheticConfig, verifier });

  const result = await importBaseline(root);

  expect(result.baselineScores[0].total_score).toBe(0.25);
  expect(result.baselineScores[0].verification).toMatchObject({ passed: false, judge_total_score: 0.8 });
});

test("with a verifier configured, an imported score that records no verdict is rejected", async () => {
  const { root, scorePath } = await handAssembledBaseline([consistent], { ...syntheticConfig, verifier });

  await expect(importBaseline(root)).rejects.toThrow(
    `Imported baseline score ${scorePath(0)}: a verifier is configured, but the score records no verifier verdict, ` +
      `so the verifier may never have run on this output. ${REMEDY}`
  );
});

test("an imported score that no longer matches the verifier verdict on disk is rejected", async () => {
  const { root, baselineDir, scorePath } = await generatedBaseline({ ...syntheticConfig, verifier });
  await editJson(join(baselineDir, "notes-001", "verifier-result.json"), (verdict) => ({
    ...verdict,
    passed: true,
    exit_code: 0
  }));

  await expect(importBaseline(root)).rejects.toThrow(
    `Imported baseline score ${scorePath} does not match the verifier verdict stored beside the baseline output. ${REMEDY}`
  );
});

test("an imported score that drops the verifier's cap is rejected", async () => {
  const { root, scorePath } = await generatedBaseline({ ...syntheticConfig, verifier });
  await editJson(scorePath, (stored) => ({ ...stored, total_score: 0.8 }));

  await expect(importBaseline(root)).rejects.toThrow(
    `Imported baseline score ${scorePath} has total_score 0.8, expected 0.25 after the failed verifier verdict. ${REMEDY}`
  );
});

test("an imported score that the verifier cannot be checked against is rejected", async () => {
  // A hand-assembled eval directory has no producer transcript, which is where the verifier's input is recorded.
  const { root, scorePath } = await handAssembledBaseline(
    [{ ...consistent, verification: { passed: true, judge_total_score: 0.9 } }],
    { ...syntheticConfig, verifier }
  );

  await expect(importBaseline(root)).rejects.toThrow(
    `Imported baseline score ${scorePath(0)} could not be checked against the verifier verdict: ` +
      'Cannot verify eval "notes-001": the verifier runs on producer output files, but no producer transcript was found'
  );
});

test("an imported score that records a verdict is rejected when the project configures no verifier", async () => {
  const { root, scorePath } = await generatedBaseline({ ...syntheticConfig, verifier });
  await editJson(join(root, "config.json"), (config) => ({ ...config, verifier: undefined }));

  await expect(importBaseline(root)).rejects.toThrow(
    `Imported baseline score ${scorePath} records a verifier verdict, but config.json configures no verifier, ` +
      `so iterations would be compared with a score they are not held to. ${REMEDY}`
  );
});

test("every run of a repeated baseline is checked", async () => {
  const { root, baselineDir } = await generatedBaseline({ ...syntheticConfig, runs_per_eval: 2 }, 2);
  await expect(importBaseline(root)).resolves.toBeTruthy();

  const secondRunScore = join(baselineDir, "repeat-runs", "2", "scores-0.json");
  await editJson(secondRunScore, (stored) => ({ ...stored, total_score: 0.1 }));

  await expect(importBaseline(root)).rejects.toThrow(
    `Imported baseline score ${secondRunScore} has total_score 0.1, but its dimension scores add up to 0.8. ${REMEDY}`
  );
});

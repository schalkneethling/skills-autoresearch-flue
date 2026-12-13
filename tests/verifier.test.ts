import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  ModelClient,
  ModelCompletion,
  ModelEvalAgent,
  ModelRequest,
  ModelSkillResearcher
} from "../packages/skills-autoresearch/src/model-agent.js";
import { orchestrateBaseline } from "../packages/skills-autoresearch/src/orchestrator.js";
import { buildResearchPrompt } from "../packages/skills-autoresearch/src/prompts/research-prompt.js";
import { loadProject } from "../packages/skills-autoresearch/src/project.js";
import { ProjectConfigSchema, parseWithSchema, VerifierConfig } from "../packages/skills-autoresearch/src/schemas.js";
import { validateEvalScore } from "../packages/skills-autoresearch/src/score.js";
import { applyVerifier } from "../packages/skills-autoresearch/src/verifier.js";
import { trackForEval } from "../packages/skills-autoresearch/src/project.js";
import { aggregateScores } from "../packages/skills-autoresearch/src/aggregate.js";
import { score, syntheticConfig, syntheticEvals, tempProject, writeFixture } from "./helpers.js";

/**
 * A verifier that passes when RESULT.md mentions "risk". Each run appends a
 * line to verifier-runs.log in the project root, so a test can count runs.
 */
const VERIFY_SCRIPT = `
import { appendFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
appendFileSync(join(process.env.AUTORESEARCH_PROJECT_ROOT, "verifier-runs.log"), process.env.AUTORESEARCH_EVAL_ID + "\\n");
if (process.env.ANTHROPIC_API_KEY) { console.error("credential leaked"); process.exit(3); }
const result = readFileSync(join(process.env.AUTORESEARCH_OUTPUT_DIR, "RESULT.md"), "utf8");
if (!result.includes("risk")) { console.error("RESULT.md does not mention risk"); process.exit(1); }
`;

const verifier: VerifierConfig = {
  command: ["node", "verify.mjs"],
  timeout_seconds: 30,
  failed_score_cap: 0.25,
  show_output_to_researcher: false
};

async function producedEval(resultContents: string) {
  const root = await tempProject();
  await writeFile(join(root, "verify.mjs"), VERIFY_SCRIPT);
  const evalOutputDir = join(root, "out", "notes-001");
  await mkdir(evalOutputDir, { recursive: true });
  await writeFile(join(evalOutputDir, "RESULT.md"), resultContents);
  await writeFile(
    join(evalOutputDir, "producer-transcript.json"),
    JSON.stringify({
      request: { phase: "producer eval notes-001" },
      response: JSON.stringify({ output_files: [{ path: "RESULT.md", contents: resultContents }] })
    })
  );
  const options = { verifier, projectRoot: root, evalId: "notes-001", evalOutputDir };
  const runs = async () => (await readFile(join(root, "verifier-runs.log"), "utf8")).trim().split("\n").length;
  return { root, evalOutputDir, options, runs };
}

const judged = score("notes-001", "summarise-changelog", "summarise", 0.8);
const evalCase = syntheticEvals.evals[0];
const track = trackForEval(syntheticConfig, evalCase.eval_type);

test("config.json accepts a verifier and applies its defaults", () => {
  const config = parseWithSchema(
    ProjectConfigSchema,
    { ...syntheticConfig, verifier: { command: ["node", "verify.mjs"] } },
    "config.json"
  );
  expect(config.verifier).toEqual({
    command: ["node", "verify.mjs"],
    timeout_seconds: 60,
    failed_score_cap: 0,
    show_output_to_researcher: false
  });
  expect(() => parseWithSchema(ProjectConfigSchema, { ...syntheticConfig, verifier: { command: [] } }, "c")).toThrow();
  expect(() =>
    parseWithSchema(ProjectConfigSchema, { ...syntheticConfig, verifier: { command: ["x"], failed_score_cap: 2 } }, "c")
  ).toThrow();
});

test("a score is unchanged when no verifier is configured", async () => {
  const { options } = await producedEval("Parser added.\n");
  await expect(applyVerifier({ ...options, verifier: undefined }, judged)).resolves.toBe(judged);
});

afterEach(() => {
  vi.unstubAllEnvs();
});

test("a passing verdict is persisted and recorded on the score without changing the total", async () => {
  const { options, evalOutputDir } = await producedEval("Parser added. Migration risk is low.\n");
  // The script exits 3 when it can see this variable, so a pass proves the credential was withheld.
  vi.stubEnv("ANTHROPIC_API_KEY", "test-credential");

  const verified = await applyVerifier(options, judged);

  expect(verified).toEqual({ ...judged, verification: { passed: true, judge_total_score: 0.8 } });
  expect(() => validateEvalScore(verified, evalCase, track)).not.toThrow();
  const persisted = JSON.parse(await readFile(join(evalOutputDir, "verifier-result.json"), "utf8"));
  expect(persisted).toMatchObject({
    eval_id: "notes-001",
    command: ["node", "verify.mjs"],
    passed: true,
    exit_code: 0,
    timed_out: false
  });
  expect(persisted.output_files).toEqual([{ path: "RESULT.md", sha256: expect.stringMatching(/^[a-f0-9]{64}$/) }]);
});

test("a failing verdict caps the total score and keeps the judge's total for audit", async () => {
  const { options, evalOutputDir } = await producedEval("Parser added.\n");

  const verified = await applyVerifier(options, judged);

  expect(verified.total_score).toBe(0.25);
  expect(verified.verification).toEqual({
    passed: false,
    judge_total_score: 0.8,
    failed_score_cap: 0.25,
    // By default the score says how the verifier ended and nothing it printed.
    detail: "Verifier exited with code 1."
  });
  expect(() => validateEvalScore(verified, evalCase, track)).not.toThrow();
  expect(() => validateEvalScore({ ...verified, total_score: 0.8 }, evalCase, track)).toThrow(
    "has total_score 0.8, expected 0.25 after the failed verifier verdict"
  );
  expect(aggregateScores(syntheticConfig, [verified]).overall.normalizedScore).toBe(0.25);
  const persisted = JSON.parse(await readFile(join(evalOutputDir, "verifier-result.json"), "utf8"));
  expect(persisted).toMatchObject({ passed: false, exit_code: 1, stderr: "RESULT.md does not mention risk\n" });
});

test("the score carries the verifier's output only when the project opts in", async () => {
  const { options } = await producedEval("Parser added.\n");

  const verified = await applyVerifier(
    { ...options, verifier: { ...verifier, show_output_to_researcher: true } },
    judged
  );

  expect(verified.verification?.detail).toBe("Verifier exited with code 1.\nRESULT.md does not mention risk");
});

test("a failed verdict never raises a judge total that is already below the cap", async () => {
  const { options } = await producedEval("Parser added.\n");
  const low = score("notes-001", "summarise-changelog", "summarise", 0.1);
  expect((await applyVerifier(options, low)).total_score).toBe(0.1);
});

test("a persisted verdict is reused without running the verifier again", async () => {
  const { options, runs } = await producedEval("Parser added.\n");

  const first = await applyVerifier(options, judged);
  const second = await applyVerifier(options, judged);
  const reuseOnly = await applyVerifier({ ...options, mode: "reuse-only" }, judged);

  expect(second).toEqual(first);
  expect(reuseOnly).toEqual(first);
  await expect(runs()).resolves.toBe(1);
});

test("a persisted verdict is rejected when the output or the command changed since it was written", async () => {
  const { options, evalOutputDir } = await producedEval("Parser added.\n");
  await applyVerifier(options, judged);

  await expect(
    applyVerifier({ ...options, verifier: { ...verifier, command: ["node", "other.mjs"] } }, judged)
  ).rejects.toThrow("it was produced by a different verifier command");

  const changed = "Parser added. No risk.\n";
  await writeFile(join(evalOutputDir, "RESULT.md"), changed);
  await writeFile(
    join(evalOutputDir, "producer-transcript.json"),
    JSON.stringify({
      request: { phase: "producer eval notes-001" },
      response: JSON.stringify({ output_files: [{ path: "RESULT.md", contents: changed }] })
    })
  );
  await expect(applyVerifier(options, judged)).rejects.toThrow("it does not match the current producer output files");
});

test("reuse-only mode refuses to run the verifier when no verdict is persisted", async () => {
  const { options } = await producedEval("Parser added.\n");
  await expect(applyVerifier({ ...options, mode: "reuse-only" }, judged)).rejects.toThrow(
    /a verifier is configured, but .*verifier-result\.json is missing/
  );
});

test("a verifier command that cannot start stops the run instead of counting as a failed verdict", async () => {
  const { options } = await producedEval("Parser added.\n");
  await expect(
    applyVerifier({ ...options, verifier: { ...verifier, command: ["autoresearch-no-such-command"] } }, judged)
  ).rejects.toThrow('Verifier command could not run for eval "notes-001" (autoresearch-no-such-command)');
});

test("a verifier that runs past its timeout fails the verdict", async () => {
  const { root, options } = await producedEval("Parser added.\n");
  await writeFile(join(root, "slow.mjs"), "setTimeout(() => {}, 60_000);\n");

  const verified = await applyVerifier(
    { ...options, verifier: { ...verifier, command: ["node", "slow.mjs"], timeout_seconds: 1 } },
    judged
  );

  expect(verified.verification).toMatchObject({ passed: false, detail: "Verifier timed out." });
  expect(verified.total_score).toBe(0.25);
}, 20_000);

test("the verifier needs producer output and says so when there is none", async () => {
  const root = await tempProject();
  await expect(
    applyVerifier({ verifier, projectRoot: root, evalId: "notes-001", evalOutputDir: join(root, "out") }, judged)
  ).rejects.toThrow('Cannot verify eval "notes-001": the verifier runs on producer output files');
});

class QueueModelClient implements ModelClient {
  readonly requests: ModelRequest[] = [];
  constructor(private readonly responses: ModelCompletion[]) {}
  async complete(request: ModelRequest): Promise<ModelCompletion> {
    this.requests.push(request);
    const response = this.responses.shift();
    if (!response) throw new Error("No queued model response");
    return response;
  }
}

test("a run persists the capped score, and resume accepts it but rejects an edited verdict", async () => {
  const root = await tempProject();
  await writeFixture(root, { ...syntheticConfig, verifier }, syntheticEvals);
  await writeFile(join(root, "verify.mjs"), VERIFY_SCRIPT);
  const client = new QueueModelClient([
    JSON.stringify({ output_files: [{ path: "RESULT.md", contents: "Parser added.\n" }] }),
    JSON.stringify(judged)
  ]);

  const result = await orchestrateBaseline({ projectRoot: root, agent: new ModelEvalAgent(client) });

  const baselineDir = join(root, "workspace", "baseline");
  const persistedScore = JSON.parse(await readFile(join(baselineDir, "scores-0.json"), "utf8"));
  expect(persistedScore.total_score).toBe(0.25);
  expect(persistedScore.verification).toMatchObject({ passed: false, judge_total_score: 0.8 });
  expect(result.aggregate.overall.normalizedScore).toBe(0.25);
  // The judge transcript keeps the judge's own uncapped score.
  const judgeTranscript = JSON.parse(await readFile(join(baselineDir, "notes-001", "judge-transcript.json"), "utf8"));
  expect(JSON.parse(judgeTranscript.response).total_score).toBe(0.8);
  expect(client.requests[1].prompt).not.toContain("verifier-result");

  // Resume reconciles the capped score with the uncapped judge transcript plus the verdict.
  const resumed = await orchestrateBaseline({ projectRoot: root, resume: true });
  expect(resumed.baselineScores[0]).toEqual(persistedScore);

  const verdictPath = join(baselineDir, "notes-001", "verifier-result.json");
  const verdict = JSON.parse(await readFile(verdictPath, "utf8"));
  await writeFile(verdictPath, JSON.stringify({ ...verdict, passed: true, exit_code: 0 }));
  await expect(orchestrateBaseline({ projectRoot: root, resume: true })).rejects.toThrow(
    "persisted score does not match judge transcript and verifier verdict"
  );
});

test("the research prompt names evals whose output failed the verifier", async () => {
  const root = await tempProject();
  await writeFixture(root, syntheticConfig, syntheticEvals);
  const project = await loadProject(root);
  const failed = {
    ...judged,
    total_score: 0,
    verification: { passed: false, judge_total_score: 0.8, failed_score_cap: 0, detail: "Verifier exited with code 1." }
  };
  const request = {
    project,
    iteration: 2,
    previousSkillDir: root,
    candidateSkillDir: root,
    baselineScores: [judged],
    previousAggregate: aggregateScores(syntheticConfig, [failed])
  };
  const promptFor = (previousScores: (typeof judged)[]) =>
    buildResearchPrompt({
      request: { ...request, previousScores },
      workspaceDir: root,
      skillFiles: [],
      referenceFiles: [],
      seedReferenceFiles: [],
      evalFiles: [],
      guidanceLedger: { entries: [] }
    });

  expect(promptFor([failed])).toContain("- notes-001: judge total 0.8/1, capped to 0. Verifier exited with code 1.");
  expect(promptFor([judged])).not.toContain("Verifier failures:");
});

test("a verifier that exits 0 when asked to stop at its timeout still fails the verdict", async () => {
  const { root, options } = await producedEval("Parser added.\n");
  await writeFile(
    join(root, "stubborn.mjs"),
    'process.on("SIGTERM", () => process.exit(0));\nsetTimeout(() => {}, 60_000);\n'
  );

  const verified = await applyVerifier(
    { ...options, verifier: { ...verifier, command: ["node", "stubborn.mjs"], timeout_seconds: 1 } },
    judged
  );

  expect(verified.verification).toMatchObject({ passed: false, detail: "Verifier timed out." });
}, 20_000);

test("producer output at a path the harness reserves is refused before the verifier runs", async () => {
  for (const path of ["verifier-result.json", ".phase-workspaces/verifier/output/report.txt"]) {
    const { evalOutputDir, options } = await producedEval("Mentions risk.\n");
    await mkdir(join(evalOutputDir, path, ".."), { recursive: true });
    await writeFile(join(evalOutputDir, path), "{}");
    await writeFile(
      join(evalOutputDir, "producer-transcript.json"),
      JSON.stringify({
        request: { phase: "producer eval notes-001" },
        response: JSON.stringify({
          output_files: [
            { path: "RESULT.md", contents: "Mentions risk.\n" },
            { path, contents: "{}" }
          ]
        })
      })
    );

    await expect(applyVerifier(options, judged)).rejects.toThrow(/uses a path the harness reserves/u);
  }
});

test("resume checks the verifier verdict even when the judge transcript is gone", async () => {
  const root = await tempProject();
  await writeFixture(root, { ...syntheticConfig, verifier }, syntheticEvals);
  await writeFile(join(root, "verify.mjs"), VERIFY_SCRIPT);
  const client = new QueueModelClient([
    JSON.stringify({ output_files: [{ path: "RESULT.md", contents: "Parser added.\n" }] }),
    JSON.stringify(judged)
  ]);
  await orchestrateBaseline({ projectRoot: root, agent: new ModelEvalAgent(client) });
  const evalDir = join(root, "workspace", "baseline", "notes-001");
  await rm(join(evalDir, "judge-transcript.json"));

  // Unchanged artifacts still resume.
  const resumed = await orchestrateBaseline({ projectRoot: root, resume: true });
  expect(resumed.baselineScores[0].verification).toMatchObject({ passed: false, judge_total_score: 0.8 });

  // An edited verdict no longer matches the persisted score.
  const verdictPath = join(evalDir, "verifier-result.json");
  const verdict = JSON.parse(await readFile(verdictPath, "utf8"));
  await writeFile(verdictPath, JSON.stringify({ ...verdict, passed: true, exit_code: 0 }));
  await expect(orchestrateBaseline({ projectRoot: root, resume: true })).rejects.toThrow(
    "persisted score does not match the verifier verdict"
  );
});

/** A hidden check: it prints the same secret text to stderr and stdout, then fails. */
const HIDDEN_CHECK_OUTPUT = "hidden-check-7f3a: expected section 'Rollback plan'";
const HIDDEN_CHECK_SCRIPT = `
console.error(${JSON.stringify(HIDDEN_CHECK_OUTPUT)});
console.log(${JSON.stringify(HIDDEN_CHECK_OUTPUT)});
process.exit(1);
`;

async function readTree(root: string): Promise<string> {
  const entries = await readdir(root, { recursive: true, withFileTypes: true });
  const contents = await Promise.all(
    entries.filter((entry) => entry.isFile()).map((entry) => readFile(join(entry.parentPath, entry.name), "utf8"))
  );
  return contents.join("\n");
}

/** Runs a baseline whose verifier fails, then one research iteration, and returns what the researcher was given. */
async function researchAfterFailedHiddenCheck(showOutput: boolean | undefined) {
  const root = await tempProject();
  await writeFixture(
    root,
    {
      ...syntheticConfig,
      max_iterations: 1,
      verifier: {
        command: ["node", "hidden-check.mjs"],
        ...(showOutput !== undefined && { show_output_to_researcher: showOutput })
      }
    },
    syntheticEvals
  );
  await writeFile(join(root, "hidden-check.mjs"), HIDDEN_CHECK_SCRIPT);
  const seedSkillDir = join(root, "seed-skill");
  await mkdir(seedSkillDir, { recursive: true });
  await writeFile(join(seedSkillDir, "SKILL.md"), "# Release Summary\n");
  const produced = JSON.stringify({ output_files: [{ path: "RESULT.md", contents: "Parser added.\n" }] });
  const client = new QueueModelClient([
    produced,
    JSON.stringify(judged),
    JSON.stringify({
      summary: "Add risk guidance.",
      resource_decisions: [{ path: "SKILL.md", placement: "skill", reason: "Core instructions." }],
      changes: [{ path: "SKILL.md", contents: "# Release Summary\n\nMention risk.\n" }]
    }),
    produced,
    JSON.stringify(judged)
  ]);

  await orchestrateBaseline({
    projectRoot: root,
    agent: new ModelEvalAgent(client),
    researcher: new ModelSkillResearcher(client),
    runResearch: true,
    seedSkillDir
  });

  const researchRequests = client.requests.filter((request) => request.phase?.startsWith("research iteration"));
  expect(researchRequests).toHaveLength(1);
  const workspace = join(root, "workspace");
  return {
    prompt: researchRequests[0].prompt,
    system: researchRequests[0].system,
    // Every file the harness mounted for the researcher, and everything the research phase wrote into the skill.
    researchWorkspace: await readTree(join(workspace, ".phase-workspaces", "research-1")),
    candidateSkill: await readTree(join(workspace, "iterations", "1", "skill")),
    baselineScore: await readFile(join(workspace, "baseline", "scores-0.json"), "utf8"),
    verdict: JSON.parse(await readFile(join(workspace, "baseline", "notes-001", "verifier-result.json"), "utf8"))
  };
}

test("by default no verifier output reaches the researcher, and the human still gets all of it", async () => {
  const given = await researchAfterFailedHiddenCheck(undefined);

  // The researcher learns that the verifier failed and how it ended.
  expect(given.prompt).toContain("Verifier failures:");
  expect(given.prompt).toContain("- notes-001: judge total 0.8/1, capped to 0. Verifier exited with code 1.");
  // Nothing the command printed is in the prompt, the mounted files, the persisted score, or RESEARCH.md.
  for (const [where, text] of Object.entries({
    prompt: given.prompt,
    system: given.system,
    researchWorkspace: given.researchWorkspace,
    candidateSkill: given.candidateSkill,
    baselineScore: given.baselineScore
  })) {
    expect(text, where).not.toContain("hidden-check-7f3a");
    expect(text, where).not.toContain("Rollback plan");
  }
  expect(given.candidateSkill).toContain("# Research Summary");
  // verifier-result.json keeps both streams for the person reviewing the run.
  expect(given.verdict).toMatchObject({
    passed: false,
    exit_code: 1,
    stderr: `${HIDDEN_CHECK_OUTPUT}\n`,
    stdout: `${HIDDEN_CHECK_OUTPUT}\n`
  });
});

test("show_output_to_researcher puts the verifier's output in the research prompt", async () => {
  const given = await researchAfterFailedHiddenCheck(true);

  expect(given.prompt).toContain(HIDDEN_CHECK_OUTPUT);
});

test("resume refuses a score whose verifier detail holds output the current setting hides", async () => {
  const root = await tempProject();
  await writeFixture(root, { ...syntheticConfig, verifier }, syntheticEvals);
  await writeFile(join(root, "verify.mjs"), VERIFY_SCRIPT);
  const client = new QueueModelClient([
    JSON.stringify({ output_files: [{ path: "RESULT.md", contents: "Parser added.\n" }] }),
    JSON.stringify(judged)
  ]);
  await orchestrateBaseline({ projectRoot: root, agent: new ModelEvalAgent(client) });

  // A harness version before this setting wrote the command's output into the score.
  const scorePath = join(root, "workspace", "baseline", "scores-0.json");
  const persisted = JSON.parse(await readFile(scorePath, "utf8"));
  persisted.verification.detail = "Verifier exited with code 1.\nRESULT.md does not mention risk";
  await writeFile(scorePath, JSON.stringify(persisted));

  await expect(orchestrateBaseline({ projectRoot: root, resume: true })).rejects.toThrow(
    "its verification.detail was written under a different verifier.show_output_to_researcher setting"
  );
});

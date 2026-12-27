import { chmod, mkdir, readdir, readFile, rm, symlink, truncate, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { main } from "../packages/skills-autoresearch/src/cli.js";
import { runDeterminizationReport } from "../packages/skills-autoresearch/src/determinization/run.js";
import {
  DirectModelDeterminizationTransport,
  FlueDeterminizationTransport,
  StaticDeterminizationTransport,
  type DeterminizationTransport
} from "../packages/skills-autoresearch/src/determinization/transport.js";
import type { FlueRoleDispatcher } from "../packages/skills-autoresearch/src/flue-runtime.js";
import type { ModelClient } from "../packages/skills-autoresearch/src/model-agent.js";
import { score, tempProject, writeFixture, syntheticConfig, syntheticEvals } from "./helpers.js";

const fixtureProject = resolve("fixtures/projects/release-notes-alpha");
const fixtureResponse = resolve("fixtures/expected/determinization/release-notes-alpha/analysis-response.json");
const fixtureReport = resolve("fixtures/expected/determinization/release-notes-alpha/report.md");
const catalogRoot = resolve("packages/skills-autoresearch/catalog/deterministic-assets");

async function response() {
  return JSON.parse(await readFile(fixtureResponse, "utf8")) as unknown;
}

test("runs the release-notes fixture deterministically and preserves the read-only boundary", async () => {
  const output = await tempProject("det-integration-");
  const skillPath = join(fixtureProject, "seed-skill", "SKILL.md");
  const catalogPath = join(catalogRoot, "language.json");
  const before = await Promise.all([readFile(skillPath), readFile(catalogPath)]);
  const result = await runDeterminizationReport({
    projectRoot: fixtureProject,
    outputRoot: output,
    catalogRoot,
    transport: new StaticDeterminizationTransport(await response())
  });
  const report = await readFile(result.paths.report, "utf8");
  expect(result).toMatchObject({
    selectedSkillSource: "origin_skill",
    opportunityCount: 1,
    recommendationCount: 3,
    cost: { plannedCalls: 0, actualCalls: 0 }
  });
  expect(report).toContain("partially_deterministic");
  expect(report).toContain("LanguageTool may contribute");
  expect(report).toContain("Custom LanguageTool rules");
  expect(report).toContain("editorial judgment");
  expect(report).toContain("suggested and unverified");
  expect(report).toBe(await readFile(fixtureReport, "utf8"));
  const source = JSON.parse(await readFile(result.paths.source, "utf8")) as { inputs: Array<{ path: string }> };
  expect(source.inputs.map(({ path }) => path)).toEqual(
    expect.arrayContaining([
      "evaluation/CHANGELOG.md",
      "evaluation/notes-001/input/CHANGELOG.md",
      "evaluation/notes-001/task.md"
    ])
  );
  expect(await Promise.all([readFile(skillPath), readFile(catalogPath)])).toEqual(before);
});

test("counts model calls from the transport capability rather than its name", async () => {
  const recordedResponse = await response();
  const result = await runDeterminizationReport({
    projectRoot: fixtureProject,
    outputRoot: await tempProject("det-call-capability-"),
    catalogRoot,
    transport: {
      name: "custom-recording",
      makesModelCall: false,
      async analyze(request) {
        return { response: recordedResponse, transcript: { request, response: recordedResponse } };
      }
    }
  });

  expect(result.cost).toMatchObject({ plannedCalls: 0, actualCalls: 0 });
});

test("rejects a symlinked input root before invoking the transport", async () => {
  const links = await tempProject("det-symlink-root-");
  const linkedSkill = join(links, "linked-skill");
  await symlink(join(fixtureProject, "seed-skill"), linkedSkill);
  let calls = 0;
  await expect(
    runDeterminizationReport({
      projectRoot: fixtureProject,
      skillDir: linkedSkill,
      outputRoot: await tempProject("det-symlink-output-"),
      catalogRoot,
      transport: {
        name: "audit-spy",
        makesModelCall: false,
        async analyze(request) {
          calls += 1;
          const response = { schema_version: "1.0.0", opportunities: [] };
          return {
            response,
            transcript: { request, response }
          };
        }
      }
    })
  ).rejects.toThrow(/Symbolic links are not valid determinization/);
  expect(calls).toBe(0);
});

test("rejects output beneath a selected read-only root before invoking the transport", async () => {
  let calls = 0;
  await expect(
    runDeterminizationReport({
      projectRoot: fixtureProject,
      outputRoot: join(fixtureProject, "seed-skill", "generated-report"),
      catalogRoot,
      transport: {
        name: "audit-spy",
        makesModelCall: false,
        async analyze(request) {
          calls += 1;
          const response = { schema_version: "1.0.0", opportunities: [] };
          return { response, transcript: { request, response } };
        }
      }
    })
  ).rejects.toThrow(/must not be inside/);
  expect(calls).toBe(0);
});

test("rejects symlinked project and output roots before invoking the transport", async () => {
  const links = await tempProject("det-root-links-");
  const linkedProject = join(links, "project");
  const linkedOutput = join(links, "output");
  await symlink(fixtureProject, linkedProject);
  await symlink(await tempProject("det-real-output-"), linkedOutput);
  let calls = 0;
  const transport = {
    name: "audit-spy",
    makesModelCall: false,
    async analyze(request: Parameters<DeterminizationTransport["analyze"]>[0]) {
      calls += 1;
      const response = { schema_version: "1.0.0", opportunities: [] };
      return { response, transcript: { request, response } };
    }
  } satisfies DeterminizationTransport;
  await expect(
    runDeterminizationReport({ projectRoot: linkedProject, outputRoot: await tempProject(), catalogRoot, transport })
  ).rejects.toThrow(/Symbolic links are not valid determinization project roots/);
  await expect(
    runDeterminizationReport({ projectRoot: fixtureProject, outputRoot: linkedOutput, catalogRoot, transport })
  ).rejects.toThrow(/output root or nearest existing parent must not be a symlink/);
  expect(calls).toBe(0);
});

test("rejects an oversized input before attempting to read it", async () => {
  const root = await tempProject("det-oversized-input-");
  await writeFixture(root, syntheticConfig, syntheticEvals);
  await mkdir(join(root, "seed-skill"));
  await writeFile(join(root, "seed-skill", "SKILL.md"), "# Seed\n");
  const oversized = join(root, "evals", "oversized.txt");
  await writeFile(oversized, "");
  await truncate(oversized, 256 * 1024 + 1);
  await chmod(oversized, 0);
  try {
    await expect(
      runDeterminizationReport({
        projectRoot: root,
        outputRoot: await tempProject("det-oversized-output-"),
        catalogRoot,
        transport: new StaticDeterminizationTransport(await response())
      })
    ).rejects.toThrow(/Determinization input exceeds 256 KiB: .*oversized\.txt/);
  } finally {
    await chmod(oversized, 0o600);
  }
});

test("CLI prints an absolute inspectable path and resumes without a model call", async () => {
  const output = await tempProject("det-cli-");
  const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
  try {
    await main([
      "determinize",
      "report",
      "--project",
      fixtureProject,
      "--response-file",
      fixtureResponse,
      "--catalog-root",
      catalogRoot,
      "--output",
      output
    ]);
    expect(log.mock.calls.flat().join("\n")).toContain(`Determinization report: ${join(output, "report.md")}`);
    expect(log.mock.calls.flat().join("\n")).toContain("model calls: 0");
    await rm(join(output, "report.md"));
    log.mockClear();
    await main([
      "determinize",
      "report",
      "--project",
      fixtureProject,
      "--resume",
      "--catalog-root",
      catalogRoot,
      "--output",
      output
    ]);
    expect(await readFile(join(output, "report.md"), "utf8")).toContain("partially_deterministic");
    expect(log.mock.calls.flat().join("\n")).toContain("model calls: 0");
  } finally {
    log.mockRestore();
  }
});

test("post-run selection chooses the highest scored iteration with deterministic tie-breaking", async () => {
  const root = await tempProject("det-selection-");
  await writeFixture(root, syntheticConfig, syntheticEvals);
  await mkdir(join(root, "seed-skill"));
  await writeFile(join(root, "seed-skill", "SKILL.md"), "# Seed\n");
  for (const [iteration, score] of [
    [1, 0.9],
    [2, 0.9]
  ] as const) {
    const skill = join(root, "workspace", "iterations", String(iteration), "skill");
    await mkdir(skill, { recursive: true });
    await writeFile(join(skill, "SKILL.md"), `# Iteration ${iteration}\n`);
    await writeFile(
      join(root, "workspace", "iterations", String(iteration), "summary.json"),
      JSON.stringify({ overall: { normalizedScore: score } })
    );
  }
  const output = await tempProject("det-selection-output-");
  const result = await runDeterminizationReport({
    projectRoot: root,
    catalogRoot,
    outputRoot: output,
    transport: new StaticDeterminizationTransport({ schema_version: "1.0.0", opportunities: [] })
  });
  expect(result.selectedSkillSource).toBe("best_iteration");
  expect(result.selectedSkillDir).toBe(join(root, "workspace", "iterations", "1", "skill"));
});

test("post-run selection skips an iteration in which an eval scored below its baseline", async () => {
  const root = await tempProject("det-selection-regressed-");
  await writeFixture(root, syntheticConfig, syntheticEvals);
  await mkdir(join(root, "seed-skill"));
  await writeFile(join(root, "seed-skill", "SKILL.md"), "# Seed\n");
  const evalCase = syntheticEvals.evals[0];
  const writeScore = async (directory: string, total: number) => {
    await mkdir(directory, { recursive: true });
    await writeFile(
      join(directory, "scores-0.json"),
      JSON.stringify(score(evalCase.id, evalCase.eval_type, "summarise", total))
    );
  };
  await writeScore(join(root, "workspace", "baseline"), 0.5);
  // Iteration 1 has the higher aggregate in its summary, but its eval fell below the baseline's 0.5.
  for (const [iteration, normalizedScore, evalTotal] of [
    [1, 0.9, 0.4],
    [2, 0.7, 0.7]
  ] as const) {
    const iterationDir = join(root, "workspace", "iterations", String(iteration));
    await mkdir(join(iterationDir, "skill"), { recursive: true });
    await writeFile(join(iterationDir, "skill", "SKILL.md"), `# Iteration ${iteration}\n`);
    await writeFile(join(iterationDir, "summary.json"), JSON.stringify({ overall: { normalizedScore } }));
    await writeScore(iterationDir, evalTotal);
  }
  const run = async () =>
    runDeterminizationReport({
      projectRoot: root,
      catalogRoot,
      outputRoot: await tempProject("det-selection-regressed-output-"),
      transport: new StaticDeterminizationTransport({ schema_version: "1.0.0", opportunities: [] })
    });

  const result = await run();
  expect(result.selectedSkillSource).toBe("best_iteration");
  expect(result.selectedSkillDir).toBe(join(root, "workspace", "iterations", "2", "skill"));

  // When every iteration regressed, selection falls back to the origin skill.
  await writeScore(join(root, "workspace", "iterations", "2"), 0.1);
  const fallback = await run();
  expect(fallback.selectedSkillSource).toBe("origin_skill");
});

test("post-run selection with test evals skips an overfit iteration and ranks by the test score", async () => {
  const root = await tempProject("det-selection-split-");
  const ids = ["notes-001", "notes-002", "held-out-003", "held-out-004"];
  const evals = {
    evals: ids.map((id) => ({
      ...syntheticEvals.evals[0],
      id,
      ...(id.startsWith("held-out") && { split: "test" as const })
    }))
  };
  await writeFixture(root, syntheticConfig, evals);
  await mkdir(join(root, "seed-skill"));
  await writeFile(join(root, "seed-skill", "SKILL.md"), "# Seed\n");
  const writeScores = async (directory: string, totals: number[]) => {
    await mkdir(directory, { recursive: true });
    for (const [index, total] of totals.entries()) {
      await writeFile(
        join(directory, `scores-${index}.json`),
        JSON.stringify(score(ids[index], "summarise-changelog", "summarise", total))
      );
    }
  };
  await writeScores(join(root, "workspace", "baseline"), [0.4, 0.4, 0.4, 0.4]);
  // Totals are train, train, test, test.
  // Iteration 1 has the highest overall score, but its test score did not rise: the research run rejects it.
  // Iteration 2 has the highest train score among the accepted ones. Iteration 3 has the highest test score.
  for (const [iteration, totals] of [
    [1, [1, 1, 0.4, 0.4]],
    [2, [0.9, 0.9, 0.5, 0.5]],
    [3, [0.5, 0.5, 0.7, 0.7]]
  ] as const) {
    const iterationDir = join(root, "workspace", "iterations", String(iteration));
    await mkdir(join(iterationDir, "skill"), { recursive: true });
    await writeFile(join(iterationDir, "skill", "SKILL.md"), `# Iteration ${iteration}\n`);
    const normalizedScore = totals.reduce((sum, total) => sum + total, 0) / totals.length;
    await writeFile(join(iterationDir, "summary.json"), JSON.stringify({ overall: { normalizedScore } }));
    await writeScores(iterationDir, [...totals]);
  }

  const result = await runDeterminizationReport({
    projectRoot: root,
    catalogRoot,
    outputRoot: await tempProject("det-selection-split-output-"),
    transport: new StaticDeterminizationTransport({ schema_version: "1.0.0", opportunities: [] })
  });

  expect(result.selectedSkillSource).toBe("best_iteration");
  expect(result.selectedSkillDir).toBe(join(root, "workspace", "iterations", "3", "skill"));

  // Without score files only the summaries remain, and selection ranks them by their recorded test score.
  await rm(join(root, "workspace", "baseline"), { recursive: true });
  for (const [iteration, overall, test] of [
    [1, 0.75, 0.5],
    [2, 0.65, 0.8],
    [3, 0.6, 0.6]
  ] as const) {
    const iterationDir = join(root, "workspace", "iterations", String(iteration));
    for (const index of [0, 1, 2, 3]) await rm(join(iterationDir, `scores-${index}.json`));
    await writeFile(
      join(iterationDir, "summary.json"),
      JSON.stringify({ overall: { normalizedScore: overall }, splits: { test: { normalizedScore: test } } })
    );
  }
  const summaryOnly = await runDeterminizationReport({
    projectRoot: root,
    catalogRoot,
    outputRoot: await tempProject("det-selection-split-summary-output-"),
    transport: new StaticDeterminizationTransport({ schema_version: "1.0.0", opportunities: [] })
  });
  expect(summaryOnly.selectedSkillDir).toBe(join(root, "workspace", "iterations", "2", "skill"));
});

test("post-run selection compares the means of repeated runs and skips an iteration with a missing run", async () => {
  const root = await tempProject("det-selection-repeat-");
  await writeFixture(root, { ...syntheticConfig, runs_per_eval: 2 }, syntheticEvals);
  await mkdir(join(root, "seed-skill"));
  await writeFile(join(root, "seed-skill", "SKILL.md"), "# Seed\n");
  const evalCase = syntheticEvals.evals[0];
  // Writes one score per run: run 1 in the phase directory, run 2 in repeat-runs/2.
  const writeRuns = async (phaseDir: string, totals: number[]) => {
    for (const [index, total] of totals.entries()) {
      const directory = index === 0 ? phaseDir : join(phaseDir, "repeat-runs", String(index + 1));
      await mkdir(directory, { recursive: true });
      await writeFile(
        join(directory, "scores-0.json"),
        JSON.stringify(score(evalCase.id, evalCase.eval_type, "summarise", total))
      );
    }
  };
  await writeRuns(join(root, "workspace", "baseline"), [0.4, 0.6]);
  // Iteration 1: run 1 is below the baseline's run 1, but its mean of 0.6 beats the baseline's 0.5.
  // Iteration 2: the higher summary score, but run 2 was never scored.
  for (const [iteration, normalizedScore, totals] of [
    [1, 0.6, [0.3, 0.9]],
    [2, 0.9, [0.9]]
  ] as const) {
    const iterationDir = join(root, "workspace", "iterations", String(iteration));
    await mkdir(join(iterationDir, "skill"), { recursive: true });
    await writeFile(join(iterationDir, "skill", "SKILL.md"), `# Iteration ${iteration}\n`);
    await writeFile(join(iterationDir, "summary.json"), JSON.stringify({ overall: { normalizedScore } }));
    await writeRuns(iterationDir, [...totals]);
  }

  const result = await runDeterminizationReport({
    projectRoot: root,
    catalogRoot,
    outputRoot: await tempProject("det-selection-repeat-output-"),
    transport: new StaticDeterminizationTransport({ schema_version: "1.0.0", opportunities: [] })
  });

  expect(result.selectedSkillSource).toBe("best_iteration");
  expect(result.selectedSkillDir).toBe(join(root, "workspace", "iterations", "1", "skill"));
});

test("post-run selection keeps the earlier iteration when a later gain is inside the noise margin", async () => {
  const root = await tempProject("det-selection-margin-");
  await writeFixture(root, { ...syntheticConfig, noise_margin: 0.03, target_score: 0.95 }, syntheticEvals);
  await mkdir(join(root, "seed-skill"));
  await writeFile(join(root, "seed-skill", "SKILL.md"), "# Seed\n");
  // The research run reports iteration 1 as best here, because 0.86 is not ahead of 0.85 by more than 0.03.
  for (const [iteration, normalizedScore] of [
    [1, 0.85],
    [2, 0.86]
  ] as const) {
    const iterationDir = join(root, "workspace", "iterations", String(iteration));
    await mkdir(join(iterationDir, "skill"), { recursive: true });
    await writeFile(join(iterationDir, "skill", "SKILL.md"), `# Iteration ${iteration}\n`);
    await writeFile(join(iterationDir, "summary.json"), JSON.stringify({ overall: { normalizedScore } }));
  }

  const result = await runDeterminizationReport({
    projectRoot: root,
    catalogRoot,
    outputRoot: await tempProject("det-selection-margin-output-"),
    transport: new StaticDeterminizationTransport({ schema_version: "1.0.0", opportunities: [] })
  });

  expect(result.selectedSkillDir).toBe(join(root, "workspace", "iterations", "1", "skill"));
});

const HIDDEN_CHECK_OUTPUT = "hidden-check-7f3a: expected section 'Rollback plan'";
/** A hidden test file the verifier command copied into its workspace and left there. */
const HIDDEN_CHECK_SOURCE = "hidden-check-source-91c2";
const ENDED_WITHOUT_OUTPUT = "Verifier exited with code 1.";

interface FailedHiddenCheckOptions {
  showOutputToResearcher?: boolean;
  /** Where the failed eval was run: an iteration (the default), or the baseline of a project with no iteration. */
  phase?: "iteration" | "baseline";
  /** The `verification.detail` of the failed eval's score. */
  scoreDetail?: string;
}

/** One eval that failed the verifier, in run 1 and in a repeated run 2, and what the determinizer was sent. */
async function determinizeAfterFailedHiddenCheck(options: FailedHiddenCheckOptions = {}) {
  const { showOutputToResearcher, phase = "iteration", scoreDetail = ENDED_WITHOUT_OUTPUT } = options;
  const root = await tempProject("det-verifier-output-");
  await writeFixture(
    root,
    {
      ...syntheticConfig,
      verifier: {
        command: ["node", "verify.mjs"],
        ...(showOutputToResearcher !== undefined && { show_output_to_researcher: showOutputToResearcher })
      }
    },
    syntheticEvals
  );
  await mkdir(join(root, "seed-skill"));
  await writeFile(join(root, "seed-skill", "SKILL.md"), "# Seed\n");
  // An iteration keeps its eval output under outputs/, and the baseline keeps each eval's directory at its top.
  const phaseDir =
    phase === "iteration" ? join(root, "workspace", "iterations", "1") : join(root, "workspace", "baseline");
  const outputsIn = (runDir: string) => (phase === "iteration" ? join(runDir, "outputs") : runDir);
  if (phase === "iteration") {
    await mkdir(join(phaseDir, "skill"), { recursive: true });
    await writeFile(join(phaseDir, "skill", "SKILL.md"), "# Iteration 1\n");
  }
  await mkdir(phaseDir, { recursive: true });
  await writeFile(join(phaseDir, "summary.json"), JSON.stringify({ overall: { normalizedScore: 0.25 } }));
  await writeFile(
    join(phaseDir, "scores-0.json"),
    JSON.stringify({
      ...score("notes-001", "summarise-changelog", "summarise", 0.25),
      verification: { passed: false, judge_total_score: 0.25, failed_score_cap: 0.25, detail: scoreDetail }
    })
  );
  for (const outputs of [outputsIn(phaseDir), outputsIn(join(phaseDir, "repeat-runs", "2"))]) {
    const evalOutput = join(outputs, "notes-001");
    await mkdir(join(evalOutput, "output"), { recursive: true });
    await writeFile(join(evalOutput, "output", "RESULT.md"), "Producer output: parser added.\n");
    await writeFile(
      join(evalOutput, "verifier-result.json"),
      JSON.stringify({
        eval_id: "notes-001",
        command: ["node", "verify.mjs"],
        passed: false,
        exit_code: 1,
        timed_out: false,
        stdout: HIDDEN_CHECK_OUTPUT,
        stderr: HIDDEN_CHECK_OUTPUT,
        output_files: []
      })
    );
    // The verifier runs in a copy of the eval's output, and whatever it writes there stays on disk.
    const verifierWorkspace = join(evalOutput, ".phase-workspaces", "verifier", "output");
    await mkdir(verifierWorkspace, { recursive: true });
    await writeFile(join(verifierWorkspace, "hidden.test.mjs"), `// ${HIDDEN_CHECK_SOURCE}\n`);
  }

  const prompts: string[] = [];
  const response = { schema_version: "1.0.0", opportunities: [] };
  const transport: DeterminizationTransport = {
    name: "capturing",
    makesModelCall: false,
    async analyze(request) {
      prompts.push(request.prompt);
      return { response, transcript: { request, response } };
    }
  };
  const outputRoot = await tempProject("det-verifier-output-report-");
  const report = runDeterminizationReport({ projectRoot: root, catalogRoot, outputRoot, transport });
  return { report, phaseDir, prompts, prompt: async () => (await report, prompts.join("\n")), outputRoot };
}

async function readTree(root: string): Promise<string> {
  const entries = await readdir(root, { recursive: true, withFileTypes: true });
  const files = entries.filter((entry) => entry.isFile()).map((entry) => join(entry.parentPath, entry.name));
  return (await Promise.all(files.map((file) => readFile(file, "utf8")))).join("\n");
}

describe.each(["iteration", "baseline"] as const)("verifier output of a failed eval in the %s", (phase) => {
  test.each([
    ["by default", undefined],
    ["when the project hides it from the researcher", false]
  ])("is not sent to the determinizer %s", async (_name, showOutputToResearcher) => {
    const run = await determinizeAfterFailedHiddenCheck({ phase, showOutputToResearcher });
    const prompt = await run.prompt();
    const artifacts = await readTree(run.outputRoot);

    expect(prompt).not.toContain("hidden-check-7f3a");
    expect(prompt).not.toContain("verifier-result.json");
    // Files the verifier command left in its workspace, such as a copied hidden test, stay out too.
    expect(prompt).not.toContain(HIDDEN_CHECK_SOURCE);
    expect(prompt).not.toContain(".phase-workspaces/verifier");
    // The files written for a person, and for an agent to act on, are built from that prompt and its answer.
    expect(artifacts).not.toContain("hidden-check-7f3a");
    expect(artifacts).not.toContain(HIDDEN_CHECK_SOURCE);
    // The producer's own output still reaches the determinizer, and so does how the verifier ended.
    expect(prompt).toContain("notes-001/output/RESULT.md");
    expect(prompt).toContain("Producer output: parser added.");
    expect(prompt).toContain(ENDED_WITHOUT_OUTPUT);
  });

  test("is sent to the determinizer when the project shows it to the researcher", async () => {
    const run = await determinizeAfterFailedHiddenCheck({
      phase,
      showOutputToResearcher: true,
      scoreDetail: `${ENDED_WITHOUT_OUTPUT}\n${HIDDEN_CHECK_OUTPUT}`
    });
    const prompt = await run.prompt();

    expect(prompt).toContain(HIDDEN_CHECK_OUTPUT);
    expect(prompt).toContain(HIDDEN_CHECK_SOURCE);
  });

  test("stops the report when a score still holds it from a run that showed it", async () => {
    // The scores were written while show_output_to_researcher was true, and the project has since turned it off.
    const run = await determinizeAfterFailedHiddenCheck({
      phase,
      showOutputToResearcher: false,
      scoreDetail: `${ENDED_WITHOUT_OUTPUT}\n${HIDDEN_CHECK_OUTPUT}`
    });

    await expect(run.report).rejects.toThrow(
      `Cannot write a determinization report: the score for eval "notes-001" in ${run.phaseDir} holds verifier output, ` +
        "but verifier.show_output_to_researcher is off"
    );
    expect(run.prompts).toHaveLength(0);
  });
});

test("an iteration's verdict files reach the determinizer when the project shows verifier output", async () => {
  const run = await determinizeAfterFailedHiddenCheck({ showOutputToResearcher: true });
  const prompt = await run.prompt();

  expect(prompt).toContain("outputs/notes-001/verifier-result.json");
  expect(prompt).toContain("repeat-runs/2/outputs/notes-001/verifier-result.json");
});

test("direct-model and Flue transports preserve their role boundary", async () => {
  const model = { provider: "anthropic" as const, name: "claude-sonnet-4-6" };
  const request = { system: "system", prompt: "prompt", model };
  const client: ModelClient = {
    async complete() {
      return { text: '{"schema_version":"1.0.0","opportunities":[]}', usage: { inputTokens: 10 } };
    }
  };
  const direct = await new DirectModelDeterminizationTransport(client).analyze(request);
  expect(direct.response).toEqual({ schema_version: "1.0.0", opportunities: [] });
  expect(direct.usage).toEqual({ inputTokens: 10 });

  const determinize = vi.fn<FlueRoleDispatcher["determinize"]>(async ({ prompt, model: dispatchedModel }) => {
    return {
      data: { schema_version: "1.0.0", opportunities: [] },
      text: "submitted",
      usage: {
        inputTokens: 10,
        outputTokens: 5,
        cacheCreationInputTokens: 2,
        cacheReadInputTokens: 3
      },
      costUsd: 0.0033,
      instanceId: `${dispatchedModel}:${prompt}`,
      submissionId: "submission-1"
    };
  });
  const dispatcher: FlueRoleDispatcher = {
    determinize,
    produce: vi.fn(async () => {
      throw new Error("Unexpected producer dispatch");
    }),
    judge: vi.fn(async () => {
      throw new Error("Unexpected judge dispatch");
    }),
    research: vi.fn(async () => {
      throw new Error("Unexpected researcher dispatch");
    })
  };
  const flue = await new FlueDeterminizationTransport(dispatcher).analyze(request);
  expect(determinize).toHaveBeenCalledExactlyOnceWith({
    prompt: "prompt",
    model: "anthropic/claude-sonnet-4-6"
  });
  expect(dispatcher.produce).not.toHaveBeenCalled();
  expect(dispatcher.judge).not.toHaveBeenCalled();
  expect(dispatcher.research).not.toHaveBeenCalled();
  expect(flue).toEqual({
    response: { schema_version: "1.0.0", opportunities: [] },
    transcript: {
      request,
      response: { schema_version: "1.0.0", opportunities: [] }
    },
    usage: {
      inputTokens: 10,
      outputTokens: 5,
      cacheCreationInputTokens: 2,
      cacheReadInputTokens: 3
    },
    costUsd: 0.0033
  });
});

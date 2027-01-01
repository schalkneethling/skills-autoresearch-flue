import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { calibrateNoise } from "../packages/skills-autoresearch/src/calibration.js";
import {
  applyOutputFiles,
  ModelClient,
  ModelEvalAgent,
  ModelRequest
} from "../packages/skills-autoresearch/src/model-agent.js";
import { orchestrateBaseline } from "../packages/skills-autoresearch/src/orchestrator.js";
import { score, syntheticConfig, syntheticEvals, tempProject, writeFixture } from "./helpers.js";

const evals = { evals: [{ ...syntheticEvals.evals[0], id: "notes-001", input_files: ["notes-001/CHANGELOG.md"] }] };
const inputFile = (root: string) => join(root, "input", "notes-001", "CHANGELOG.md");

async function projectWithInputFile() {
  const root = await tempProject("judge-input-");
  await writeFixture(root, syntheticConfig, evals);
  await mkdir(join(root, "input", "notes-001"), { recursive: true });
  await writeFile(inputFile(root), "ORIGINAL_INPUT\n");
  return { root, evalDir: join(root, "workspace", "baseline", "notes-001") };
}

/** Answers by phase. `onProducer` runs while a producer call is pending, and `judgeFails` makes a judge call throw. */
function scriptedClient(
  options: { onProducer?: (call: number) => Promise<void>; outputFiles?: unknown[]; judgeFails?: () => boolean } = {}
) {
  const requests: ModelRequest[] = [];
  let producerCalls = 0;
  const client: ModelClient = {
    async complete(request) {
      requests.push(request);
      if (request.phase?.startsWith("producer")) {
        producerCalls += 1;
        await options.onProducer?.(producerCalls);
        return JSON.stringify({
          output_files: options.outputFiles ?? [{ path: "RESULT.md", contents: "Summary\n" }]
        });
      }
      if (options.judgeFails?.()) throw new Error("The judge call failed");
      return JSON.stringify(score("notes-001", "summarise-changelog", "summarise", 0.8));
    }
  };
  const ofPhase = (phase: string) => requests.filter((request) => request.phase?.startsWith(phase));
  return { agent: new ModelEvalAgent(client), producers: () => ofPhase("producer"), judges: () => ofPhase("judge") };
}

test("a resumed run that runs only the judge shows it the input files the producer received", async () => {
  const { root } = await projectWithInputFile();
  let judgeFails = true;
  // The file changes after the producer has its copy, and the interrupted run leaves the judge still to do.
  const { agent, producers, judges } = scriptedClient({
    onProducer: () => writeFile(inputFile(root), "EDITED_AFTER_THE_COPY\n"),
    judgeFails: () => judgeFails
  });
  await expect(orchestrateBaseline({ projectRoot: root, agent })).rejects.toThrow("The judge call failed");
  await writeFile(inputFile(root), "ORIGINAL_INPUT\n");
  judgeFails = false;

  await orchestrateBaseline({ projectRoot: root, agent, resume: true });

  expect(producers()).toHaveLength(1);
  expect(judges().at(-1)!.prompt).toContain("ORIGINAL_INPUT");
  expect(judges().at(-1)!.prompt).not.toContain("EDITED_AFTER_THE_COPY");
});

test("a resumed run stops when the producer's copy is gone, and removing the eval's output lets it finish", async () => {
  const { root, evalDir } = await projectWithInputFile();
  let judgeFails = true;
  const { agent, producers } = scriptedClient({ judgeFails: () => judgeFails });
  await expect(orchestrateBaseline({ projectRoot: root, agent })).rejects.toThrow("The judge call failed");
  judgeFails = false;
  await rm(join(evalDir, ".phase-workspaces"), { recursive: true });

  await expect(orchestrateBaseline({ projectRoot: root, agent, resume: true })).rejects.toThrow(
    `Cannot judge eval "notes-001": the copy of the input files its producer received is missing ` +
      `(${join(evalDir, ".phase-workspaces", "producer", "input")}). Remove ${evalDir} so the producer runs again.`
  );

  await rm(evalDir, { recursive: true });
  await orchestrateBaseline({ projectRoot: root, agent, resume: true });
  expect(producers()).toHaveLength(2);
});

test("a producer copy that lost a declared input file is treated as missing, not as an eval without input", async () => {
  const { root, evalDir } = await projectWithInputFile();
  let judgeFails = true;
  const { agent, judges } = scriptedClient({ judgeFails: () => judgeFails });
  await expect(orchestrateBaseline({ projectRoot: root, agent })).rejects.toThrow("The judge call failed");
  judgeFails = false;
  const judgeCalls = judges().length;
  await rm(join(evalDir, ".phase-workspaces", "producer", "input"), { recursive: true });

  await expect(orchestrateBaseline({ projectRoot: root, agent, resume: true })).rejects.toThrow(
    'Cannot judge eval "notes-001": the copy of the input files its producer received is missing'
  );
  expect(judges()).toHaveLength(judgeCalls);
});

test("calibrate's second judgement of run 1 reads run 1's copy of the input files", async () => {
  const { root } = await projectWithInputFile();
  // Edited once run 1's producer has its copy, so run 2 is produced and judged against the edited file.
  const { agent, producers, judges } = scriptedClient({
    onProducer: async (call) => {
      if (call === 1) await writeFile(inputFile(root), "EDITED_AFTER_RUN_1\n");
    }
  });

  await calibrateNoise({ projectRoot: root, agent, runs: 2 });

  const sawOriginal = (request: ModelRequest) => request.prompt.includes("ORIGINAL_INPUT");
  expect(producers().map(sawOriginal)).toEqual([true, false]);
  // Run 1's judge, run 2's judge, then the second judgement of run 1: each matches its own producer.
  expect(judges().map(sawOriginal)).toEqual([true, false, true]);
});

test.each([
  ".phase-workspaces/producer/input/notes-001/CHANGELOG.md",
  ".Phase-Workspaces/producer/input/notes-001/CHANGELOG.md",
  "./.phase-workspaces/judge/output/RESULT.md",
  "producer-transcript.json",
  "judge-transcript.json",
  "verifier-result.json"
])("a producer output file at %s is refused, because the harness keeps its own files there", async (path) => {
  const { root } = await projectWithInputFile();
  const { agent, judges } = scriptedClient({
    outputFiles: [
      { path: "RESULT.md", contents: "Summary\n" },
      { path, contents: "PRODUCER_WROTE_THIS\n" }
    ]
  });

  await expect(orchestrateBaseline({ projectRoot: root, agent })).rejects.toThrow(
    `Eval output file "${path}" uses a path the harness reserves in an eval's output directory`
  );
  expect(judges()).toHaveLength(0);
});

test("a producer may use a reserved name below the top of its output", async () => {
  const outputDir = await tempProject("judge-input-output-");

  await expect(
    applyOutputFiles(outputDir, [
      { path: "docs/verifier-result.json", contents: "{}\n" },
      { path: "notes/.phase-workspaces/README.md", contents: "Fine\n" }
    ])
  ).resolves.toBeUndefined();
});

import { readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { evalSplit } from "../packages/skills-autoresearch/src/eval-split.js";
import {
  formatQuietResult,
  parseRunnerArgs,
  runFlueCommand,
  type FlueRunnerDependencies
} from "../packages/skills-autoresearch/src/flue-runner.js";
import { loadProject } from "../packages/skills-autoresearch/src/project.js";
import { chooseTestEvals, markSplitInText, splitEvals } from "../packages/skills-autoresearch/src/split-command.js";
import { securityConfig, syntheticConfig, syntheticEvals, tempProject, writeFixture } from "./helpers.js";

/** Evals named by id, grouped by eval type. */
function evalsOf(idsByType: Record<string, string[]>) {
  return {
    evals: Object.entries(idsByType).flatMap(([eval_type, ids]) =>
      ids.map((id) => ({ ...syntheticEvals.evals[0], id, eval_type }))
    )
  };
}

const SIX = ["notes-001", "notes-002", "notes-003", "notes-004", "notes-005", "notes-006"];
const sixEvals = evalsOf({ "summarise-changelog": SIX });

async function projectWith(config: unknown, evals: unknown) {
  const root = await tempProject("split-command-");
  await writeFixture(root, config, evals);
  return { root, evalCasesPath: join(root, "evals", "eval-cases.json") };
}

test("a third of the evals become test evals, and the same seed chooses the same ones", () => {
  const first = chooseTestEvals(sixEvals, 1 / 3, 42);

  expect(first.split.test).toHaveLength(2);
  expect(first.split.train).toHaveLength(4);
  expect([...first.split.train, ...first.split.test].sort()).toEqual(SIX);
  expect(first.tracksWithoutTestEval).toEqual([]);
  expect(chooseTestEvals(sixEvals, 1 / 3, 42)).toEqual(first);
});

test("the chosen evals depend on the seed and the eval ids, not on the order of the file", () => {
  const reversed = { evals: [...sixEvals.evals].reverse() };

  expect(chooseTestEvals(reversed, 1 / 3, 42).split.test.sort()).toEqual(
    chooseTestEvals(sixEvals, 1 / 3, 42).split.test.sort()
  );
  // The ids of each set follow the file's own order.
  expect(chooseTestEvals(reversed, 1 / 3, 42).split.train).toEqual(
    [...chooseTestEvals(sixEvals, 1 / 3, 42).split.train].reverse()
  );
});

test("over many seeds every eval is held out about as often as any other", () => {
  const timesChosen = new Map(SIX.map((id) => [id, 0]));
  for (let seed = 0; seed < 600; seed += 1) {
    for (const id of chooseTestEvals(sixEvals, 1 / 3, seed).split.test) timesChosen.set(id, timesChosen.get(id)! + 1);
  }

  // Two of six evals per seed, so 200 of 600 is the fair share for each eval.
  for (const count of timesChosen.values()) {
    expect(count).toBeGreaterThan(140);
    expect(count).toBeLessThan(260);
  }
});

test("every track keeps a train eval, and a track with one eval gives up none", () => {
  const evals = evalsOf({ "detect-and-fix": ["xss-001", "xss-002", "xss-003"], "secure-author": ["author-001"] });

  for (const testFraction of [0.1, 1 / 3, 0.5, 0.9]) {
    for (let seed = 0; seed < 50; seed += 1) {
      const { split, tracksWithoutTestEval } = chooseTestEvals(evals, testFraction, seed);
      expect(split.train).toContain("author-001");
      expect(split.train.some((id) => id.startsWith("xss-"))).toBe(true);
      expect(split.test.length).toBeGreaterThan(0);
      expect(tracksWithoutTestEval).toEqual(["secure-author"]);
    }
  }
  // At 0.9 the three-eval track gives up all it can: two of three.
  expect(chooseTestEvals(evals, 0.9, 1).split.test).toHaveLength(2);
});

test("the test set reaches the fraction of all evals when no single track would round up to one", () => {
  // Five tracks of two evals. 0.3 of two rounds down to none per track, and 0.3 of ten is three.
  const evals = evalsOf(
    Object.fromEntries(["a", "b", "c", "d", "e"].map((type) => [type, [`${type}-1`, `${type}-2`]]))
  );

  for (let seed = 0; seed < 50; seed += 1) {
    const { split, tracksWithoutTestEval } = chooseTestEvals(evals, 0.3, seed);
    const testedTracks = new Set(split.test.map((id) => id[0]));
    expect(split.test).toHaveLength(3);
    expect(testedTracks.size).toBe(3);
    // The two tracks the fraction did not reach are named, though each has two evals.
    expect(tracksWithoutTestEval).toEqual(["a", "b", "c", "d", "e"].filter((track) => !testedTracks.has(track)));
  }
});

test("splitting fails when every track has a single eval", () => {
  expect(() => chooseTestEvals(evalsOf({ a: ["a-1"], b: ["b-1"] }), 1 / 3, 1)).toThrow(
    "No eval can be held out, because every track has a single eval"
  );
});

test("marking the split adds one field per test eval and keeps the rest of the file as it was written", () => {
  const text = `{
  "evals": [
    {
      "id": "notes-001",
      "eval_type": "summarise-changelog",
      "title": "A title with \\"quotes\\", a brace } and a bracket ]",
      "input": { "id": "nested-id", "split": "nested value stays" },
      "expectations": {
        "must_include": ["parser", "migration note"]
      },
      "scoring_dimensions": [{ "id": "clarity", "label": "Clear", "max_score": 1 }]
    },
    {
      "id": "notes-002",
      "split": "test",
      "eval_type": "summarise-changelog",
      "title": "Was a test eval",
      "scoring_dimensions": [{ "id": "clarity", "label": "Clear", "max_score": 1 }]
    },
    { "id": "notes-003", "eval_type": "summarise-changelog", "title": "On one line", "scoring_dimensions": [] }
  ]
}
`;

  expect(markSplitInText(text, new Set(["notes-001", "notes-003"]))).toBe(
    text
      .replace('"split": "test",\n      "eval_type"', '"split": "train",\n      "eval_type"')
      .replace('"id": "notes-001",\n', '"id": "notes-001",\n      "split": "test",\n')
      .replace('{ "id": "notes-003",', '{ "id": "notes-003", "split": "test",')
  );
  // Nothing to change leaves the text byte for byte.
  expect(markSplitInText(text, new Set(["notes-002"]))).toBe(text);
});

test("marking the split works on a file with no whitespace and on one with Windows line endings", () => {
  const compact =
    '{"evals":[{"id":"a-1","eval_type":"a","n":-1.5e3,"ok":true,"none":null},{"id":"a-2","eval_type":"a"}]}';
  expect(markSplitInText(compact, new Set(["a-2"]))).toBe(
    '{"evals":[{"id":"a-1","eval_type":"a","n":-1.5e3,"ok":true,"none":null},{"id":"a-2","split":"test","eval_type":"a"}]}'
  );

  const windows = '{\r\n  "evals": [\r\n    {\r\n      "id": "a-1",\r\n      "eval_type": "a"\r\n    }\r\n  ]\r\n}\r\n';
  expect(markSplitInText(windows, new Set(["a-1"]))).toBe(
    windows.replace('"id": "a-1",\r\n', '"id": "a-1",\r\n      "split": "test",\r\n')
  );
});

test("the split command marks the evals in the project, and the project still loads", async () => {
  const { root, evalCasesPath } = await projectWith(syntheticConfig, sixEvals);
  const before = await readFile(evalCasesPath, "utf8");

  const result = await splitEvals({ projectRoot: root, seed: 42 });

  expect(result).toMatchObject({ evalCasesPath, seed: 42, testFraction: 1 / 3, tracksWithoutTestEval: [] });
  expect(result.test).toEqual(chooseTestEvals(sixEvals, 1 / 3, 42).split.test);
  expect(evalSplit((await loadProject(root)).evals)).toEqual({ train: result.train, test: result.test });
  // Two added lines, one per test eval, and no leftover temporary file.
  const after = await readFile(evalCasesPath, "utf8");
  expect(after.split("\n").filter((line) => !before.split("\n").includes(line))).toEqual([
    '      "split": "test",',
    '      "split": "test",'
  ]);
  expect(after.split("\n")).toHaveLength(before.split("\n").length + 2);
  expect(await readdir(join(root, "evals"))).toEqual(["eval-cases.json", "rubric.md"]);
});

test("the split command picks a seed when none is given and reports it", async () => {
  const { root } = await projectWith(syntheticConfig, sixEvals);

  const result = await splitEvals({ projectRoot: root });

  expect(Number.isInteger(result.seed)).toBe(true);
  expect(result.test).toEqual(chooseTestEvals(sixEvals, 1 / 3, result.seed).split.test);
});

test("the split command leaves an existing split alone unless told to replace it", async () => {
  const { root, evalCasesPath } = await projectWith(syntheticConfig, sixEvals);
  const first = await splitEvals({ projectRoot: root, seed: 1 });
  const afterFirst = await readFile(evalCasesPath, "utf8");

  await expect(splitEvals({ projectRoot: root, seed: 2 })).rejects.toThrow(
    `This project already has test evals (${first.test.join(", ")}).`
  );
  expect(await readFile(evalCasesPath, "utf8")).toBe(afterFirst);

  // Seed 5 chooses differently from seed 1, so evals move in both directions.
  const second = await splitEvals({ projectRoot: root, seed: 5, replace: true });
  expect(second.test).not.toEqual(first.test);
  expect(evalSplit((await loadProject(root)).evals)).toEqual({ train: second.train, test: second.test });
});

test("the split command rejects a fraction or a seed outside its range, and writes nothing", async () => {
  const { root, evalCasesPath } = await projectWith(syntheticConfig, sixEvals);
  const before = await readFile(evalCasesPath, "utf8");

  for (const testFraction of [0, 1, 1.5, Number.NaN]) {
    await expect(splitEvals({ projectRoot: root, testFraction })).rejects.toThrow("--test-fraction must be above 0");
  }
  for (const seed of [-1, 1.5, 2 ** 32]) {
    await expect(splitEvals({ projectRoot: root, seed })).rejects.toThrow("--seed must be a whole number from 0 to");
  }
  expect(await readFile(evalCasesPath, "utf8")).toBe(before);
});

test("the split command reports a track it could not give a test eval", async () => {
  const { root } = await projectWith(
    securityConfig,
    evalsOf({ "detect-and-fix": ["xss-001", "xss-002", "xss-003"], "secure-author": ["author-001"] })
  );

  const result = await splitEvals({ projectRoot: root, seed: 3 });

  expect(result.tracksWithoutTestEval).toEqual(["secure-author"]);
  expect(result.train).toContain("author-001");
});

test("the runner builds a split payload and keeps split options to the split command", () => {
  expect(parseRunnerArgs(["split", "--project", "/tmp/project"])).toEqual({
    verbose: false,
    writeRunLog: true,
    workflow: "split",
    payload: { projectRoot: "/tmp/project", sessionId: "project-split" }
  });
  expect(
    parseRunnerArgs(["split", "--project", "/tmp/project", "--test-fraction", "0.25", "--seed", "7", "--replace"])
      .payload
  ).toEqual({ projectRoot: "/tmp/project", sessionId: "project-split", testFraction: 0.25, seed: 7, replace: true });
  expect(parseRunnerArgs(["split", "--test-fraction", ".5"]).payload).toMatchObject({ testFraction: 0.5 });

  expect(() => parseRunnerArgs(["split", "--test-fraction", "half"])).toThrow(/--test-fraction must be a number/u);
  expect(() => parseRunnerArgs(["split", "--seed", "1.5"])).toThrow(/--seed must be a whole number/u);
  expect(() => parseRunnerArgs(["baseline", "--seed", "1"])).toThrow(/apply only to split/u);
  expect(() => parseRunnerArgs(["research", "--replace"])).toThrow(/apply only to split/u);
  expect(() => parseRunnerArgs(["split", "--budget-usd", "1"])).toThrow(/Split accepts only/u);
  expect(() => parseRunnerArgs(["split", "--resume"])).toThrow(/Split accepts only/u);
  expect(() => parseRunnerArgs(["split", "--runs", "3"])).toThrow(/--runs applies only to calibrate/u);
  expect(() => parseRunnerArgs(["--payload", "{}", "--seed", "3"])).toThrow(/either/u);
});

test("the split command runs without a model runtime and prints what it chose", async () => {
  const { root, evalCasesPath } = await projectWith(syntheticConfig, sixEvals);
  await writeFile(join(root, "evals", "notes.md"), "kept\n");
  const runtime = vi.fn() as unknown as NonNullable<FlueRunnerDependencies["withRuntime"]>;
  const stdout = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
  const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);

  try {
    await expect(
      runFlueCommand(["split", "--project", root, "--seed", "42", "--no-run-log"], { withRuntime: runtime })
    ).resolves.toBe(0);
    const chosen = chooseTestEvals(sixEvals, 1 / 3, 42).split.test;
    expect(runtime).not.toHaveBeenCalled();
    expect(stdout.mock.calls.flat().join("")).toBe(
      `Split complete: 4 train evals, 2 test evals (${chosen.join(", ")}); seed 42; wrote ${evalCasesPath}\n`
    );
    expect(evalSplit((await loadProject(root)).evals)?.test).toEqual(chosen);
  } finally {
    stdout.mockRestore();
    stderr.mockRestore();
  }
});

test("the run log records the seed, the fraction and the chosen evals", async () => {
  const { root, evalCasesPath } = await projectWith(syntheticConfig, sixEvals);
  const stdout = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
  const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);

  try {
    await runFlueCommand(["split", "--project", root, "--seed", "42", "--test-fraction", "0.5"]);
  } finally {
    stdout.mockRestore();
    stderr.mockRestore();
  }

  const logDir = join(root, "workspace", "run-logs");
  const [logFile] = await readdir(logDir);
  const records = (await readFile(join(logDir, logFile), "utf8"))
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as { type: string; data: unknown });
  const chosen = chooseTestEvals(sixEvals, 0.5, 42).split;
  expect(records.find((record) => record.type === "run-result")?.data).toEqual({
    evalCasesPath,
    seed: 42,
    testFraction: 0.5,
    train: chosen.train,
    test: chosen.test,
    tracksWithoutTestEval: []
  });
});

test("the split result line names a track that has no test eval", () => {
  expect(
    formatQuietResult(
      JSON.stringify({
        evalCasesPath: "/tmp/project/evals/eval-cases.json",
        seed: 9,
        train: ["xss-001", "author-001"],
        test: ["xss-002"],
        tracksWithoutTestEval: ["secure-author"]
      })
    )
  ).toBe(
    "Split complete: 2 train evals, 1 test eval (xss-002); seed 9; " +
      "no test eval for eval type secure-author; wrote /tmp/project/evals/eval-cases.json"
  );
});

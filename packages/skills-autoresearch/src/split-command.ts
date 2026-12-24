import { randomInt, randomUUID } from "node:crypto";
import { readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { assertUsableSplit, evalSplit, type EvalSplit } from "./eval-split.js";
import { loadProject } from "./project.js";
import { EvalCasesFileSchema, parseWithSchema, type EvalCasesFile } from "./schemas.js";

/** The share of the evals the `split` command holds out when `--test-fraction` is not given. */
export const DEFAULT_TEST_FRACTION = 1 / 3;

/** Seeds are unsigned 32-bit integers, the state size of the random generator below. */
const MAX_SEED = 0xffff_ffff;

export interface SplitEvalsRequest {
  projectRoot: string;
  /** The share of the evals to hold out, above 0 and below 1. Defaults to `DEFAULT_TEST_FRACTION`. */
  testFraction?: number;
  /** A whole number from 0 to 4294967295. The same seed and the same evals give the same split. Random when absent. */
  seed?: number;
  /** Choose again when the project already has test evals. */
  replace?: boolean;
}

export interface SplitEvalsResult {
  evalCasesPath: string;
  /** The seed used, so the split can be chosen again. */
  seed: number;
  testFraction: number;
  /** The eval ids of each set, in the order of `eval-cases.json`. */
  train: string[];
  test: string[];
  /**
   * Eval types that got no test eval, so the test score says nothing about
   * that track: a track with a single eval, which stays a train eval, or a
   * small track the fraction did not reach.
   */
  tracksWithoutTestEval: string[];
}

/**
 * The `split` command: chooses the test evals at random and marks them in
 * `evals/eval-cases.json`. A hand-picked test set tends to be the easy evals
 * or the hard ones, and then the test score no longer says how the skill does
 * on an unseen input in general.
 *
 * The file's layout is kept: only `split` fields are added or changed.
 */
export async function splitEvals(request: SplitEvalsRequest): Promise<SplitEvalsResult> {
  const testFraction = request.testFraction ?? DEFAULT_TEST_FRACTION;
  if (!Number.isFinite(testFraction) || testFraction <= 0 || testFraction >= 1) {
    throw new Error(`--test-fraction must be above 0 and below 1, got ${testFraction}.`);
  }
  const seed = request.seed ?? randomInt(MAX_SEED + 1);
  if (!Number.isInteger(seed) || seed < 0 || seed > MAX_SEED) {
    throw new Error(`--seed must be a whole number from 0 to ${MAX_SEED}, got ${seed}.`);
  }

  const project = await loadProject(request.projectRoot);
  const existing = evalSplit(project.evals);
  if (existing && !request.replace) {
    throw new Error(
      `This project already has test evals (${existing.test.join(", ")}). A new split can move an eval the ` +
        "researcher has already read into the test set, where it no longer measures an unseen input. " +
        "Pass --replace to choose again anyway."
    );
  }

  const { split, tracksWithoutTestEval } = chooseTestEvals(project.evals, testFraction, seed);
  const evalCasesPath = join(project.root, "evals", "eval-cases.json");
  const text = await readFile(evalCasesPath, "utf8");
  const updated = markSplitInText(text, new Set(split.test));
  assertUsableSplit(project.config, parseWithSchema(EvalCasesFileSchema, JSON.parse(updated), "eval-cases.json"));

  // Written beside the file and moved into place, so an interrupted write cannot leave half an eval file.
  const temporaryPath = `${evalCasesPath}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporaryPath, updated, { flag: "wx" });
    await rename(temporaryPath, evalCasesPath);
  } catch (error) {
    await rm(temporaryPath, { force: true });
    throw error;
  }

  return { evalCasesPath, seed, testFraction, train: split.train, test: split.test, tracksWithoutTestEval };
}

/**
 * Chooses the test evals: about `testFraction` of all the evals, spread over
 * the tracks by their size. Every track keeps one train eval, because the
 * researcher must see every task it is asked to improve, so a track with one
 * eval gives up none.
 *
 * The fraction holds for the whole eval set, not for each track. Evals are
 * whole, so with small tracks some give up a larger share than the fraction
 * and others give up none. `tracksWithoutTestEval` names the latter.
 *
 * The result depends on the seed and on the eval ids of each track, not on the
 * order of the evals in the file.
 */
export function chooseTestEvals(
  evals: EvalCasesFile,
  testFraction: number,
  seed: number
): { split: EvalSplit; tracksWithoutTestEval: string[] } {
  const random = seededRandom(seed);
  const idsByTrack = new Map<string, string[]>();
  for (const evalCase of evals.evals) {
    idsByTrack.set(evalCase.eval_type, [...(idsByTrack.get(evalCase.eval_type) ?? []), evalCase.id]);
  }
  const tracks = [...idsByTrack.entries()]
    .sort(([left], [right]) => compareText(left, right))
    .map(([evalType, ids]) => ({
      evalType,
      ids: [...ids].sort(compareText),
      // One eval of each track stays a train eval.
      room: ids.length - 1,
      share: ids.length * testFraction,
      count: Math.min(Math.floor(ids.length * testFraction), ids.length - 1)
    }));

  const room = tracks.reduce((total, track) => total + track.room, 0);
  if (room === 0) {
    throw new Error(
      "No eval can be held out, because every track has a single eval and each track must keep one train eval. " +
        "Add a second eval to at least one track, then split again."
    );
  }

  // Whole evals rarely add up to the fraction, so the evals still owed go to the tracks furthest below their share.
  const wanted = Math.min(Math.max(1, Math.round(evals.evals.length * testFraction)), room);
  let owed = wanted - tracks.reduce((total, track) => total + track.count, 0);
  while (owed > 0) {
    const next = shuffle(
      tracks.filter((track) => track.count < track.room),
      random
    ).sort((left, right) => right.share - right.count - (left.share - left.count))[0];
    next.count += 1;
    owed -= 1;
  }

  const test = new Set(tracks.flatMap((track) => shuffle(track.ids, random).slice(0, track.count)));
  const allIds = evals.evals.map((evalCase) => evalCase.id);
  return {
    split: { train: allIds.filter((id) => !test.has(id)), test: allIds.filter((id) => test.has(id)) },
    tracksWithoutTestEval: tracks.filter((track) => track.count === 0).map((track) => track.evalType)
  };
}

/** Orders by code unit, so the order does not depend on the machine's locale. */
function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

/**
 * Mulberry32, a small seeded random number generator. `Math.random` cannot be
 * seeded, and a split has to be reproducible from the seed the command prints.
 */
function seededRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let mixed = state;
    mixed = Math.imul(mixed ^ (mixed >>> 15), mixed | 1);
    mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61);
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296;
  };
}

/** A shuffled copy (Fisher-Yates). */
function shuffle<T>(items: readonly T[], random: () => number): T[] {
  const shuffled = [...items];
  for (let index = shuffled.length - 1; index > 0; index -= 1) {
    const other = Math.floor(random() * (index + 1));
    [shuffled[index], shuffled[other]] = [shuffled[other], shuffled[index]];
  }
  return shuffled;
}

type Span = { start: number; end: number };
type Property = { key: string; keySpan: Span; value: Span };

/**
 * Marks the test evals in the text of an `eval-cases.json` file and leaves
 * every other character as it is, so the author's layout survives and the
 * change reads as a few added lines.
 *
 * A test eval gets `"split": "test"` after its `id`. An eval that already has
 * a `split` field has its value set. A train eval without the field is left
 * without it, because an eval without the field is a train eval.
 *
 * Throws, and so writes nothing, when the edited text does not parse to the
 * original evals with only their `split` fields changed.
 */
export function markSplitInText(text: string, testIds: ReadonlySet<string>): string {
  const original = JSON.parse(text) as { evals: Array<Record<string, unknown>> };
  const evalsProperty = findLast(objectProperties(text, skipWhitespace(text, 0)), "evals");
  if (!evalsProperty) throw new Error('eval-cases.json has no "evals" array.');

  const edits: Array<Span & { replacement: string }> = [];
  for (const element of arrayElements(text, evalsProperty.value.start)) {
    const properties = objectProperties(text, element.start);
    const id = findLast(properties, "id");
    if (!id) throw new Error('An eval in eval-cases.json has no "id".');
    const wanted = testIds.has(JSON.parse(text.slice(id.value.start, id.value.end)) as string) ? "test" : "train";
    const current = findLast(properties, "split");
    if (current) {
      edits.push({ ...current.value, replacement: JSON.stringify(wanted) });
    } else if (wanted === "test") {
      // Mirror how this eval already separates its properties and writes its colon.
      const gap = text.slice(element.start + 1, properties[0].keySpan.start);
      const colon = text.slice(id.keySpan.end, id.value.start);
      edits.push({ start: id.value.end, end: id.value.end, replacement: `,${gap}"split"${colon}"test"` });
    }
  }

  // Applied from the end of the text backward, so an edit does not move the spans of the edits before it.
  let updated = text;
  for (const edit of edits.sort((left, right) => right.start - left.start)) {
    updated = updated.slice(0, edit.start) + edit.replacement + updated.slice(edit.end);
  }

  const expected = {
    ...original,
    evals: original.evals.map((evalCase) => {
      const { split, ...rest } = evalCase;
      if (testIds.has(evalCase.id as string)) return { ...rest, split: "test" };
      return split === undefined ? rest : { ...rest, split: "train" };
    })
  };
  if (!isDeepStrictEqual(JSON.parse(updated), expected)) {
    throw new Error("Could not mark the split in eval-cases.json without changing other content. Nothing was written.");
  }
  return updated;
}

function findLast(properties: Property[], key: string): Property | undefined {
  return properties.findLast((property) => property.key === key);
}

/*
 * A scanner for the positions of values in JSON text. `JSON.parse` gives the
 * values and not where they sit. The callers have already parsed the text, so
 * the scanner only reads valid JSON, and `markSplitInText` checks its result.
 */

function skipWhitespace(text: string, position: number): number {
  let index = position;
  while (index < text.length && " \t\n\r".includes(text[index])) index += 1;
  return index;
}

/** The position after the string that starts at `position`. */
function endOfString(text: string, position: number): number {
  let index = position + 1;
  while (index < text.length && text[index] !== '"') index += text[index] === "\\" ? 2 : 1;
  if (index >= text.length) throw new Error("eval-cases.json ends inside a string.");
  return index + 1;
}

/** The position after the value that starts at `position`. */
function endOfValue(text: string, position: number): number {
  const first = text[position];
  if (first === '"') return endOfString(text, position);
  if (first === "{" || first === "[") {
    const close = first === "{" ? "}" : "]";
    let index = skipWhitespace(text, position + 1);
    while (text[index] !== close) {
      if (index >= text.length) throw new Error("eval-cases.json ends inside an object or an array.");
      if (first === "{") index = skipWhitespace(text, endOfString(text, index)) + 1; // the key and its colon
      index = skipWhitespace(text, endOfValue(text, skipWhitespace(text, index)));
      if (text[index] === ",") index = skipWhitespace(text, index + 1);
    }
    return index + 1;
  }
  // A number, true, false or null.
  let index = position;
  while (index < text.length && !",]} \t\n\r".includes(text[index])) index += 1;
  return index;
}

/** The properties of the object that starts at `position`, in order. */
function objectProperties(text: string, position: number): Property[] {
  if (text[position] !== "{") throw new Error("Expected an object in eval-cases.json.");
  const properties: Property[] = [];
  let index = skipWhitespace(text, position + 1);
  while (text[index] !== "}") {
    if (index >= text.length) throw new Error("eval-cases.json ends inside an object.");
    const keySpan = { start: index, end: endOfString(text, index) };
    const valueStart = skipWhitespace(text, skipWhitespace(text, keySpan.end) + 1);
    const value = { start: valueStart, end: endOfValue(text, valueStart) };
    properties.push({ key: JSON.parse(text.slice(keySpan.start, keySpan.end)) as string, keySpan, value });
    index = skipWhitespace(text, value.end);
    if (text[index] === ",") index = skipWhitespace(text, index + 1);
  }
  return properties;
}

/** The spans of the elements of the array that starts at `position`, in order. */
function arrayElements(text: string, position: number): Span[] {
  if (text[position] !== "[") throw new Error('Expected "evals" to be an array in eval-cases.json.');
  const elements: Span[] = [];
  let index = skipWhitespace(text, position + 1);
  while (text[index] !== "]") {
    if (index >= text.length) throw new Error("eval-cases.json ends inside an array.");
    const element = { start: index, end: endOfValue(text, index) };
    elements.push(element);
    index = skipWhitespace(text, element.end);
    if (text[index] === ",") index = skipWhitespace(text, index + 1);
  }
  return elements;
}

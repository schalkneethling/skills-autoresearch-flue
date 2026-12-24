import { EvalCasesFile, ProjectConfig } from "./schemas.js";

/**
 * The researcher reads the train evals and their scores. It never sees a test
 * eval, so the test score shows whether a skill change carries over to inputs
 * the change was not written against.
 */
export type SplitName = "train" | "test";

export const SPLIT_NAMES = ["train", "test"] as const satisfies readonly SplitName[];

/** The eval ids of each set, in the order of `eval-cases.json`. */
export type EvalSplit = Record<SplitName, string[]>;

/**
 * The project's split, or undefined when no eval is marked `"split": "test"`.
 * An eval without a `split` field is a train eval, so a project opts in by
 * marking only its test evals.
 */
export function evalSplit(evals: EvalCasesFile): EvalSplit | undefined {
  const test = evals.evals.filter((evalCase) => evalCase.split === "test").map((evalCase) => evalCase.id);
  if (test.length === 0) return undefined;
  const train = evals.evals.filter((evalCase) => evalCase.split !== "test").map((evalCase) => evalCase.id);
  return { train, test };
}

/**
 * Fails at project load when the split leaves the researcher nothing to work
 * from: no train eval at all, or a track whose evals are all test evals, which
 * would ask the researcher to improve a task it is never shown.
 */
export function assertUsableSplit(config: ProjectConfig, evals: EvalCasesFile): void {
  const split = evalSplit(evals);
  if (!split) return;
  if (split.train.length === 0) {
    throw new Error(
      'Every eval is marked "split": "test", so the researcher has no eval to learn from. ' +
        'Leave at least one eval per track as a train eval by removing its "split" field or setting it to "train".'
    );
  }
  for (const track of config.tracks) {
    const trackEvals = evals.evals.filter((evalCase) => evalCase.eval_type === track.eval_type);
    if (trackEvals.length > 0 && trackEvals.every((evalCase) => evalCase.split === "test")) {
      throw new Error(
        `Every eval of track "${track.id}" (eval_type "${track.eval_type}") is marked "split": "test", ` +
          "so the researcher would never see that task. Leave at least one of them as a train eval."
      );
    }
  }
}

/** Keeps the items of one set. `evalIdOf` reads the eval id of an item, for example a score's `eval_id`. */
export function onlySet<T>(items: T[], split: EvalSplit, set: SplitName, evalIdOf: (item: T) => string): T[] {
  const ids = new Set(split[set]);
  return items.filter((item) => ids.has(evalIdOf(item)));
}

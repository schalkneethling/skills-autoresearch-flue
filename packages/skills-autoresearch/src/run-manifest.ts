import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdir, readdir, readFile, readlink, stat, writeFile } from "node:fs/promises";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import * as v from "valibot";
import { readPackageVersion } from "./package-resources.js";
import { ProjectInputs } from "./project.js";
import { projectLayout, REPEAT_RUNS_DIRECTORY } from "./project-layout.js";
import { repeatRunScoreDir, runsPerEval } from "./repeat-runs.js";
import { parseWithSchema } from "./schemas.js";

/**
 * The record of what a run was started with. `fingerprints` maps a readable
 * name, such as `config.json` or `seed-skill/SKILL.md`, to the SHA-256 hash of
 * that input. Resume recomputes the map and refuses to continue when it
 * differs, because artifacts made from different inputs cannot be combined
 * into one result.
 */
const RunManifestSchema = v.object({
  schema_version: v.literal(1),
  kind: v.picklist(["baseline", "research"]),
  fingerprints: v.record(v.string(), v.string())
});

export type RunManifest = v.InferOutput<typeof RunManifestSchema>;
export type RunManifestKind = RunManifest["kind"];

export interface RunManifestSources {
  kind: RunManifestKind;
  project: ProjectInputs;
  /** Research only: the skill the first candidate is built from or guided by. */
  seedSkillDir?: string;
  /** Research only: a separate guidance skill, when one is configured. */
  guidanceSkillDir?: string;
}

export type RunManifestStatus = "written" | "verified" | "recorded-without-verification";

const SOURCE_DIRECTORY = dirname(fileURLToPath(import.meta.url));
/** Project directories whose every file is an input to a run. */
const PROJECT_INPUT_DIRECTORIES = ["evals", "input", "reference", "roles", join(".flue", "roles")];

export async function createRunManifest(sources: RunManifestSources): Promise<RunManifest> {
  const { project } = sources;
  const fingerprints: Record<string, string> = {
    "harness/version": await readPackageVersion(),
    "harness/prompts": await hashPromptSources(),
    "config.json": await hashFile(join(project.root, "config.json"))
  };
  for (const directory of PROJECT_INPUT_DIRECTORIES) {
    await addTree(fingerprints, join(project.root, directory), directory);
  }
  if (sources.kind === "research") {
    if (sources.seedSkillDir) {
      await addTree(fingerprints, sources.seedSkillDir, "seed-skill");
    }
    if (sources.guidanceSkillDir && sources.guidanceSkillDir !== sources.seedSkillDir) {
      await addTree(fingerprints, sources.guidanceSkillDir, "guidance-skill");
    }
    // Research compares every candidate with the baseline scores, so they are an input too.
    const baselineDir = projectLayout(project.root).baselineDir;
    for (let run = 1; run <= runsPerEval(project.config); run++) {
      const runDir = repeatRunScoreDir(baselineDir, run);
      const label = run === 1 ? "workspace/baseline" : `workspace/baseline/${REPEAT_RUNS_DIRECTORY}/${run}`;
      for (const name of await listDirectory(runDir)) {
        if (/^scores-\d+\.json$/u.test(name)) {
          fingerprints[`${label}/${name}`] = await hashFile(join(runDir, name));
        }
      }
    }
  }
  return { schema_version: 1, kind: sources.kind, fingerprints: sortKeys(fingerprints) };
}

/**
 * Called once at the start of a baseline or research phase, before any model
 * call. A fresh run records its inputs. A resumed run compares them with the
 * record and throws when any changed. A resumed run that has no record, which
 * means it was started by a harness version without manifests, records the
 * current inputs and reports that the earlier ones could not be checked.
 * A fresh run that finds the record of an earlier run with different inputs
 * also throws: its artifacts are still there and must not be mixed with new ones.
 */
export async function ensureRunManifest(
  path: string,
  sources: RunManifestSources,
  options: { resume: boolean; replaceExisting?: boolean }
): Promise<RunManifestStatus> {
  const current = await createRunManifest(sources);
  // `replaceExisting` is for a fresh run whose caller already proved that no artifacts of an earlier run remain.
  const recorded = options.replaceExisting ? undefined : await readRunManifest(path);
  if (!recorded) {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, `${JSON.stringify(current, null, 2)}\n`, { flag: options.replaceExisting ? "w" : "wx" });
    return options.resume ? "recorded-without-verification" : "written";
  }

  const differences = describeDifferences(recorded, current);
  if (differences.length === 0) {
    return options.resume ? "verified" : "written";
  }
  const relativePath = relative(sources.project.root, path);
  const remedy =
    sources.kind === "research"
      ? "Restore them, or discard the existing iterations and start again with --with-cleanup."
      : "Restore them, or move workspace/baseline aside and generate a new baseline.";
  throw new Error(
    [
      options.resume
        ? `Cannot resume: the inputs of this ${sources.kind} run changed since it started (${relativePath}).`
        : `Cannot start a fresh ${sources.kind} run: ${relativePath} records an earlier run with different inputs.`,
      ...differences,
      options.resume ? remedy : `Pass --resume to continue that run with its original inputs. ${remedy}`
    ].join("\n")
  );
}

async function readRunManifest(path: string): Promise<RunManifest | undefined> {
  let contents: string;
  try {
    contents = await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  try {
    return parseWithSchema(RunManifestSchema, JSON.parse(contents), path);
  } catch (error) {
    throw new Error(`Invalid run manifest ${path}: ${(error as Error).message}`, { cause: error });
  }
}

function describeDifferences(recorded: RunManifest, current: RunManifest): string[] {
  const before = recorded.fingerprints;
  const after = current.fingerprints;
  const changed = Object.keys(after).filter((key) => key in before && before[key] !== after[key]);
  const added = Object.keys(after).filter((key) => !(key in before));
  const removed = Object.keys(before).filter((key) => !(key in after));
  return [
    ...(recorded.kind === current.kind ? [] : [`Run kind: recorded ${recorded.kind}, now ${current.kind}`]),
    ...(changed.length > 0 ? [`Changed: ${changed.join(", ")}`] : []),
    ...(added.length > 0 ? [`Added: ${added.join(", ")}`] : []),
    ...(removed.length > 0 ? [`Removed: ${removed.join(", ")}`] : [])
  ];
}

/**
 * Prompt wording lives in code, so a changed prompt is a changed input even
 * when the project files are identical. This hashes the prompt builders and
 * the agent base instructions as they are installed: `.ts` sources under
 * test, compiled `.js` files in a build.
 */
async function hashPromptSources(): Promise<string> {
  const isSource = (name: string) => (name.endsWith(".ts") && !name.endsWith(".d.ts")) || name.endsWith(".js");
  const promptsDir = join(SOURCE_DIRECTORY, "prompts");
  const files = [
    ...(await listDirectory(promptsDir)).filter(isSource).map((name) => join(promptsDir, name)),
    ...(await listDirectory(SOURCE_DIRECTORY))
      .filter((name) => isSource(name) && name.startsWith("flue-agents."))
      .map((name) => join(SOURCE_DIRECTORY, name))
  ].sort();
  const hash = createHash("sha256");
  for (const file of files) {
    hash.update(`${relative(SOURCE_DIRECTORY, file)}\0${await hashFile(file)}\n`);
  }
  return hash.digest("hex");
}

async function addTree(fingerprints: Record<string, string>, directory: string, label: string): Promise<void> {
  let entries;
  try {
    entries = await readdir(directory, { withFileTypes: true });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return;
    throw error;
  }
  for (const entry of entries) {
    const path = join(directory, entry.name);
    const entryLabel = `${label}/${entry.name}`;
    if (entry.isDirectory()) {
      await addTree(fingerprints, path, entryLabel);
    } else if (entry.isSymbolicLink()) {
      fingerprints[entryLabel] = await hashLink(path);
    } else if (entry.isFile()) {
      fingerprints[entryLabel] = await hashFile(path);
    }
  }
}

/**
 * A link is fingerprinted by where it points and, when it points at a regular
 * file, by that file's contents. The harness reads some inputs through links
 * (for example a linked `evals/eval-cases.json`), so the link text alone would
 * miss an edit to the target. A linked directory is not walked: the harness
 * refuses links in every directory it reads into a prompt.
 */
async function hashLink(path: string): Promise<string> {
  const hash = createHash("sha256").update(`link:${await readlink(path)}`);
  let isFile = false;
  try {
    isFile = (await stat(path)).isFile();
  } catch (error) {
    // A dangling link has no contents to add.
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  if (isFile) hash.update(`\0${await hashFile(path)}`);
  return hash.digest("hex");
}

async function listDirectory(directory: string): Promise<string[]> {
  try {
    return (await readdir(directory)).sort();
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return [];
    throw error;
  }
}

/** Hashes a file as a stream, so a large input file is never held in memory. */
function hashFile(path: string): Promise<string> {
  return new Promise((resolveHash, reject) => {
    const hash = createHash("sha256");
    createReadStream(path)
      .on("data", (chunk) => hash.update(chunk))
      .on("error", reject)
      .on("end", () => resolveHash(hash.digest("hex")));
  });
}

function sortKeys(record: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.entries(record).sort(([left], [right]) => left.localeCompare(right)));
}

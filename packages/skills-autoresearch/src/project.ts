import { lstat, mkdir, readFile, stat } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import { resolveContainedPath } from "./contained-path.js";
import { assertUsableSplit } from "./eval-split.js";
import { EvalCasesFile, EvalCasesFileSchema, ProjectConfig, ProjectConfigSchema, parseWithSchema } from "./schemas.js";
import { loadRoleInstructions, RoleInstructions } from "./flue-roles.js";
import { projectLayout, REPEAT_RUNS_DIRECTORY } from "./project-layout.js";

export interface ProjectInputs {
  root: string;
  config: ProjectConfig;
  evals: EvalCasesFile;
  rubric: string;
  /** Instruction text of each configured role's Markdown file, keyed by role label. */
  roleInstructions: RoleInstructions;
  referenceDir: string;
  baselineDir?: string;
}

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

/** Reads and validates config.json alone: no eval files are required and nothing is created. */
export async function loadProjectConfig(rootPath: string): Promise<ProjectConfig> {
  const configJson = JSON.parse(await readFile(join(resolve(rootPath), "config.json"), "utf8")) as unknown;
  return parseWithSchema(ProjectConfigSchema, configJson, "config.json");
}

export async function loadProject(rootPath: string): Promise<ProjectInputs> {
  const root = resolve(rootPath);
  const config = await loadProjectConfig(root);
  const evalCasesJson = JSON.parse(await readFile(join(root, "evals", "eval-cases.json"), "utf8")) as unknown;
  const rubric = await readFile(join(root, "evals", "rubric.md"), "utf8");
  const referenceDir = join(root, "reference");
  const baselineDir = projectLayout(root).baselineDir;

  if (!(await exists(referenceDir))) {
    await mkdir(referenceDir, { recursive: true });
  }

  const evals = parseWithSchema(EvalCasesFileSchema, evalCasesJson, "eval-cases.json");
  assertNoReservedEvalIds(evals);
  assertUniqueEvalIds(evals);
  assertEvalIdsStayInOutputDirectory(evals);
  assertUsableSplit(config, evals);
  await assertDeclaredInputFilesExist(join(root, "input"), evals);

  return {
    root,
    config,
    evals,
    rubric,
    roleInstructions: await loadRoleInstructions(root, config),
    referenceDir,
    baselineDir: (await exists(baselineDir)) ? baselineDir : undefined
  };
}

/**
 * Resolves one `input_files` entry of an eval case to a path inside the
 * project's `input/` directory. Rejects absolute paths, paths that leave
 * `input/`, and paths that pass through a symbolic link.
 */
export function resolveEvalInputFile(inputDir: string, evalId: string, path: string): string {
  return resolveContainedPath(inputDir, path, {
    absolute: (value) => `Eval "${evalId}" input_files entry must be relative to input/: ${value}`,
    outside: (value) => `Eval "${evalId}" input_files entry escapes input/: ${value}`
  });
}

/**
 * A baseline keeps each eval's output in `workspace/baseline/<eval id>/` and
 * its repeat runs in `workspace/baseline/repeat-runs/`, so an eval may not
 * take that name.
 */
function assertNoReservedEvalIds(evals: EvalCasesFile): void {
  if (evals.evals.some((evalCase) => evalCase.id === REPEAT_RUNS_DIRECTORY)) {
    throw new Error(
      `Eval id "${REPEAT_RUNS_DIRECTORY}" is reserved: the harness keeps repeat runs in a directory of that name. Rename the eval.`
    );
  }
}

/**
 * An eval id names the eval's output directory and matches its scores across
 * runs, and it decides which evals the researcher may see. Two evals with one
 * id would share all three, so a test eval could reach the researcher under a
 * train eval's id.
 */
function assertUniqueEvalIds(evals: EvalCasesFile): void {
  const seen = new Set<string>();
  for (const { id } of evals.evals) {
    if (seen.has(id)) {
      throw new Error(`Eval id "${id}" is used by more than one eval. Give every eval its own id.`);
    }
    seen.add(id);
  }
}

/**
 * Every command writes an eval's output to `<output root>/<eval id>/`. An id
 * that is absolute or holds a `.` or `..` segment would resolve somewhere
 * else, for example `../baseline/notes-001` into another run's results.
 */
function assertEvalIdsStayInOutputDirectory(evals: EvalCasesFile): void {
  for (const { id } of evals.evals) {
    if (isAbsolute(id) || id.split(/[\\/]/u).some((segment) => segment === "." || segment === "..")) {
      throw new Error(
        `Eval id "${id}" cannot be used as a directory name inside the output directory: ` +
          'it is absolute or contains a "." or ".." path segment. Rename the eval.'
      );
    }
  }
}

/** Fails at project load, before any model call, when a declared input file is missing or unusable. */
async function assertDeclaredInputFilesExist(inputDir: string, evals: EvalCasesFile): Promise<void> {
  for (const evalCase of evals.evals) {
    const seen = new Set<string>();
    for (const path of evalCase.input_files ?? []) {
      const resolved = resolveEvalInputFile(inputDir, evalCase.id, path);
      if (seen.has(resolved)) {
        throw new Error(`Eval "${evalCase.id}" lists the input file more than once: ${path}`);
      }
      seen.add(resolved);
      let isFile: boolean;
      try {
        isFile = (await lstat(resolved)).isFile();
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        throw new Error(`Eval "${evalCase.id}" declares an input file that does not exist: input/${path}`, {
          cause: error
        });
      }
      if (!isFile) {
        throw new Error(`Eval "${evalCase.id}" input_files entry is not a regular file: input/${path}`);
      }
    }
  }
}

export function trackForEval(config: ProjectConfig, evalType: string) {
  const track = config.tracks.find((candidate) => candidate.eval_type === evalType);
  if (!track) {
    throw new Error(`No track configured for eval type "${evalType}"`);
  }
  return track;
}

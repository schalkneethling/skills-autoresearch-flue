import { lstat, readdir, readFile } from "node:fs/promises";
import { dirname, join, relative, resolve, sep } from "node:path";
import { estimateUsageCostUsd, type ModelUsage } from "../cost.js";
import { resolveBundledCatalogRoot } from "../package-resources.js";
import { GENERATED_SKILL_FILES, projectLayout, VERIFIER_RESULT_FILE } from "../project-layout.js";
import { evalSplit, type EvalSplit } from "../eval-split.js";
import {
  EvalCasesFileSchema,
  ProjectConfigSchema,
  parseWithSchema,
  type EvalScore,
  type ModelConfig,
  type ProjectConfig
} from "../schemas.js";
import {
  decideIteration,
  noiseMargin,
  replacesBest,
  repeatRunScoreDir,
  runsPerEval,
  summarizeRuns,
  type RunSummary
} from "../repeat-runs.js";
import { parseScoreFile } from "../baseline.js";
import { detailCarriesVerifierOutput, isInVerifierWorkspace } from "../verifier.js";
import { readBoundedRegularFile } from "../bounded-file.js";
import { buildDeterminizationAnalysisPrompt } from "./analysis-prompt.js";
import { compareCodePoints } from "./canonical.js";
import {
  assertAnalysisArtifactBoundary,
  resumeAnalysisArtifacts,
  writeAnalysisArtifacts,
  type AnalysisArtifactResult
} from "./artifacts.js";
import { loadDeterministicAssetCatalog } from "./catalog.js";
import { createSourceManifest, readBoundedDeterminizationFile, type SourceSelection } from "./source.js";
import type { DeterminizationTransport } from "./transport.js";

const MAX_TOTAL_BYTES = 2 * 1024 * 1024;
const DETERMINIZER_SYSTEM_PROMPT = "You are the read-only determinizer for an agent-skill evaluation harness.";

export interface RunDeterminizationReportOptions {
  projectRoot: string;
  transport: DeterminizationTransport;
  skillDir?: string;
  contextRoot?: string;
  catalogRoot?: string;
  outputRoot?: string;
  modelOverride?: ModelConfig;
}

export type ResumeDeterminizationReportOptions = Omit<RunDeterminizationReportOptions, "transport" | "modelOverride">;

export interface DeterminizationRunCost {
  plannedCalls: number;
  actualCalls: number;
  model: ModelConfig;
  usage?: ModelUsage;
  costUsd?: number;
}

export interface DeterminizationReportResult extends AnalysisArtifactResult {
  selectedSkillDir: string;
  selectedSkillSource: "explicit" | "best_iteration" | "origin_skill";
  cost: DeterminizationRunCost;
}

interface SelectedSkill {
  dir: string;
  source: DeterminizationReportResult["selectedSkillSource"];
}

interface PreparedInputs {
  selections: SourceSelection[];
  files: Array<{ path: string; contents: string }>;
}

function buildAnalysisRequest(
  prepared: PreparedInputs,
  catalog: Awaited<ReturnType<typeof loadDeterministicAssetCatalog>>,
  model: ModelConfig
) {
  return {
    system: DETERMINIZER_SYSTEM_PROMPT,
    prompt: buildDeterminizationAnalysisPrompt({ files: prepared.files, catalog }),
    model
  };
}

async function readConfig(projectRoot: string): Promise<ProjectConfig> {
  const value = JSON.parse(await readFile(join(projectRoot, "config.json"), "utf8")) as unknown;
  return parseWithSchema(ProjectConfigSchema, value, "config.json");
}

export function resolveDeterminizerModel(config: ProjectConfig): ModelConfig {
  return (
    config.models?.determinizer ??
    config.models?.researcher ??
    config.model ?? { provider: "anthropic", name: "claude-sonnet-4-6" }
  );
}

async function regularFile(path: string): Promise<boolean> {
  try {
    const metadata = await lstat(path);
    return metadata.isFile() && !metadata.isSymbolicLink();
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return false;
    throw error;
  }
}

async function assertRegularDirectory(path: string, label: string): Promise<void> {
  const metadata = await lstat(path);
  if (metadata.isSymbolicLink())
    throw new Error(`Symbolic links are not valid determinization ${label} roots: ${path}`);
  if (!metadata.isDirectory()) throw new Error(`Determinization ${label} root must be a directory: ${path}`);
}

const MAX_SCORE_FILE_BYTES = 1024 * 1024;

/** Reads every `scores-N.json` in a baseline or iteration directory. A missing directory has no scores. */
async function readScoreFiles(directory: string): Promise<EvalScore[]> {
  let files: string[];
  try {
    files = await readdir(directory);
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return [];
    throw error;
  }
  const scores: EvalScore[] = [];
  for (const file of files.filter((name) => /^scores-\d+\.json$/u.test(name)).sort(compareCodePoints)) {
    const path = join(directory, file);
    const contents = await readBoundedRegularFile(path, MAX_SCORE_FILE_BYTES, "Score file", "1 MiB");
    // The baseline directory may hold imported scores in the legacy shape, so use the baseline parser.
    scores.push(...parseScoreFile(JSON.parse(contents.toString("utf8")), path));
  }
  return scores;
}

/**
 * Reads every run of a phase. Returns "unscored" when the phase has no score
 * files at all, and "incomplete" when a later run is missing or scores
 * different evals than run 1.
 */
async function readRunStats(
  phaseDir: string,
  config: ProjectConfig,
  split: EvalSplit | undefined
): Promise<RunSummary | "unscored" | "incomplete"> {
  const scores: EvalScore[][] = [];
  for (let run = 1; run <= runsPerEval(config); run++) {
    const runScores = await readScoreFiles(repeatRunScoreDir(phaseDir, run));
    if (runScores.length === 0) return run === 1 ? "unscored" : "incomplete";
    scores.push(runScores);
  }
  try {
    return summarizeRuns(config, scores, split);
  } catch {
    return "incomplete";
  }
}

/**
 * Picks the iteration that the research run reports as its best skill: among
 * the iterations `decideIteration` accepts, the first one, replaced by a later
 * one only when that is ahead by more than the noise margin or reaches the
 * target. With test evals, "ahead" and the target are measured on the test
 * score, as in the research run.
 */
async function selectBestIteration(projectRoot: string, config: ProjectConfig): Promise<string | undefined> {
  const layout = projectLayout(projectRoot);
  const iterationsDir = layout.iterationsDir;
  const split = await readSplit(projectRoot);
  const baseline = await readRunStats(layout.baselineDir, config, split);
  if (baseline === "incomplete") return undefined;
  let entries;
  try {
    entries = await readdir(iterationsDir, { withFileTypes: true });
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined;
    throw error;
  }
  const candidates: Array<{ iteration: number; score: number; dir: string }> = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || !/^\d+$/u.test(entry.name)) continue;
    const iteration = Number(entry.name);
    const dir = join(iterationsDir, entry.name, "skill");
    if (!(await regularFile(join(dir, "SKILL.md")))) continue;
    try {
      const summary = JSON.parse(await readFile(join(iterationsDir, entry.name, "summary.json"), "utf8")) as {
        overall?: { normalizedScore?: unknown };
        splits?: { test?: { normalizedScore?: unknown } };
      };
      const overallScore = summary.overall?.normalizedScore;
      if (!isScore(overallScore)) continue;
      const stats = await readRunStats(join(iterationsDir, entry.name), config, split);
      if (stats === "incomplete") continue;
      let score: number;
      if (stats !== "unscored" && baseline !== "unscored") {
        const decision = decideIteration(baseline, stats, noiseMargin(config));
        if (!decision.accepted) continue;
        score = decision.score;
      } else {
        // Without scores on both sides there is nothing to compare, so the summary alone decides. With test evals
        // the research run ranks by the test score, so a summary that does not record one cannot be ranked.
        const summaryScore = split ? summary.splits?.test?.normalizedScore : overallScore;
        if (!isScore(summaryScore)) continue;
        score = summaryScore;
      }
      candidates.push({ iteration, score, dir });
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
    }
  }
  // Walks the iterations in the order the research run scored them, replacing the best by the same rule.
  candidates.sort((left, right) => left.iteration - right.iteration);
  let best: (typeof candidates)[number] | undefined;
  for (const candidate of candidates) {
    if (replacesBest(candidate.score, best?.score, noiseMargin(config), config.target_score)) best = candidate;
  }
  return best?.dir;
}

function isScore(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

/** The project's train and test evals, or undefined when it has no test eval or no eval file. */
async function readSplit(projectRoot: string): Promise<EvalSplit | undefined> {
  let contents: string;
  try {
    contents = await readFile(join(projectRoot, "evals", "eval-cases.json"), "utf8");
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined;
    throw error;
  }
  return evalSplit(parseWithSchema(EvalCasesFileSchema, JSON.parse(contents), "eval-cases.json"));
}

async function selectSkill(projectRoot: string, config: ProjectConfig, explicit?: string): Promise<SelectedSkill> {
  if (explicit) {
    const dir = resolve(projectRoot, explicit);
    if (!(await regularFile(join(dir, "SKILL.md")))) throw new Error(`Selected skill has no regular SKILL.md: ${dir}`);
    return { dir, source: "explicit" };
  }
  const best = await selectBestIteration(projectRoot, config);
  if (best) return { dir: best, source: "best_iteration" };
  const configured = config.origin_skill ?? "seed-skill";
  const dir = resolve(projectRoot, configured);
  if (!(await regularFile(join(dir, "SKILL.md")))) {
    throw new Error(
      "No explicit skill, scored iteration without a regression from baseline, or configured origin skill with SKILL.md was found"
    );
  }
  return { dir, source: "origin_skill" };
}

async function listRegularFiles(root: string, prefix = ""): Promise<string[]> {
  if (!prefix) await assertRegularDirectory(root, "input");
  const directory = join(root, prefix);
  const entries = await readdir(directory, { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries.sort((a, b) => compareCodePoints(a.name, b.name))) {
    const relativePath = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isSymbolicLink()) throw new Error(`Symbolic links are not valid determinization inputs: ${relativePath}`);
    if (entry.isDirectory()) files.push(...(await listRegularFiles(root, relativePath)));
    else if (entry.isFile()) files.push(relativePath);
  }
  return files;
}

async function optionalDirectoryFiles(root: string): Promise<string[]> {
  try {
    return await listRegularFiles(root);
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return [];
    throw error;
  }
}

function assertSeparateRoot(projectRoot: string, contextRoot: string): void {
  const rel = relative(resolve(contextRoot), projectLayout(projectRoot).determinizationDir);
  if (!rel || (rel !== ".." && !rel.startsWith(`..${sep}`))) {
    throw new Error("--context-root must not contain the project determinization output directory");
  }
}

/**
 * A project hides what its verifier printed (`verifier.show_output_to_researcher`
 * is off, the default) so that the verifier can run checks the skill must pass
 * without their failure messages being readable. The determinizer does not edit
 * the skill, but its rationale is written into `prompts/research.md`, which is
 * meant to be handed to an agent that does. So the same setting decides
 * whether the determinizer reads the verdict files, which hold that output.
 *
 * The score files stay selected under both settings. They record that an eval
 * failed verification and how the verifier ended.
 */
function mayReadVerifierOutput(config: ProjectConfig): boolean {
  return config.verifier?.show_output_to_researcher === true;
}

/**
 * The files that can hold what the verifier command printed or wrote: the
 * verdict file, and anything in the verifier's workspace, where the command
 * runs and may leave files of its own.
 *
 * Every file with the verdict file's name is matched, not only
 * `outputs/<eval id>/verifier-result.json`, so a producer file of that name in
 * a subdirectory is hidden too. That errs toward hiding and needs no knowledge
 * of the eval ids.
 */
function holdsVerifierOutput(path: string): boolean {
  return path.split("/").at(-1) === VERIFIER_RESULT_FILE || isInVerifierWorkspace(path);
}

/**
 * A score file is sent to the determinizer whole. Scores written while
 * `show_output_to_researcher` was on carry the verifier's output in
 * `verification.detail`, so a project that has since turned the setting off
 * would still send it. Resuming a run stops in the same state.
 */
async function assertScoresHideVerifierOutput(directory: string): Promise<void> {
  for (const score of await readScoreFiles(directory)) {
    if (detailCarriesVerifierOutput(score.verification?.detail)) {
      throw new Error(
        `Cannot write a determinization report: the score for eval "${score.eval_id}" in ${directory} holds verifier output, ` +
          "but verifier.show_output_to_researcher is off, so the determinizer may not read it. " +
          "Set it to true, or start a fresh run, which writes scores without that output."
      );
    }
  }
}

async function prepareInputs(
  projectRoot: string,
  config: ProjectConfig,
  skillDir: string,
  catalogRoot: string,
  contextRoot: string | undefined,
  catalogFiles: string[]
): Promise<PreparedInputs> {
  const selections: SourceSelection[] = [];
  const hideVerifierOutput = !mayReadVerifierOutput(config);
  const readable = (path: string) => !hideVerifierOutput || !holdsVerifierOutput(path);
  const skillPaths = (await listRegularFiles(skillDir)).filter(
    (path) => !GENERATED_SKILL_FILES.includes(path.split("/").at(-1) as (typeof GENERATED_SKILL_FILES)[number])
  );
  selections.push({ namespace: "skill", root: skillDir, paths: skillPaths });

  const evalRoot = join(projectRoot, "evals");
  const evalPaths = await optionalDirectoryFiles(evalRoot);
  if (evalPaths.length) selections.push({ namespace: "evaluation", root: evalRoot, paths: evalPaths });
  const projectInputRoot = join(projectRoot, "input");
  const projectInputPaths = await optionalDirectoryFiles(projectInputRoot);
  if (projectInputPaths.length) {
    selections.push({ namespace: "evaluation", root: projectInputRoot, paths: projectInputPaths });
  }
  const referenceRoot = join(projectRoot, "reference");
  const referencePaths = await optionalDirectoryFiles(referenceRoot);
  if (referencePaths.length) selections.push({ namespace: "reference", root: referenceRoot, paths: referencePaths });
  const iterationRoot = dirname(skillDir);
  const isIteration = dirname(iterationRoot) === projectLayout(projectRoot).iterationsDir;
  if (isIteration) {
    if (hideVerifierOutput) await assertScoresHideVerifierOutput(iterationRoot);
    const iterationPaths = (await optionalDirectoryFiles(iterationRoot)).filter(
      (path) =>
        readable(path) &&
        (path === "summary.json" ||
          /^scores-\d+\.json$/u.test(path) ||
          path.split("/").some((segment) => segment === "outputs" || segment === "input") ||
          path.split("/").at(-1) === "task.md")
    );
    if (iterationPaths.length) {
      selections.push({ namespace: "evaluation", root: iterationRoot, paths: iterationPaths });
    }
  } else {
    const baselineRoot = projectLayout(projectRoot).baselineDir;
    if (hideVerifierOutput) await assertScoresHideVerifierOutput(baselineRoot);
    const baselinePaths = (await optionalDirectoryFiles(baselineRoot)).filter(
      (path) =>
        readable(path) &&
        (path === "summary.json" ||
          /^scores-\d+\.json$/u.test(path) ||
          path.split("/").some((segment) => segment === "output" || segment === "input") ||
          path.split("/").at(-1) === "task.md")
    );
    if (baselinePaths.length) selections.push({ namespace: "evaluation", root: baselineRoot, paths: baselinePaths });
  }

  if (contextRoot) {
    const resolvedContext = resolve(contextRoot);
    assertSeparateRoot(projectRoot, resolvedContext);
    await assertRegularDirectory(resolvedContext, "context");
    const allowlist = ["AGENTS.md", "README.md", "package.json"];
    const contextPaths: string[] = [];
    for (const path of allowlist) if (await regularFile(join(resolvedContext, path))) contextPaths.push(path);
    if (!contextPaths.length)
      throw new Error("--context-root contains no allowlisted AGENTS.md, README.md, or package.json");
    selections.push({ namespace: "context", root: resolvedContext, paths: contextPaths });
  }
  selections.push({ namespace: "catalog", root: catalogRoot, paths: catalogFiles });

  // Validate roots, every path component, and current bytes before any selected
  // content is placed in a model prompt.
  await createSourceManifest(selections);

  let totalBytes = 0;
  const files: Array<{ path: string; contents: string }> = [];
  for (const selection of selections.filter(({ namespace }) => namespace !== "catalog")) {
    for (const path of selection.paths) {
      const absolute = join(selection.root, ...path.split("/"));
      const contents = (await readBoundedDeterminizationFile(absolute, path)).toString("utf8");
      const bytes = Buffer.byteLength(contents);
      totalBytes += bytes;
      if (totalBytes > MAX_TOTAL_BYTES) throw new Error("Determinization inputs exceed the 2 MiB total limit");
      files.push({ path: `${selection.namespace}/${path}`, contents });
    }
  }
  files.sort((a, b) => compareCodePoints(a.path, b.path));
  return { selections, files };
}

export async function runDeterminizationReport(
  options: RunDeterminizationReportOptions
): Promise<DeterminizationReportResult> {
  const projectRoot = resolve(options.projectRoot);
  await assertRegularDirectory(projectRoot, "project");
  const config = await readConfig(projectRoot);
  const selected = await selectSkill(projectRoot, config, options.skillDir);
  const catalogRoot = resolve(options.catalogRoot ?? resolveBundledCatalogRoot());
  const catalogIndexPath = join(catalogRoot, "catalog.json");
  const catalog = await loadDeterministicAssetCatalog(catalogIndexPath);
  const catalogFiles = ["catalog.json", ...catalog.files];
  await createSourceManifest([{ namespace: "catalog", root: catalogRoot, paths: catalogFiles }]);
  const prepared = await prepareInputs(
    projectRoot,
    config,
    selected.dir,
    catalogRoot,
    options.contextRoot,
    catalogFiles
  );
  await assertAnalysisArtifactBoundary(
    options.outputRoot ?? projectLayout(projectRoot).determinizationDir,
    prepared.selections
  );
  const model = options.modelOverride ?? resolveDeterminizerModel(config);
  const request = buildAnalysisRequest(prepared, catalog, model);
  const completion = await options.transport.analyze(request);
  const expectedAnalysisRequest = buildAnalysisRequest(prepared, catalog, model);
  const result = await writeAnalysisArtifacts({
    outputRoot: options.outputRoot ?? projectLayout(projectRoot).determinizationDir,
    selections: prepared.selections,
    catalogIndexPath,
    analysis: {
      role: "determinizer",
      transport: options.transport.name,
      model: { provider: model.provider, name: model.name }
    },
    analysisResponse: completion.response,
    expectedAnalysisRequest,
    transcript: completion.transcript
  });
  const costUsd = completion.costUsd ?? estimateUsageCostUsd(model, completion.usage);
  const modelCalls = options.transport.makesModelCall ? 1 : 0;
  return {
    ...result,
    selectedSkillDir: selected.dir,
    selectedSkillSource: selected.source,
    cost: {
      plannedCalls: modelCalls,
      actualCalls: modelCalls,
      model,
      ...(completion.usage && { usage: completion.usage }),
      ...(costUsd !== undefined && { costUsd })
    }
  };
}

export async function resumeDeterminizationReport(
  options: ResumeDeterminizationReportOptions
): Promise<DeterminizationReportResult> {
  const projectRoot = resolve(options.projectRoot);
  await assertRegularDirectory(projectRoot, "project");
  const config = await readConfig(projectRoot);
  const selected = await selectSkill(projectRoot, config, options.skillDir);
  const catalogRoot = resolve(options.catalogRoot ?? resolveBundledCatalogRoot());
  const model = resolveDeterminizerModel(config);
  const catalog = await loadDeterministicAssetCatalog(join(catalogRoot, "catalog.json"));
  const catalogFiles = ["catalog.json", ...catalog.files];
  const prepared = await prepareInputs(
    projectRoot,
    config,
    selected.dir,
    catalogRoot,
    options.contextRoot,
    catalogFiles
  );
  const result = await resumeAnalysisArtifacts({
    outputRoot: options.outputRoot ?? projectLayout(projectRoot).determinizationDir,
    selections: prepared.selections,
    catalogIndexPath: join(catalogRoot, "catalog.json"),
    expectedModel: model,
    expectedAnalysisRequest: buildAnalysisRequest(prepared, catalog, model)
  });
  return {
    ...result,
    selectedSkillDir: selected.dir,
    selectedSkillSource: selected.source,
    cost: { plannedCalls: 0, actualCalls: 0, model }
  };
}

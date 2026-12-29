import { readdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { PRODUCER_TRANSCRIPTS } from "./project-layout.js";
import { EvalScore, EvalScoreSchema, parseWithSchema } from "./schemas.js";

/** One score read from a baseline score file. */
export interface ImportedScore {
  score: EvalScore;
  /** The score file, with the position inside it when the file holds a list of scores. */
  source: string;
}

export interface BaselineImport {
  scores: EvalScore[];
  /** The same scores as `scores`, each with the file it came from. */
  scoreEntries: ImportedScore[];
  summaries: Record<string, unknown>;
  analyses: Record<string, string>;
  evalArtefacts: Record<string, BaselineEvalArtefact>;
  missing: string[];
}

export interface BaselineEvalArtefact {
  id: string;
  dir: string;
  inputDir: string;
  outputDir: string;
  taskPath: string;
}

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

/**
 * A harness-generated eval directory holds a producer transcript, which records
 * the task, the input files the producer was given, and the output files it
 * wrote. Those output files sit at whatever relative paths the producer chose,
 * so there is no fixed `output/` directory to require. A hand-assembled
 * directory has no transcript, so it must carry `task.md`, `input/`, and
 * `output/` to document the same.
 */
async function isHarnessGenerated(evalDir: string): Promise<boolean> {
  for (const transcript of PRODUCER_TRANSCRIPTS) {
    if (await exists(join(evalDir, transcript))) return true;
  }
  return false;
}

async function listFiles(dir: string): Promise<string[]> {
  try {
    return await readdir(dir);
  } catch {
    return [];
  }
}

function scoreFileIndex(file: string): number {
  const match = file.match(/^scores-(\d+)\.json$/);
  return match ? Number(match[1]) : Number.POSITIVE_INFINITY;
}

/** Parses one `scores-N.json`: one score, or a list of scores. */
export function parseScoreFile(raw: unknown, filePath: string): EvalScore[] {
  return parseScoreEntries(raw, filePath).map((entry) => entry.score);
}

function parseScoreEntries(raw: unknown, filePath: string): ImportedScore[] {
  if (Array.isArray(raw)) {
    return raw.map((item, index) => parseBaselineScore(item, `${filePath}[${index}]`));
  }

  if (raw && typeof raw === "object" && "scores" in raw && Array.isArray((raw as { scores: unknown }).scores)) {
    return (raw as { scores: unknown[] }).scores.map((item, index) =>
      parseBaselineScore(item, `${filePath}.scores[${index}]`)
    );
  }

  return [parseBaselineScore(raw, filePath)];
}

function parseBaselineScore(raw: unknown, filePath: string): ImportedScore {
  if (usesFirstScoreFormat(raw)) {
    throw new Error(
      `Invalid baseline score ${filePath}: the file uses the score format of the first harness versions ` +
        "(`scores` and `composite_score` in place of `dimensions` and `total_score`), which the harness no longer reads. " +
        "Rewrite it in the current format, or generate a new baseline with the baseline command."
    );
  }
  return { score: parseWithSchema(EvalScoreSchema, raw, filePath), source: filePath };
}

/**
 * The first harness versions wrote a score as `scores`, an object keyed by
 * dimension id, with an optional `composite_score`. The harness no longer
 * converts that format. It is recognized here only so the error can name the
 * format; the schema alone would list every field that is missing.
 */
function usesFirstScoreFormat(raw: unknown): boolean {
  if (!raw || typeof raw !== "object" || "dimensions" in raw || !("scores" in raw)) return false;
  const { scores } = raw as { scores: unknown };
  return typeof scores === "object" && scores !== null && !Array.isArray(scores);
}

export async function importBaselineArtefacts(
  baselineDir: string,
  expectedEvalIds: string[],
  // A repeat run's directory holds scores and eval directories only: the baseline's one summary covers every run.
  options: { requireSummary?: boolean } = {}
): Promise<BaselineImport> {
  const missing: string[] = [];
  const scoreEntries: ImportedScore[] = [];
  const summaries: Record<string, unknown> = {};
  const analyses: Record<string, string> = {};
  const evalArtefacts: Record<string, BaselineEvalArtefact> = {};
  const baselineFiles = await listFiles(baselineDir);
  const scoreFiles = baselineFiles
    .filter((file) => /^scores-\d+\.json$/.test(file))
    .sort((a, b) => scoreFileIndex(a) - scoreFileIndex(b));

  for (const evalId of expectedEvalIds) {
    const evalDir = join(baselineDir, evalId);
    const inputDir = join(evalDir, "input");
    const outputDir = join(evalDir, "output");
    const taskPath = join(evalDir, "task.md");

    if (!(await exists(evalDir))) {
      missing.push(evalDir);
      continue;
    }
    const requiredPaths = (await isHarnessGenerated(evalDir)) ? [] : [inputDir, outputDir, taskPath];
    for (const required of requiredPaths) {
      if (!(await exists(required))) {
        missing.push(required);
      }
    }
    evalArtefacts[evalId] = { id: evalId, dir: evalDir, inputDir, outputDir, taskPath };
  }

  if (scoreFiles.length === 0) {
    missing.push(join(baselineDir, "scores-*.json"));
  }

  for (const scoreFile of scoreFiles) {
    const scorePath = join(baselineDir, scoreFile);
    const raw = JSON.parse(await readFile(scorePath, "utf8")) as unknown;
    scoreEntries.push(...parseScoreEntries(raw, scorePath));
  }

  for (const summaryFile of baselineFiles.filter((file) => /^summary(?:-.+)?\.json$/.test(file))) {
    const summaryPath = join(baselineDir, summaryFile);
    const key = summaryFile.replace(/\.json$/, "");
    summaries[key] = JSON.parse(await readFile(summaryPath, "utf8")) as unknown;
  }

  if ((options.requireSummary ?? true) && !("summary" in summaries)) {
    missing.push(join(baselineDir, "summary.json"));
  }

  for (const analysisFile of baselineFiles.filter((file) => /^analysis-.+\.md$/.test(file))) {
    const analysisPath = join(baselineDir, analysisFile);
    const key = analysisFile.replace(/^analysis-/, "").replace(/\.md$/, "");
    analyses[key] = await readFile(analysisPath, "utf8");
  }

  return {
    scores: scoreEntries.map((entry) => entry.score),
    scoreEntries,
    summaries,
    analyses,
    evalArtefacts,
    missing
  };
}

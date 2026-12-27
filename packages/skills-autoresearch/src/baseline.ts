import { readdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { PRODUCER_TRANSCRIPTS } from "./project-layout.js";
import { EvalScore, EvalScoreSchema, parseWithSchema } from "./schemas.js";

/** One score read from a baseline score file. */
export interface ImportedScore {
  score: EvalScore;
  /** The score file, with the position inside it when the file holds a list of scores. */
  source: string;
  /** True when the file used the older score format and the score was converted from it. */
  converted: boolean;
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

/** Parses one `scores-N.json`: a current score, a legacy imported score, or a list of either. */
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
  try {
    return { score: parseWithSchema(EvalScoreSchema, raw, filePath), source: filePath, converted: false };
  } catch (schemaError) {
    try {
      // The converter copies numbers as they are, so the result still has to pass the schema, for example score >= 0.
      const score = parseWithSchema(EvalScoreSchema, normalizeLegacyBaselineScore(raw, filePath), filePath);
      return { score, source: filePath, converted: true };
    } catch (legacyError) {
      throw new AggregateError(
        [schemaError, legacyError],
        `Invalid baseline score ${filePath}: neither current nor legacy validation succeeded`,
        { cause: legacyError }
      );
    }
  }
}

function normalizeLegacyBaselineScore(raw: unknown, filePath: string): EvalScore {
  if (!raw || typeof raw !== "object") {
    throw new Error(`Invalid baseline score ${filePath}: expected object`);
  }

  const score = raw as {
    eval_id?: unknown;
    eval_name?: unknown;
    eval_type?: unknown;
    scores?: unknown;
    composite_score?: unknown;
  };

  if (typeof score.eval_type !== "string" || !score.scores || typeof score.scores !== "object") {
    throw new Error(`Invalid baseline score ${filePath}: missing eval_type or scores`);
  }

  const evaluationNumberOffset = 1;
  const filenameMatch = filePath.match(/scores-(\d+)\.json$/);
  const evalId =
    typeof score.eval_id === "number"
      ? `eval-${score.eval_id}`
      : typeof score.eval_id === "string"
        ? score.eval_id
        : filenameMatch
          ? `eval-${Number(filenameMatch[1]) + evaluationNumberOffset}`
          : "";

  if (!evalId) {
    throw new Error(`Invalid baseline score ${filePath}: missing eval_id`);
  }

  const dimensions = Object.entries(score.scores as Record<string, unknown>).map(([id, value]) => {
    if (!value || typeof value !== "object" || typeof (value as { score?: unknown }).score !== "number") {
      throw new Error(`Invalid baseline score ${filePath}: dimension ${id} is missing numeric score`);
    }
    return {
      id,
      score: (value as { score: number }).score,
      max_score: 3,
      rationale:
        typeof (value as { justification?: unknown }).justification === "string"
          ? (value as { justification: string }).justification
          : "Imported baseline score"
    };
  });

  const totalScore =
    typeof score.composite_score === "number"
      ? score.composite_score
      : dimensions.reduce((sum, dimension) => sum + dimension.score, 0) / Math.max(1, dimensions.length);

  return {
    eval_id: evalId,
    eval_type: score.eval_type,
    track_id: score.eval_type,
    total_score: totalScore,
    max_score: 3,
    dimensions,
    summary: typeof score.eval_name === "string" ? score.eval_name : `Imported ${evalId}`
  };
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

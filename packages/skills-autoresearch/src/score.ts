import { EvalCase, EvalScore, JudgeScoreSchema, Track, parseWithSchema } from "./schemas.js";

export function extractScoreJson(response: string): unknown {
  try {
    return JSON.parse(response.trim());
  } catch (error) {
    throw new Error(`Judge response was not valid JSON: ${(error as Error).message}`, {
      cause: error
    });
  }
}

export function parseEvalScore(response: string, evalCase: EvalCase, track: Track): EvalScore {
  const score = parseWithSchema(JudgeScoreSchema, extractScoreJson(response), "judge score");
  validateEvalScore(score, evalCase, track);
  return score;
}

/** Absorbs floating-point noise when adding decimal dimension scores such as 0.1 + 0.2. */
const SCORE_TOLERANCE = 1e-9;

export function scoresDiffer(left: number, right: number): boolean {
  return Math.abs(left - right) > SCORE_TOLERANCE;
}

/**
 * Checks that a score describes the configured eval and that its numbers agree
 * with each other. Fresh judge responses, file-backed scores, and artifacts
 * reused on resume all pass through here, so a score that a fresh run accepts
 * is one that resume accepts too.
 *
 * `subject` names what is being checked in error messages, for example
 * "Judge score" or a score file path.
 */
export function validateEvalScore(score: EvalScore, evalCase: EvalCase, track: Track, subject = "Judge score"): void {
  if (score.eval_id !== evalCase.id) {
    throw new Error(`${subject} has eval_id "${score.eval_id}", expected "${evalCase.id}"`);
  }
  if (score.eval_type !== evalCase.eval_type) {
    throw new Error(`${subject} has eval_type "${score.eval_type}", expected "${evalCase.eval_type}"`);
  }
  if (score.track_id !== track.id) {
    throw new Error(`${subject} has track_id "${score.track_id}", expected "${track.id}"`);
  }

  const configuredById = new Map(evalCase.scoring_dimensions.map((dimension) => [dimension.id, dimension]));
  const unknown = score.dimensions.filter((dimension) => !configuredById.has(dimension.id));
  if (unknown.length > 0) {
    throw new Error(`${subject} has unknown dimensions: ${unknown.map((dimension) => dimension.id).join(", ")}`);
  }

  const counts = new Map<string, number>();
  for (const dimension of score.dimensions) {
    counts.set(dimension.id, (counts.get(dimension.id) ?? 0) + 1);
  }
  const duplicates = [...counts].filter(([, count]) => count > 1).map(([id]) => id);
  if (duplicates.length > 0) {
    throw new Error(`${subject} has duplicate dimensions: ${duplicates.join(", ")}`);
  }

  const missing = evalCase.scoring_dimensions.filter((dimension) => !counts.has(dimension.id));
  if (missing.length > 0) {
    throw new Error(`${subject} is missing dimensions: ${missing.map((dimension) => dimension.id).join(", ")}`);
  }

  for (const dimension of score.dimensions) {
    const configured = configuredById.get(dimension.id);
    if (configured && dimension.max_score !== configured.max_score) {
      throw new Error(
        `${subject} dimension "${dimension.id}" has max_score ${dimension.max_score}, expected ${configured.max_score}`
      );
    }
    if (dimension.score > dimension.max_score) {
      throw new Error(
        `${subject} dimension "${dimension.id}" has score ${dimension.score}, above its max_score ${dimension.max_score}`
      );
    }
  }

  const configuredMax = evalCase.scoring_dimensions.reduce((sum, dimension) => sum + dimension.max_score, 0);
  if (scoresDiffer(score.max_score, configuredMax)) {
    throw new Error(
      `${subject} has max_score ${score.max_score}, expected ${configuredMax} (the sum of the configured dimensions)`
    );
  }

  const dimensionTotal = score.dimensions.reduce((sum, dimension) => sum + dimension.score, 0);
  const verification = score.verification;
  if (!verification) {
    if (scoresDiffer(score.total_score, dimensionTotal)) {
      throw new Error(
        `${subject} has total_score ${score.total_score}, but its dimension scores add up to ${dimensionTotal}`
      );
    }
    return;
  }

  // With a verifier verdict, the dimensions explain the judge's total and the verdict explains the final total.
  if (scoresDiffer(verification.judge_total_score, dimensionTotal)) {
    throw new Error(
      `${subject} has verification.judge_total_score ${verification.judge_total_score}, ` +
        `but its dimension scores add up to ${dimensionTotal}`
    );
  }
  const expectedTotal = verifiedTotalScore(verification.judge_total_score, score.max_score, verification, subject);
  if (scoresDiffer(score.total_score, expectedTotal)) {
    throw new Error(
      `${subject} has total_score ${score.total_score}, expected ${expectedTotal} after the ` +
        `${verification.passed ? "passed" : "failed"} verifier verdict`
    );
  }
}

/** The total a score must carry once the verifier's verdict is applied to the judge's total. */
export function verifiedTotalScore(
  judgeTotalScore: number,
  maxScore: number,
  verification: { passed: boolean; failed_score_cap?: number },
  subject = "Score"
): number {
  if (verification.passed) {
    return judgeTotalScore;
  }
  if (verification.failed_score_cap === undefined) {
    throw new Error(`${subject} records a failed verifier verdict without failed_score_cap`);
  }
  return Math.min(judgeTotalScore, verification.failed_score_cap * maxScore);
}

export interface ScoreRegression {
  evalId: string;
  baselineScore: number;
  candidateScore: number;
}

/** Evals whose candidate total score is below their baseline total score. */
export function findScoreRegressions(baselineScores: EvalScore[], candidateScores: EvalScore[]): ScoreRegression[] {
  const baselineByEval = new Map(baselineScores.map((score) => [score.eval_id, score]));
  return candidateScores
    .map((candidate) => {
      const baseline = baselineByEval.get(candidate.eval_id);
      if (!baseline || candidate.total_score >= baseline.total_score) {
        return undefined;
      }
      return {
        evalId: candidate.eval_id,
        baselineScore: baseline.total_score,
        candidateScore: candidate.total_score
      };
    })
    .filter((regression): regression is ScoreRegression => Boolean(regression));
}

import { join, normalize, sep } from "node:path";

/**
 * Canonical locations for generated run artifacts. Keep public paths stable by
 * changing the values here rather than reconstructing them at call sites.
 */
export const GENERATED_RESEARCH_ARTIFACTS = ["iterations", "resume-backups", "guidance-ledger.json"] as const;

export const RESEARCH_TRANSCRIPTS = [
  ".autoresearch-flue-transcript.json",
  ".autoresearch-transcript.json",
  ".autoresearch-iteration.json"
] as const;
export const PRODUCER_TRANSCRIPTS = ["producer-flue-transcript.json", "producer-transcript.json"] as const;
export const JUDGE_TRANSCRIPTS = ["judge-flue-transcript.json", "judge-transcript.json"] as const;
/** Fingerprints of a run's inputs, written into the directory whose artifacts depend on them. */
export const RUN_MANIFEST_FILE = "run-manifest.json";
/** The verifier's verdict for one eval, written beside that eval's producer output. */
export const VERIFIER_RESULT_FILE = "verifier-result.json";
/** Holds runs 2 and later of a phase, one numbered directory each. Run 1 keeps the single-run layout. */
export const REPEAT_RUNS_DIRECTORY = "repeat-runs";
/** Holds the copies of project files that each phase of an eval was given, inside that eval's output directory. */
export const PHASE_WORKSPACES_DIRECTORY = ".phase-workspaces";
/** Files the harness writes at the top of an eval's output directory, beside the producer's files. */
const HARNESS_EVAL_OUTPUT_FILES: readonly string[] = [
  ...PRODUCER_TRANSCRIPTS,
  ...JUDGE_TRANSCRIPTS,
  VERIFIER_RESULT_FILE
];
export const RESERVED_EVAL_OUTPUT_PATHS = `${PHASE_WORKSPACES_DIRECTORY}/, ${HARNESS_EVAL_OUTPUT_FILES.join(", ")}`;

/**
 * Whether a producer output path lands on a file or directory the harness
 * keeps in the eval's output directory. A producer file there would replace a
 * transcript, a verifier verdict, or the copy of the input files the judge is
 * shown as "what the producer was given".
 *
 * Names are compared without regard to case, because the default macOS and
 * Windows file systems treat `.Phase-Workspaces` and `.phase-workspaces` as
 * one directory.
 */
export function isReservedEvalOutputPath(path: string): boolean {
  const [first = "", ...rest] = normalize(path).toLowerCase().split(sep);
  if (first === PHASE_WORKSPACES_DIRECTORY) return true;
  return rest.length === 0 && HARNESS_EVAL_OUTPUT_FILES.includes(first);
}

export const GENERATED_SKILL_FILES = ["RESEARCH.md", ...RESEARCH_TRANSCRIPTS] as const;

export interface ProjectLayout {
  root: string;
  workspaceDir: string;
  baselineDir: string;
  iterationsDir: string;
  resumeBackupsDir: string;
  guidanceLedgerPath: string;
  costSummaryPath: string;
  baselineManifestPath: string;
  researchManifestPath: string;
  determinizationDir: string;
  evaluationsDir: string;
  calibrationDir: string;
  evaluationDir(label: string): string;
  iterationDir(iteration: number): string;
  iterationSkillDir(iteration: number): string;
  iterationOutputDir(iteration: number, evalId?: string): string;
  iterationSummaryPath(iteration: number): string;
  researchWorkspaceDir(iteration: number): string;
}

export function projectLayout(root: string): ProjectLayout {
  const workspaceDir = join(root, "workspace");
  const iterationsDir = join(workspaceDir, "iterations");
  return {
    root,
    workspaceDir,
    baselineDir: join(workspaceDir, "baseline"),
    iterationsDir,
    resumeBackupsDir: join(workspaceDir, "resume-backups"),
    guidanceLedgerPath: join(workspaceDir, "guidance-ledger.json"),
    costSummaryPath: join(workspaceDir, "cost-summary.json"),
    baselineManifestPath: join(workspaceDir, "baseline", RUN_MANIFEST_FILE),
    // Inside iterations/, so --with-cleanup removes it together with the artifacts it describes.
    researchManifestPath: join(iterationsDir, RUN_MANIFEST_FILE),
    determinizationDir: join(workspaceDir, "determinization"),
    evaluationsDir: join(workspaceDir, "evaluations"),
    calibrationDir: join(workspaceDir, "calibration"),
    evaluationDir: (label) => join(workspaceDir, "evaluations", label),
    iterationDir: (iteration) => join(iterationsDir, String(iteration)),
    iterationSkillDir: (iteration) => join(iterationsDir, String(iteration), "skill"),
    iterationOutputDir: (iteration, evalId) =>
      evalId
        ? join(iterationsDir, String(iteration), "outputs", evalId)
        : join(iterationsDir, String(iteration), "outputs"),
    iterationSummaryPath: (iteration) => join(iterationsDir, String(iteration), "summary.json"),
    researchWorkspaceDir: (iteration) => join(workspaceDir, ".phase-workspaces", `research-${iteration}`)
  };
}

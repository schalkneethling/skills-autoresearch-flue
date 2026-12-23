import { AggregateReport } from "../aggregate.js";
import { SkillResearchRequest } from "../orchestrator.js";
import { EvalScore, GuidanceLedger } from "../schemas.js";
import { formatFileSet, formatRoleInstructions, fencedJson, MountedFile } from "./shared.js";

export interface ResearchPromptInput {
  request: SkillResearchRequest;
  workspaceDir: string;
  skillFiles: MountedFile[];
  referenceFiles: MountedFile[];
  seedReferenceFiles: MountedFile[];
  evalFiles: MountedFile[];
  guidanceLedger: GuidanceLedger;
}

export function buildResearchPrompt({
  request,
  workspaceDir,
  skillFiles,
  referenceFiles,
  seedReferenceFiles,
  evalFiles,
  guidanceLedger
}: ResearchPromptInput): string {
  return [
    `Improve skill "${request.project.config.skill_name}" for iteration ${request.iteration}.`,
    `Topic group: ${request.project.config.topic_group}`,
    `Target normalized score: ${request.project.config.target_score}`,
    `Previous normalized score: ${request.previousAggregate.overall.normalizedScore}`,
    `Authoritative workspace root: ${workspaceDir}`,
    "Only files under this workspace are authoritative for this research phase.",
    "Available paths: ./config.json, ./evals, ./reference, ./skill, ./scores.",
    request.guidanceSkillDir
      ? "A seed/reference skill is configured. This prompt shows an index of its files, plus the full contents of the files you requested in an earlier iteration."
      : "No separate seed/reference skill guidance directory is configured for this research phase.",
    ...formatHeldOutNotice(request.heldOutEvals),
    ...formatRoleInstructions(
      "Skill builder role instructions",
      request.project.roleInstructions[request.project.config.roles.skill_builder]
    ),
    "",
    ...formatRegressionContext(request.baselineScores, request.previousScores, request.previousAggregate),
    "",
    ...formatVerifierFailures(request.previousScores),
    "Previous aggregate:",
    fencedJson(request.previousAggregate),
    "",
    "Previous scores:",
    fencedJson(request.previousScores),
    "",
    "Baseline scores:",
    fencedJson(request.baselineScores),
    "",
    "Current skill files:",
    formatFileSet(skillFiles, `research iteration ${request.iteration} skill files`),
    "",
    "Eval and rubric files:",
    formatFileSet(evalFiles, `research iteration ${request.iteration} eval files`),
    "",
    "Reference files:",
    formatFileSet(referenceFiles, `research iteration ${request.iteration} reference files`),
    "",
    ...formatGuidanceContext(seedReferenceFiles, guidanceLedger, request.iteration),
    "",
    "Return only well-formed JSON with this shape. Do not include markdown, code fences, prose, or XML tags:",
    fencedJson({
      summary: "Brief summary of the intended skill improvement.",
      guidance: [
        {
          source: "seed-reference/SKILL.md",
          section: "Optional section heading or concise location.",
          action: "used",
          reason: "Why this guidance was or was not needed for the current failures.",
          appliedTo: "SKILL.md"
        }
      ],
      resource_decisions: [
        {
          path: "SKILL.md",
          placement: "skill",
          reason: "Core procedural guidance needed whenever the skill runs."
        },
        {
          path: "references/domain-rules.md",
          placement: "reference",
          reason: "Stable domain detail that should be loaded only when needed."
        }
      ],
      changes: [
        { path: "SKILL.md", contents: "Complete replacement file contents." },
        { path: "references/domain-rules.md", contents: "Complete reference file contents." }
      ]
    }),
    "Each change path must be relative to the skill directory.",
    "Classify every changed file in resource_decisions, using the same path exactly once.",
    "Use placement skill for SKILL.md core workflow instructions, reference for stable domain facts or detailed guidance under references/, script for fragile or repeated deterministic logic under scripts/, and asset for reusable output templates or media under assets/.",
    "Keep SKILL.md concise. Link to each bundled resource from SKILL.md and say when to read, run, or reuse it so the skill progressively discloses detail instead of loading everything up front.",
    "Do not duplicate the same material in SKILL.md and a bundled resource.",
    "For text assets, return their exact contents. Do not invent binary file contents.",
    "Changed files under scripts/ receive focused built-in syntax validation after the patch is applied. Prefer a supported, self-contained script format; validation results or an explicit skipped note will be recorded in RESEARCH.md.",
    "Use guidance entries to update the guidance ledger whenever you use, defer, ignore, or request seed/reference guidance.",
    "Prefer the smallest effective change over recreating or expanding the whole reference skill.",
    "Do not copy seed/reference files wholesale unless the scores show the current candidate is missing that entire file's behavior.",
    "If the aggregate target is already close, focus on the specific score gaps and avoid changes that could regress stronger eval cases.",
    "Request a seed/reference file only when the latest failures justify reading it, and never describe, quote, or copy seed/reference content that is not shown in this prompt."
  ].join("\n");
}

/**
 * Tells the researcher that held-out evals exist, without saying anything
 * about them. Knowing that a change must carry over is what steers it away
 * from copying an eval's input or expected output into the skill.
 */
function formatHeldOutNotice(heldOutEvals: number | undefined): string[] {
  if (!heldOutEvals) {
    return [];
  }
  return [
    'Some evals are held out and are not shown to you. Every score in this prompt covers only the evals listed under "Eval and rubric files".',
    "A change counts as an improvement only when the held-out evals also score higher, so write guidance that holds for the task in general.",
    "Do not copy an eval's input, expected output, or wording into the skill."
  ];
}

function formatRegressionContext(
  baselineScores: EvalScore[],
  previousScores: EvalScore[],
  previousAggregate: AggregateReport
): string[] {
  const regressions = scoreRegressions(baselineScores, previousScores);
  if (regressions.length === 0) {
    return [
      "Regression guard:",
      "No previous eval total-score regressions are currently known relative to the baseline."
    ];
  }

  return [
    "Regression guard:",
    `The previous candidate score ${previousAggregate.overall.normalizedScore} is not enough on its own if an eval regressed from baseline.`,
    "Fix these regressions while preserving the aggregate gains:",
    ...regressions.map(
      (regression) =>
        `- ${regression.evalId}: baseline ${regression.baselineScore}/${regression.baselineMaxScore}, previous ${regression.previousScore}/${regression.previousMaxScore}`
    )
  ];
}

/**
 * Names the evals whose output failed the project's deterministic verifier, which capped their score.
 * `verification.detail` holds the verifier's output only when the project set `verifier.show_output_to_researcher`.
 */
function formatVerifierFailures(previousScores: EvalScore[]): string[] {
  const failed = previousScores.filter((score) => score.verification?.passed === false);
  if (failed.length === 0) {
    return [];
  }
  return [
    "Verifier failures:",
    "The project's deterministic verifier rejected these producer outputs and capped their total score. Fix the cause before chasing rubric points:",
    ...failed.map(
      (score) =>
        `- ${score.eval_id}: judge total ${score.verification?.judge_total_score}/${score.max_score}, capped to ${score.total_score}. ${score.verification?.detail ?? ""}`
    ),
    ""
  ];
}

function scoreRegressions(baselineScores: EvalScore[], previousScores: EvalScore[]) {
  // Prompt context walks every baseline eval; a missing previous score is a 0/0 regression.
  const previousByEval = new Map(previousScores.map((score) => [score.eval_id, score]));
  return baselineScores
    .map((baseline) => {
      const previous = previousByEval.get(baseline.eval_id);
      if (previous && previous.total_score >= baseline.total_score) {
        return undefined;
      }
      return {
        evalId: baseline.eval_id,
        baselineScore: baseline.total_score,
        baselineMaxScore: baseline.max_score,
        previousScore: previous?.total_score ?? 0,
        previousMaxScore: previous?.max_score ?? 0
      };
    })
    .filter((regression): regression is NonNullable<typeof regression> => Boolean(regression));
}

function formatGuidanceContext(seedReferenceFiles: MountedFile[], ledger: GuidanceLedger, iteration: number): string[] {
  if (seedReferenceFiles.length === 0) {
    return ["Seed/reference skill guidance:", "No seed/reference skill files are configured."];
  }

  const requestedFiles = requestedSeedReferenceFiles(seedReferenceFiles, ledger);
  return [
    "Guidance ledger:",
    fencedJson(ledger),
    "",
    "Seed/reference skill index (file paths and headings only):",
    formatGuidanceIndex(seedReferenceFiles),
    "",
    "Requested seed/reference files (full contents):",
    requestedFiles.length > 0
      ? formatFileSet(requestedFiles, `research iteration ${iteration} requested seed/reference files`)
      : "None requested yet.",
    "",
    'The index lists what the seed/reference skill covers; it does not show file contents. Only the files under "Requested seed/reference files" are shown in full.',
    `To read another file, add a guidance entry with action "requested" and source "${SEED_REFERENCE_PREFIX}<path from the index>". Its full contents appear in the next iteration's prompt.`,
    "Until then, write the skill from the evals, rubrics, scores, and reference files. Do not guess what an unseen seed/reference file says."
  ];
}

const SEED_REFERENCE_PREFIX = "seed-reference/";

/** Seed files the researcher asked to read: every ledger entry with action "requested" that names an indexed file. */
function requestedSeedReferenceFiles(files: MountedFile[], ledger: GuidanceLedger): MountedFile[] {
  const requested = new Set(
    ledger.entries
      .filter((entry) => entry.action === "requested")
      .map((entry) => entry.source.replace(/^\.\//u, ""))
      .map((source) => (source.startsWith(SEED_REFERENCE_PREFIX) ? source.slice(SEED_REFERENCE_PREFIX.length) : source))
  );
  return files.filter((file) => requested.has(file.path));
}

function formatGuidanceIndex(files: MountedFile[]): string {
  return files.map((file) => `- ${file.path}${formatHeadings(file.contents)}`).join("\n");
}

function formatHeadings(contents: string): string {
  const headings = contents
    .split(/\r?\n/)
    .map((line) => line.match(/^(#{1,6})\s+(.+)$/)?.[2]?.trim())
    .filter((heading): heading is string => Boolean(heading))
    .slice(0, 8);
  return headings.length > 0 ? ` (${headings.join("; ")})` : "";
}

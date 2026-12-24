import * as v from "valibot";

export const ModelProviderSchema = v.picklist(["anthropic"]);

export const ModelConfigSchema = v.object({
  provider: ModelProviderSchema,
  name: v.pipe(v.string(), v.minLength(1))
});

export const RoleModelsSchema = v.object({
  producer: v.optional(ModelConfigSchema),
  judge: v.optional(ModelConfigSchema),
  researcher: v.optional(ModelConfigSchema),
  determinizer: v.optional(ModelConfigSchema)
});

export const RolesConfigSchema = v.object({
  judge: v.pipe(v.string(), v.minLength(1)),
  skill_builder: v.pipe(v.string(), v.minLength(1))
});

export const TrackSchema = v.object({
  id: v.pipe(v.string(), v.minLength(1)),
  eval_type: v.pipe(v.string(), v.minLength(1)),
  role: v.pipe(v.string(), v.minLength(1)),
  target_skill: v.pipe(v.string(), v.minLength(1)),
  requires_description: v.optional(v.boolean(), false)
});

/**
 * A deterministic check that runs on each eval's producer output. `command` is
 * an argument list run without a shell from the project root. Exit code 0
 * passes; any other exit code, or running past `timeout_seconds`, fails.
 * A failed verdict lowers the eval's total score to at most
 * `failed_score_cap` times its maximum score.
 */
export const VerifierConfigSchema = v.object({
  command: v.pipe(v.array(v.pipe(v.string(), v.minLength(1))), v.minLength(1)),
  timeout_seconds: v.optional(v.pipe(v.number(), v.minValue(1), v.maxValue(3600)), 60),
  failed_score_cap: v.optional(v.pipe(v.number(), v.minValue(0), v.maxValue(1)), 0),
  /**
   * Whether a failed verdict copies the end of the command's stderr and stdout
   * into the score, which the research prompt shows to the researcher. Off by
   * default, so a verifier that runs hidden checks does not reveal them: the
   * score then says only how the verifier ended (exit code, timeout, or
   * stopped). `verifier-result.json` keeps the output either way.
   */
  show_output_to_researcher: v.optional(v.boolean(), false)
});

/**
 * Limits for the direct Anthropic client (`skills-autoresearch --model-client
 * anthropic`). The Flue runtime takes its output limit from its own model
 * registry and ignores these.
 */
export const ModelLimitsSchema = v.object({
  max_output_tokens: v.optional(v.pipe(v.number(), v.integer(), v.minValue(1))),
  // A Node timer holds at most 2^31 - 1 milliseconds. A longer delay silently becomes 1 ms.
  request_timeout_seconds: v.optional(v.pipe(v.number(), v.minValue(1), v.maxValue(2_147_483)))
});

export const ProjectConfigSchema = v.object({
  skill_name: v.pipe(v.string(), v.minLength(1)),
  topic_group: v.pipe(v.string(), v.minLength(1)),
  origin_skill: v.optional(v.pipe(v.string(), v.minLength(1))),
  research_start: v.optional(v.picklist(["seed", "empty"])),
  guidance_skill: v.optional(v.pipe(v.string(), v.minLength(1))),
  target_score: v.pipe(v.number(), v.minValue(0), v.maxValue(1)),
  max_iterations: v.pipe(v.number(), v.integer(), v.minValue(1)),
  max_concurrency: v.pipe(v.number(), v.integer(), v.minValue(1)),
  /** How many times each eval is produced and judged per phase, default 1. Scores are compared by their mean across runs. */
  runs_per_eval: v.optional(v.pipe(v.number(), v.integer(), v.minValue(1), v.maxValue(20))),
  /**
   * A fraction of the maximum score, between 0 and 1, default 0. An iteration is accepted when it is ahead of the
   * baseline by this much or more, replaces the best iteration when it is ahead of it by more than this, and an eval
   * must drop by more than this to count as regressed. When the project has test evals, the train score and the test
   * score must each be ahead of the baseline by this much or more.
   */
  noise_margin: v.optional(v.pipe(v.number(), v.minValue(0), v.maxValue(1))),
  budget_usd: v.optional(v.pipe(v.number(), v.minValue(0))),
  model: v.optional(ModelConfigSchema),
  models: v.optional(RoleModelsSchema),
  model_limits: v.optional(ModelLimitsSchema),
  roles: RolesConfigSchema,
  verifier: v.optional(VerifierConfigSchema),
  tracks: v.pipe(v.array(TrackSchema), v.minLength(1))
});

export const ScoreDimensionSchema = v.object({
  id: v.pipe(v.string(), v.minLength(1)),
  label: v.pipe(v.string(), v.minLength(1)),
  max_score: v.pipe(v.number(), v.minValue(0))
});

export const EvalExpectationSchema = v.record(v.string(), v.unknown());

export const EvalCaseSchema = v.object({
  id: v.pipe(v.string(), v.minLength(1)),
  eval_type: v.pipe(v.string(), v.minLength(1)),
  title: v.pipe(v.string(), v.minLength(1)),
  input: v.optional(v.record(v.string(), v.unknown()), {}),
  /**
   * Files under the project's `input/` directory that belong to this eval.
   * When present, the producer for this eval sees only these files and the
   * judge sees them too. When absent, the producer sees all of `input/` and
   * the judge sees none of it, which is how projects worked before this field.
   */
  input_files: v.optional(v.array(v.pipe(v.string(), v.minLength(1)))),
  /**
   * `"test"` holds the eval out of research: the producer and the judge still
   * run it, but the researcher never sees the eval or its scores. Absent or
   * `"train"` is an eval the researcher learns from. A project with no test
   * eval has no split and behaves as it did before this field.
   */
  split: v.optional(v.picklist(["train", "test"])),
  expectations: v.optional(EvalExpectationSchema, {}),
  scoring_dimensions: v.pipe(v.array(ScoreDimensionSchema), v.minLength(1))
});

export const EvalCasesFileSchema = v.object({
  evals: v.pipe(v.array(EvalCaseSchema), v.minLength(1))
});

export const EvalScoreDimensionSchema = v.object({
  id: v.pipe(v.string(), v.minLength(1)),
  score: v.pipe(v.number(), v.minValue(0)),
  max_score: v.pipe(v.number(), v.minValue(0)),
  rationale: v.pipe(v.string(), v.minLength(1))
});

/** The score exactly as a judge submits it. A judge cannot set `verification`. */
export const JudgeScoreSchema = v.object({
  eval_id: v.pipe(v.string(), v.minLength(1)),
  eval_type: v.pipe(v.string(), v.minLength(1)),
  track_id: v.pipe(v.string(), v.minLength(1)),
  total_score: v.pipe(v.number(), v.minValue(0)),
  max_score: v.pipe(v.number(), v.minValue(0)),
  dimensions: v.pipe(v.array(EvalScoreDimensionSchema), v.minLength(1)),
  summary: v.pipe(v.string(), v.minLength(1))
});

/**
 * What the configured verifier decided for this eval, and how it changed the
 * score. `judge_total_score` keeps the judge's own total, which still equals
 * the sum of the dimension scores. After a failed verdict `total_score` is the
 * smaller of that total and `failed_score_cap` times `max_score`.
 */
export const ScoreVerificationSchema = v.object({
  passed: v.boolean(),
  judge_total_score: v.pipe(v.number(), v.minValue(0)),
  failed_score_cap: v.optional(v.pipe(v.number(), v.minValue(0), v.maxValue(1))),
  detail: v.optional(v.string())
});

/** A persisted score: the judge's score, plus the verifier's verdict when a verifier is configured. */
export const EvalScoreSchema = v.object({
  ...JudgeScoreSchema.entries,
  verification: v.optional(ScoreVerificationSchema)
});

export const VerifierOutputFileSchema = v.object({
  path: v.pipe(v.string(), v.minLength(1)),
  sha256: v.pipe(v.string(), v.regex(/^[a-f0-9]{64}$/u))
});

/** The verdict persisted beside an eval's output as `verifier-result.json`. */
export const VerifierResultSchema = v.object({
  eval_id: v.pipe(v.string(), v.minLength(1)),
  command: v.pipe(v.array(v.pipe(v.string(), v.minLength(1))), v.minLength(1)),
  passed: v.boolean(),
  exit_code: v.nullable(v.number()),
  timed_out: v.boolean(),
  stdout: v.string(),
  stderr: v.string(),
  output_files: v.array(VerifierOutputFileSchema)
});

export const OutputFileSchema = v.object({
  path: v.pipe(v.string(), v.minLength(1)),
  contents: v.string()
});

export const ModelProduceResponseSchema = v.object({
  output_files: v.pipe(v.array(OutputFileSchema), v.minLength(1))
});

export const SkillMetadataSchema = v.object({
  skillPath: v.pipe(v.string(), v.minLength(1)),
  description: v.pipe(v.string(), v.minLength(1)),
  contentHash: v.pipe(v.string(), v.minLength(1)),
  constructionNotes: v.optional(v.string(), ""),
  changelog: v.optional(v.array(v.string()), [])
});

export const SkillFileChangeSchema = v.object({
  path: v.pipe(v.string(), v.minLength(1)),
  contents: v.string()
});

export const ResourcePlacementSchema = v.picklist(["skill", "reference", "script", "asset"]);

export const ResourceDecisionSchema = v.object({
  path: v.pipe(v.string(), v.minLength(1)),
  placement: ResourcePlacementSchema,
  reason: v.pipe(v.string(), v.minLength(1))
});

export const GuidanceLedgerEntrySchema = v.object({
  iteration: v.pipe(v.number(), v.integer(), v.minValue(1)),
  source: v.pipe(v.string(), v.minLength(1)),
  action: v.picklist(["used", "deferred", "ignored", "requested"]),
  reason: v.pipe(v.string(), v.minLength(1)),
  section: v.optional(v.pipe(v.string(), v.minLength(1))),
  appliedTo: v.optional(v.pipe(v.string(), v.minLength(1)))
});

export const GuidanceLedgerSchema = v.object({
  entries: v.optional(v.array(GuidanceLedgerEntrySchema), [])
});

export const SkillResearchPatchSchema = v.object({
  summary: v.pipe(v.string(), v.minLength(1)),
  guidance: v.optional(v.array(v.omit(GuidanceLedgerEntrySchema, ["iteration"])), []),
  resource_decisions: v.optional(v.array(ResourceDecisionSchema), []),
  changes: v.pipe(v.array(SkillFileChangeSchema), v.minLength(1))
});

export type ModelProvider = v.InferOutput<typeof ModelProviderSchema>;
export type ModelConfig = v.InferOutput<typeof ModelConfigSchema>;
export type RoleModels = v.InferOutput<typeof RoleModelsSchema>;
export type ProjectConfig = v.InferOutput<typeof ProjectConfigSchema>;
export type Track = v.InferOutput<typeof TrackSchema>;
export type EvalCase = v.InferOutput<typeof EvalCaseSchema>;
export type EvalCasesFile = v.InferOutput<typeof EvalCasesFileSchema>;
export type ScoreDimension = v.InferOutput<typeof ScoreDimensionSchema>;
export type EvalScore = v.InferOutput<typeof EvalScoreSchema>;
export type VerifierConfig = v.InferOutput<typeof VerifierConfigSchema>;
export type VerifierResult = v.InferOutput<typeof VerifierResultSchema>;
export type OutputFile = v.InferOutput<typeof OutputFileSchema>;
export type ModelProduceResponse = v.InferOutput<typeof ModelProduceResponseSchema>;
export type SkillMetadata = v.InferOutput<typeof SkillMetadataSchema>;
export type SkillFileChange = v.InferOutput<typeof SkillFileChangeSchema>;
export type ResourcePlacement = v.InferOutput<typeof ResourcePlacementSchema>;
export type ResourceDecision = v.InferOutput<typeof ResourceDecisionSchema>;
export type GuidanceLedgerEntry = v.InferOutput<typeof GuidanceLedgerEntrySchema>;
export type GuidanceLedger = v.InferOutput<typeof GuidanceLedgerSchema>;
export type SkillResearchPatch = v.InferOutput<typeof SkillResearchPatchSchema>;

export function parseWithSchema<TSchema extends v.BaseSchema<unknown, unknown, v.BaseIssue<unknown>>>(
  schema: TSchema,
  value: unknown,
  label: string
): v.InferOutput<TSchema> {
  const result = v.safeParse(schema, value);
  if (result.success) {
    return result.output;
  }

  const details = result.issues.map((issue) => `${issue.path?.map((p) => p.key).join(".") || label}: ${issue.message}`);
  throw new Error(`Invalid ${label}: ${details.join("; ")}`);
}

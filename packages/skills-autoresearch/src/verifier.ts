import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join, normalize, sep } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { resolveContainedPath } from "./contained-path.js";
import { VERIFIER_RESULT_FILE } from "./project-layout.js";
import { inspectProducerArtifact } from "./resume.js";
import { verifiedTotalScore } from "./score.js";
import {
  EvalScore,
  OutputFile,
  VerifierConfig,
  VerifierResult,
  VerifierResultSchema,
  parseWithSchema
} from "./schemas.js";

export interface VerifyEvalOptions {
  verifier: VerifierConfig | undefined;
  projectRoot: string;
  evalId: string;
  /** The eval's own output directory, which holds the producer transcript and output files. */
  evalOutputDir: string;
  /**
   * `run` (the default) runs the verifier when no verdict is persisted yet.
   * `reuse-only` never starts a process: resume uses it to check a persisted
   * score, where a missing verdict means the artifacts are inconsistent.
   */
  mode?: "run" | "reuse-only";
}

/** How much verifier output is kept in `verifier-result.json`, per stream. */
const MAX_PERSISTED_OUTPUT_CHARS = 4_000;
/** How much verifier output is copied into the score when `show_output_to_researcher` is on. */
const MAX_SCORE_DETAIL_CHARS = 2_000;
const MAX_VERIFIER_OUTPUT_BYTES = 1024 * 1024;
const PHASE_WORKSPACES_DIRECTORY = ".phase-workspaces";
const VERIFIER_WORKSPACE = "verifier";
/** The harness's own model credential. The verifier's output is persisted, and can be shown to the researcher. */
const WITHHELD_ENVIRONMENT_VARIABLES = ["ANTHROPIC_API_KEY"];

/**
 * Applies the project's verifier to a judge score. Without a configured
 * verifier the score is returned unchanged. With one, the persisted verdict is
 * reused when it still matches the producer output, otherwise the verifier
 * runs, and the returned score records the verdict and carries the capped total.
 */
export async function applyVerifier(options: VerifyEvalOptions, judgeScore: EvalScore): Promise<EvalScore> {
  if (!options.verifier) {
    return judgeScore;
  }
  const result = await loadOrRunVerifier(options, options.verifier);
  const verification = {
    passed: result.passed,
    judge_total_score: judgeScore.total_score,
    ...(result.passed
      ? {}
      : {
          failed_score_cap: options.verifier.failed_score_cap,
          detail: describeFailure(result, options.verifier.show_output_to_researcher)
        })
  };
  return {
    ...judgeScore,
    total_score: verifiedTotalScore(judgeScore.total_score, judgeScore.max_score, verification),
    verification
  };
}

async function loadOrRunVerifier(options: VerifyEvalOptions, verifier: VerifierConfig): Promise<VerifierResult> {
  const subject = `eval "${options.evalId}"`;
  const producer = await inspectProducerArtifact(options.evalOutputDir, options.evalId);
  if (producer.status !== "complete") {
    const reason = producer.status === "absent" ? "no producer transcript was found" : producer.reason;
    throw new Error(
      `Cannot verify ${subject}: the verifier runs on producer output files, but ${reason} in ${options.evalOutputDir}`
    );
  }
  const outputFiles = producer.value.outputFiles;
  assertNoReservedOutputPaths(outputFiles, subject);
  const fingerprints = fingerprintOutputFiles(outputFiles);
  const resultPath = join(options.evalOutputDir, VERIFIER_RESULT_FILE);

  const persisted = await readPersistedResult(resultPath);
  if (persisted) {
    if (persisted.eval_id !== options.evalId) {
      throw new Error(
        `Invalid verifier result ${resultPath}: records eval "${persisted.eval_id}", expected ${subject}`
      );
    }
    if (!isDeepStrictEqual(persisted.command, verifier.command)) {
      throw new Error(`Invalid verifier result ${resultPath}: it was produced by a different verifier command`);
    }
    if (!isDeepStrictEqual(persisted.output_files, fingerprints)) {
      throw new Error(`Invalid verifier result ${resultPath}: it does not match the current producer output files`);
    }
    return persisted;
  }
  if (options.mode === "reuse-only") {
    throw new Error(`Cannot verify ${subject}: a verifier is configured, but ${resultPath} is missing`);
  }

  const verifierOutputDir = join(options.evalOutputDir, PHASE_WORKSPACES_DIRECTORY, VERIFIER_WORKSPACE, "output");
  await rm(dirname(verifierOutputDir), { recursive: true, force: true });
  await mkdir(verifierOutputDir, { recursive: true });
  for (const file of outputFiles) {
    const destination = resolveContainedPath(verifierOutputDir, file.path, {
      absolute: (value) => `Verifier output path must be relative: ${value}`,
      outside: (value) => `Verifier output path escapes its directory: ${value}`
    });
    await mkdir(dirname(destination), { recursive: true });
    await writeFile(destination, file.contents, "utf8");
  }

  const execution = await executeVerifier(verifier, options, verifierOutputDir);
  const result: VerifierResult = {
    eval_id: options.evalId,
    command: verifier.command,
    passed: execution.passed,
    exit_code: execution.exitCode,
    timed_out: execution.timedOut,
    stdout: tail(execution.stdout, MAX_PERSISTED_OUTPUT_CHARS),
    stderr: tail(execution.stderr, MAX_PERSISTED_OUTPUT_CHARS),
    output_files: fingerprints
  };
  await writeFile(resultPath, `${JSON.stringify(result, null, 2)}\n`, { flag: "wx" });
  return result;
}

/**
 * The verdict file and the verifier's workspace live in the eval's output
 * directory, beside the producer's files. A producer file at either path would
 * be read as a verdict or deleted with the workspace, so it is refused by name.
 */
function assertNoReservedOutputPaths(outputFiles: OutputFile[], subject: string): void {
  for (const file of outputFiles) {
    const [first, ...rest] = normalize(file.path).split(sep);
    if ((first === VERIFIER_RESULT_FILE && rest.length === 0) || first === PHASE_WORKSPACES_DIRECTORY) {
      throw new Error(
        `Cannot verify ${subject}: producer output file "${file.path}" uses a path the harness reserves ` +
          `(${VERIFIER_RESULT_FILE} and ${PHASE_WORKSPACES_DIRECTORY}/).`
      );
    }
  }
}

async function readPersistedResult(resultPath: string): Promise<VerifierResult | undefined> {
  let contents: string;
  try {
    contents = await readFile(resultPath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  try {
    return parseWithSchema(VerifierResultSchema, JSON.parse(contents), resultPath);
  } catch (error) {
    throw new Error(`Invalid verifier result ${resultPath}: ${(error as Error).message}`, { cause: error });
  }
}

interface VerifierExecution {
  passed: boolean;
  exitCode: number | null;
  timedOut: boolean;
  stdout: string;
  stderr: string;
}

function executeVerifier(
  verifier: VerifierConfig,
  options: VerifyEvalOptions,
  verifierOutputDir: string
): Promise<VerifierExecution> {
  const [executable, ...args] = verifier.command;
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    AUTORESEARCH_OUTPUT_DIR: verifierOutputDir,
    AUTORESEARCH_EVAL_ID: options.evalId,
    AUTORESEARCH_PROJECT_ROOT: options.projectRoot
  };
  for (const name of WITHHELD_ENVIRONMENT_VARIABLES) {
    delete env[name];
  }

  return new Promise((resolveExecution, reject) => {
    execFile(
      executable,
      args,
      {
        cwd: options.projectRoot,
        env,
        timeout: verifier.timeout_seconds * 1000,
        // SIGKILL cannot be caught. With the default SIGTERM, a verifier that ignores the signal
        // would hang the run, and one that exits 0 on the signal would be recorded as passed.
        killSignal: "SIGKILL",
        maxBuffer: MAX_VERIFIER_OUTPUT_BYTES,
        shell: false,
        encoding: "utf8"
      },
      (error, stdout, stderr) => {
        if (!error) {
          resolveExecution({ passed: true, exitCode: 0, timedOut: false, stdout, stderr });
          return;
        }
        // A numeric code is the verifier's own exit code: a verdict. A string code means the
        // process never ran properly (for example ENOENT), which is a configuration error.
        if (typeof error.code === "number") {
          resolveExecution({ passed: false, exitCode: error.code, timedOut: false, stdout, stderr });
          return;
        }
        if (error.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") {
          const note = `Verifier wrote more than ${MAX_VERIFIER_OUTPUT_BYTES} bytes of output and was stopped.`;
          resolveExecution({ passed: false, exitCode: null, timedOut: false, stdout, stderr: `${stderr}\n${note}` });
          return;
        }
        if (error.killed) {
          resolveExecution({ passed: false, exitCode: null, timedOut: true, stdout, stderr });
          return;
        }
        reject(
          new Error(
            `Verifier command could not run for eval "${options.evalId}" (${verifier.command.join(" ")}): ${error.message}`,
            { cause: error }
          )
        );
      }
    );
  });
}

function fingerprintOutputFiles(outputFiles: OutputFile[]): VerifierResult["output_files"] {
  return outputFiles
    .map((file) => ({ path: file.path, sha256: createHash("sha256").update(file.contents, "utf8").digest("hex") }))
    .sort((left, right) => left.path.localeCompare(right.path));
}

/**
 * The text a failed verdict puts in the score. Every reader of a score sees it,
 * and the researcher is one of them: the research prompt and the score files in
 * the research workspace both carry the score. So the command's output is added
 * only when the project opted in; otherwise this says how the verifier ended and
 * nothing the command printed.
 */
function describeFailure(result: VerifierResult, includeOutput: boolean): string {
  const reason = result.timed_out
    ? "Verifier timed out."
    : result.exit_code === null
      ? "Verifier was stopped before it exited."
      : `Verifier exited with code ${result.exit_code}.`;
  if (!includeOutput) {
    return reason;
  }
  const output = [result.stderr.trim(), result.stdout.trim()].filter(Boolean).join("\n");
  return output ? `${reason}\n${tail(output, MAX_SCORE_DETAIL_CHARS)}` : reason;
}

/**
 * Whether a score's `verification.detail` holds text the verifier command
 * printed. `describeFailure` writes one line saying how the verifier ended,
 * and adds the command's output after a line break only when the project
 * shows it.
 */
export function detailCarriesVerifierOutput(detail: string | undefined): boolean {
  return detail !== undefined && detail.includes("\n");
}

/**
 * Whether a "/"-separated path lies in an eval's verifier workspace. The
 * verifier command runs there and the directory is kept, so it can hold files
 * the command wrote, such as a hidden test it copied beside the output.
 */
export function isInVerifierWorkspace(path: string): boolean {
  const segments = path.split("/");
  return segments.some(
    (segment, index) => segment === PHASE_WORKSPACES_DIRECTORY && segments[index + 1] === VERIFIER_WORKSPACE
  );
}

function tail(text: string, maxChars: number): string {
  return text.length <= maxChars ? text : `[earlier output truncated]\n${text.slice(-maxChars)}`;
}

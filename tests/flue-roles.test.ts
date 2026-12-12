import { cp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { loadAvailableFlueRoles, loadRoleInstructions } from "../packages/skills-autoresearch/src/flue-roles.js";
import {
  buildJudgeModelRequest,
  buildProduceModelRequest,
  buildResearchModelRequest
} from "../packages/skills-autoresearch/src/model-agent.js";
import { aggregateScores } from "../packages/skills-autoresearch/src/aggregate.js";
import { loadProject } from "../packages/skills-autoresearch/src/project.js";
import { EvalAgent, runEval } from "../packages/skills-autoresearch/src/runner.js";
import { score, syntheticConfig, syntheticEvals, tempProject, writeFixture } from "./helpers.js";

test("discovers sorted unique roles from roles and .flue/roles", async () => {
  const root = await tempProject();
  const rolesDir = join(root, "roles");
  const flueRolesDir = join(root, ".flue", "roles");
  await mkdir(rolesDir, { recursive: true });
  await mkdir(flueRolesDir, { recursive: true });
  await Promise.all([
    writeFile(join(rolesDir, "zebra.md"), "Role"),
    writeFile(join(rolesDir, "shared.md"), "Role"),
    writeFile(join(rolesDir, "ignored.txt"), "Not a role"),
    writeFile(join(flueRolesDir, "alpha.md"), "Role"),
    writeFile(join(flueRolesDir, "shared.md"), "Role")
  ]);

  await expect(loadAvailableFlueRoles(root)).resolves.toEqual(["alpha", "shared", "zebra"]);
});

test("the smoke fixture's role file text reaches the producer, judge, and researcher prompts", async () => {
  const root = join(await tempProject(), "release-notes-alpha");
  await cp(join("fixtures", "projects", "release-notes-alpha"), root, { recursive: true });
  const project = await loadProject(root);
  const evalCase = project.evals.evals[0];

  let producePrompt = "";
  let judgePrompt = "";
  const agent: EvalAgent = {
    async run(request) {
      producePrompt = (await buildProduceModelRequest(request)).prompt;
      judgePrompt = (await buildJudgeModelRequest(request, [{ path: "RESULT.md", contents: "Summary\n" }])).prompt;
      return score(evalCase.id, evalCase.eval_type, request.track.id, 1);
    }
  };
  await runEval(
    {
      config: project.config,
      projectRoot: project.root,
      roleInstructions: project.roleInstructions,
      evalCase,
      baseline: true,
      outputRoot: join(root, "out")
    },
    agent
  );
  const baselineScores = [score(evalCase.id, evalCase.eval_type, "summarise", 0.6)];
  const research = await buildResearchModelRequest({
    project,
    iteration: 1,
    previousSkillDir: join(root, "seed-skill"),
    candidateSkillDir: join(root, "workspace", "iterations", "1", "skill"),
    baselineScores,
    previousScores: baselineScores,
    previousAggregate: aggregateScores(project.config, baselineScores)
  });

  expect(producePrompt).toContain("Producer role instructions (from the project's role file):");
  expect(producePrompt).toContain("<!-- role-file-marker: release-notes-alpha/task-producer -->");
  expect(producePrompt).toContain("You produce concrete output files for the current eval task.");
  expect(producePrompt).not.toContain("role-file-marker: release-notes-alpha/eval-judge");
  expect(producePrompt).not.toContain("description: Produces eval output files");

  expect(judgePrompt).toContain("<!-- role-file-marker: release-notes-alpha/eval-judge -->");
  expect(judgePrompt).not.toContain("role-file-marker: release-notes-alpha/task-producer");

  expect(research.prompt).toContain("Skill builder role instructions (from the project's role file):");
  expect(research.prompt).toContain("<!-- role-file-marker: release-notes-alpha/skill-builder -->");
});

test("role instructions drop front matter, prefer roles/ over .flue/roles/, and skip unconfigured or empty files", async () => {
  const root = await tempProject();
  await writeFixture(root, syntheticConfig, syntheticEvals);
  await mkdir(join(root, ".flue", "roles"), { recursive: true });
  await writeFile(join(root, "roles", "eval-judge.md"), "---\nname: eval-judge\n---\n\nJudge strictly.\n");
  await writeFile(join(root, ".flue", "roles", "eval-judge.md"), "Shadowed judge text.\n");
  await writeFile(join(root, "roles", "skill-builder.md"), "---\nname: skill-builder\n---\n");
  await writeFile(join(root, "roles", "task-producer.md"), "Produce the file.\n");
  await writeFile(join(root, "roles", "unused.md"), "Never configured.\n");

  await expect(loadRoleInstructions(root, syntheticConfig)).resolves.toEqual({
    "eval-judge": "Judge strictly.",
    "task-producer": "Produce the file."
  });
});

test("role instructions refuse an oversized or linked role file", async () => {
  const oversized = await tempProject();
  await writeFixture(oversized, syntheticConfig, syntheticEvals);
  await writeFile(join(oversized, "roles", "eval-judge.md"), "x".repeat(64 * 1024 + 1));
  await expect(loadRoleInstructions(oversized, syntheticConfig)).rejects.toThrow(
    /Role file exceeds the 64 KiB limit or is not a regular file/
  );

  const linked = await tempProject();
  await writeFixture(linked, syntheticConfig, syntheticEvals);
  await writeFile(join(linked, "outside.md"), "Outside text.\n");
  await rm(join(linked, "roles", "eval-judge.md"));
  await symlink(join(linked, "outside.md"), join(linked, "roles", "eval-judge.md"));
  const instructions = await loadRoleInstructions(linked, syntheticConfig);
  expect(instructions).not.toHaveProperty("eval-judge");
  expect(JSON.stringify(instructions)).not.toContain("Outside text.");
});

test("an empty role file in roles/ still wins over .flue/roles/, and a role may share a name with an Object member", async () => {
  const root = await tempProject();
  const config = { ...syntheticConfig, roles: { ...syntheticConfig.roles, judge: "constructor" } };
  await writeFixture(root, config, syntheticEvals);
  await mkdir(join(root, ".flue", "roles"), { recursive: true });
  await writeFile(join(root, "roles", "task-producer.md"), "---\nname: task-producer\n---\n");
  await writeFile(join(root, ".flue", "roles", "task-producer.md"), "Shadowed producer text.\n");
  await writeFile(join(root, "roles", "constructor.md"), "Judge strictly.\n");

  const instructions = await loadRoleInstructions(root, config);

  expect(instructions["task-producer"]).toBeUndefined();
  expect(instructions.constructor).toBe("Judge strictly.");
  expect(instructions.toString).toBeUndefined();
});

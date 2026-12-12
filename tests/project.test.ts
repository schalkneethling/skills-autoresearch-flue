import { mkdir, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { validateConfiguredFlueRoles } from "../packages/skills-autoresearch/src/flue-roles.js";
import { loadProject, trackForEval } from "../packages/skills-autoresearch/src/project.js";
import { resolveModel } from "../packages/skills-autoresearch/src/model.js";
import { resolveDeterminizerModel } from "../packages/skills-autoresearch/src/determinization/run.js";
import {
  securityConfig,
  securityEvals,
  syntheticConfig,
  syntheticEvals,
  tempProject,
  writeFixture
} from "./helpers.js";

test("loads security and synthetic project fixtures without domain branches", async () => {
  const securityRoot = await tempProject();
  const syntheticRoot = await tempProject();
  await writeFixture(securityRoot, securityConfig, securityEvals);
  await writeFixture(syntheticRoot, syntheticConfig, syntheticEvals);

  const security = await loadProject(securityRoot);
  const synthetic = await loadProject(syntheticRoot);

  expect(trackForEval(security.config, "secure-author").target_skill).toBe("secure-authoring");
  expect(trackForEval(synthetic.config, "summarise-changelog").role).toBe("task-producer");
});

test("resolves default model and rejects unsupported providers", async () => {
  const root = await tempProject();
  await writeFixture(root, syntheticConfig, syntheticEvals);
  const project = await loadProject(root);

  expect(resolveModel(project.config)).toEqual({
    provider: "anthropic",
    name: "claude-sonnet-4-6"
  });
  expect(resolveModel(project.config, { name: "claude-opus-4-6" }).name).toBe("claude-opus-4-6");
  expect(() => resolveModel(project.config, { provider: "openai" })).toThrow(/Unsupported model provider/);
});

test("resolves the determinizer model before researcher and default fallbacks", () => {
  expect(
    resolveDeterminizerModel({
      ...syntheticConfig,
      models: {
        researcher: { provider: "anthropic", name: "researcher-model" },
        determinizer: { provider: "anthropic", name: "determinizer-model" }
      }
    })
  ).toEqual({ provider: "anthropic", name: "determinizer-model" });
  expect(
    resolveDeterminizerModel({
      ...syntheticConfig,
      models: { researcher: { provider: "anthropic", name: "researcher-model" } }
    })
  ).toEqual({ provider: "anthropic", name: "researcher-model" });
});

test("requires judge and skill builder role keys", async () => {
  const root = await tempProject();
  await writeFixture(
    root,
    {
      ...syntheticConfig,
      roles: {}
    },
    syntheticEvals
  );

  await expect(loadProject(root)).rejects.toThrow(/roles\.judge/);

  expect(() =>
    validateConfiguredFlueRoles(
      {
        ...syntheticConfig,
        roles: {} as typeof syntheticConfig.roles
      },
      ["eval-judge", "skill-builder", "task-producer"]
    )
  ).toThrow(/missing required fields: roles\.judge, roles\.skill_builder/);
});

function evalsWithInputFiles(inputFiles: string[]) {
  return { evals: [{ ...syntheticEvals.evals[0], input_files: inputFiles }] };
}

test("loadProject accepts declared input files that exist under input/", async () => {
  const root = await tempProject();
  await writeFixture(root, syntheticConfig, evalsWithInputFiles(["notes-001/CHANGELOG.md"]));
  await mkdir(join(root, "input", "notes-001"), { recursive: true });
  await writeFile(join(root, "input", "notes-001", "CHANGELOG.md"), "Added parser\n");

  const project = await loadProject(root);

  expect(project.evals.evals[0].input_files).toEqual(["notes-001/CHANGELOG.md"]);
});

test("loadProject rejects missing, escaping, duplicate, and linked input files before any model call", async () => {
  const missing = await tempProject();
  await writeFixture(missing, syntheticConfig, evalsWithInputFiles(["absent.md"]));
  await expect(loadProject(missing)).rejects.toThrow(
    'Eval "notes-001" declares an input file that does not exist: input/absent.md'
  );

  const escaping = await tempProject();
  await writeFixture(escaping, syntheticConfig, evalsWithInputFiles(["../config.json"]));
  await expect(loadProject(escaping)).rejects.toThrow('Eval "notes-001" input_files entry escapes input/');

  const duplicate = await tempProject();
  await writeFixture(duplicate, syntheticConfig, evalsWithInputFiles(["a.md", "./a.md"]));
  await writeFile(join(duplicate, "input", "a.md"), "A\n");
  await expect(loadProject(duplicate)).rejects.toThrow('Eval "notes-001" lists the input file more than once');

  const linked = await tempProject();
  await writeFixture(linked, syntheticConfig, evalsWithInputFiles(["link.md"]));
  await symlink(join(linked, "config.json"), join(linked, "input", "link.md"));
  await expect(loadProject(linked)).rejects.toThrow(/symlink/);

  const directory = await tempProject();
  await writeFixture(directory, syntheticConfig, evalsWithInputFiles(["nested"]));
  await mkdir(join(directory, "input", "nested"));
  await expect(loadProject(directory)).rejects.toThrow("is not a regular file: input/nested");
});

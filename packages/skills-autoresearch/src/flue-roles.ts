import { readdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { readBoundedRegularFile } from "./bounded-file.js";
import { ProjectConfig } from "./schemas.js";

export interface RoleReference {
  field: string;
  role: string;
}

async function readRoleDirectory(path: string): Promise<string[]> {
  try {
    const entries = await readdir(path, { withFileTypes: true });
    return entries
      .filter((entry) => entry.isFile() && entry.name.endsWith(".md"))
      .map((entry) => entry.name.slice(0, -".md".length));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return [];
    }
    throw error;
  }
}

/** Directories searched for role files, relative to the project root. The first match for a role wins. */
const ROLE_DIRECTORIES = [["roles"], [".flue", "roles"]] as const;
const MAX_ROLE_FILE_BYTES = 64 * 1024;

/** Role label to the instruction text of its role file. A label with an empty file body is absent. */
export type RoleInstructions = Record<string, string>;

/**
 * Reads the Markdown body of each role file that the config refers to. The
 * text goes into the matching role's prompt. YAML front matter is dropped: it
 * holds metadata such as a name and description, not instructions.
 *
 * Only files found by listing the role directories are read, so a role label
 * in config.json can never be used to build a path outside them.
 */
export async function loadRoleInstructions(rootPath: string, config: ProjectConfig): Promise<RoleInstructions> {
  const root = resolve(rootPath);
  const wanted = new Set(configuredFlueRoleReferences(config).map((reference) => reference.role));
  // No prototype: a role may be named "constructor" or "toString", and a lookup must not find Object's own members.
  const instructions: RoleInstructions = Object.create(null) as RoleInstructions;
  // Tracked apart from `instructions`: an empty file in roles/ still wins over a file in .flue/roles/.
  const found = new Set<string>();
  for (const segments of ROLE_DIRECTORIES) {
    const directory = join(root, ...segments);
    for (const role of await readRoleDirectory(directory)) {
      if (!wanted.has(role) || found.has(role)) {
        continue;
      }
      found.add(role);
      const path = join(directory, `${role}.md`);
      const contents = await readBoundedRegularFile(path, MAX_ROLE_FILE_BYTES, "Role file", "64 KiB");
      const body = stripFrontMatter(contents.toString("utf8")).trim();
      if (body.length > 0) {
        instructions[role] = body;
      }
    }
  }
  return instructions;
}

function stripFrontMatter(contents: string): string {
  const match = /^---\r?\n[\s\S]*?\r?\n---[ \t]*(?:\r?\n|$)/u.exec(contents);
  return match ? contents.slice(match[0].length) : contents;
}

export async function loadAvailableFlueRoles(rootPath = process.cwd()): Promise<string[]> {
  const root = resolve(rootPath);
  const roles = await Promise.all(ROLE_DIRECTORIES.map((segments) => readRoleDirectory(join(root, ...segments))));
  return [...new Set(roles.flat())].sort();
}

function missingRequiredProjectRoleFields(config: ProjectConfig): string[] {
  const roles = config.roles as Partial<Record<"judge" | "skill_builder", unknown>>;
  return [
    ["roles.judge", roles.judge],
    ["roles.skill_builder", roles.skill_builder]
  ]
    .filter(([, role]) => typeof role !== "string" || role.length === 0)
    .map(([field]) => field as string);
}

export function configuredFlueRoleReferences(config: ProjectConfig): RoleReference[] {
  return [
    { field: "roles.judge", role: config.roles.judge },
    { field: "roles.skill_builder", role: config.roles.skill_builder },
    ...config.tracks.map((track, index) => ({
      field: `tracks[${index}].role`,
      role: track.role
    }))
  ];
}

export function validateConfiguredFlueRoles(config: ProjectConfig, availableRoles: string[]): void {
  const missingRequiredFields = missingRequiredProjectRoleFields(config);
  if (missingRequiredFields.length > 0) {
    throw new Error(`Configured Flue roles are missing required fields: ${missingRequiredFields.join(", ")}`);
  }

  const available = new Set(availableRoles);
  const missing = configuredFlueRoleReferences(config).filter((reference) => !available.has(reference.role));

  if (missing.length === 0) {
    return;
  }

  const byRole = new Map<string, string[]>();
  for (const reference of missing) {
    byRole.set(reference.role, [...(byRole.get(reference.role) ?? []), reference.field]);
  }

  const missingLines = [...byRole.entries()].map(([role, fields]) => `- ${role}: ${fields.join(", ")}`);
  const availableLine = availableRoles.length > 0 ? availableRoles.join(", ") : "(none)";
  throw new Error(
    [
      "Configured Flue roles are not registered.",
      "Missing roles:",
      ...missingLines,
      `Available roles: ${availableLine}`,
      "Define each role as a Markdown file in roles/ or .flue/roles/ under the project root."
    ].join("\n")
  );
}

import { cp, readdir, realpath } from "node:fs/promises";
import { join } from "node:path";

/**
 * Rejects a skill that contains a symbolic link. A snapshot is the record of
 * what was scored, and a copied link still points at its target: editing the
 * target later would change the record. Copying the target instead could pull
 * files from outside the skill directory into the producer prompt, so a link
 * is refused in the same way the harness refuses links in other artifact paths.
 *
 * The skill directory itself may be a link, because skills are often installed
 * that way. It is resolved first and its real contents are checked.
 */
export async function assertNoSymlinksInSkill(skillDir: string): Promise<void> {
  const pending = [await realpath(skillDir)];
  for (let dir = pending.pop(); dir !== undefined; dir = pending.pop()) {
    // Not `recursive: true`: a recursive listing walks into linked directories.
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isSymbolicLink()) {
        throw new Error(
          `Skill directory must not contain a symlink: ${path}. Replace the link with a copy of the file or directory it points to.`
        );
      }
      if (entry.isDirectory()) pending.push(path);
    }
  }
}

export async function copySkillSnapshot(from: string, to: string): Promise<void> {
  await assertNoSymlinksInSkill(from);
  await cp(await realpath(from), to, {
    recursive: true,
    errorOnExist: true,
    force: false
  });
}

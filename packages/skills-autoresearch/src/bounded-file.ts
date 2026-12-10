import { constants } from "node:fs";
import { lstat, open, type FileHandle } from "node:fs/promises";

type FileMetadata = Awaited<ReturnType<FileHandle["stat"]>>;

export async function readBoundedFileHandle(
  handle: Pick<FileHandle, "read" | "stat">,
  openedMetadata: FileMetadata,
  limit: number,
  errors: { changed: () => Error; oversized: () => Error }
): Promise<Buffer> {
  const buffer = Buffer.alloc(limit + 1);
  let offset = 0;
  while (offset < buffer.length) {
    const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, offset);
    if (bytesRead === 0) break;
    offset += bytesRead;
  }
  if (offset > limit) throw errors.oversized();
  const finalMetadata = await handle.stat();
  if (
    !finalMetadata.isFile() ||
    finalMetadata.dev !== openedMetadata.dev ||
    finalMetadata.ino !== openedMetadata.ino ||
    finalMetadata.size !== openedMetadata.size ||
    finalMetadata.size > limit
  ) {
    throw errors.changed();
  }
  return buffer.subarray(0, offset);
}

/**
 * Reads a regular file of at most `limit` bytes through one descriptor. The
 * size is checked before any content is read, a symbolic link is refused, and
 * the file must still be the same file after the read. `subject` and
 * `limitLabel` word the error, for example "Mounted file" and "1 MiB".
 */
export async function readBoundedRegularFile(
  path: string,
  limit: number,
  subject: string,
  limitLabel: string
): Promise<Buffer> {
  const metadata = await lstat(path);
  if (!metadata.isFile() || metadata.isSymbolicLink() || metadata.size > limit) {
    throw new Error(`${subject} exceeds the ${limitLabel} limit or is not a regular file: ${path}`);
  }
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const openedMetadata = await handle.stat();
    if (!openedMetadata.isFile() || openedMetadata.dev !== metadata.dev || openedMetadata.ino !== metadata.ino) {
      throw new Error(`${subject} changed while opening or is not a regular file: ${path}`);
    }
    return await readBoundedFileHandle(handle, openedMetadata, limit, {
      changed: () => new Error(`${subject} changed while reading or exceeds the ${limitLabel} limit: ${path}`),
      oversized: () => new Error(`${subject} exceeds the ${limitLabel} limit: ${path}`)
    });
  } finally {
    await handle.close();
  }
}

import fs from "node:fs/promises";
import { constants as fsConstants } from "node:fs";
import path from "node:path";
import { randomBytes } from "node:crypto";
import sharp from "sharp";
import { config } from "./config.js";
import { openConfined } from "./artifacts.js";
import { assertInsideRoot } from "./workspace.js";

/**
 * Input images for codex_generate_image: photos Codex should edit rather than
 * draw from scratch. Codex can only read its own workspace, so each input is
 * read here, checked, and copied into `inputs/` of the job's workspace before
 * the run starts.
 *
 * An input is one string:
 * - `data:image/<type>;base64,<data>`: an upload.
 * - a path relative to the workspace root (or absolute inside it): a file
 *   already in a workspace, such as an earlier generated image.
 * - any other absolute path: a file on this computer, accepted only inside a
 *   folder the owner listed in CODEX_INPUT_IMAGE_DIRS. Off when unset.
 */

export const MAX_INPUT_IMAGES = 4;

export class InputImageError extends Error {}

export interface InputImage {
  /** Workspace-relative name chosen by the server, e.g. `inputs/1a2b3c4d-1.jpg`. */
  name: string;
  bytes: Buffer;
}

/** Formats Codex's image tool takes as input. Decided by decoding, never by extension. */
const EXTENSIONS: Record<string, string> = { png: "png", jpeg: "jpg", webp: "webp", gif: "gif" };

const DATA_URL = /^data:image\/[a-z0-9.+-]+;base64,/i;

/**
 * Read and check every input. Runs in the calling request, before a job
 * exists, so a bad input fails the call instead of becoming a failed job.
 * One bad input fails the whole call: silently dropping a photo would make
 * Codex edit the wrong thing or draw from nothing.
 */
export async function loadInputImages(specs: string[] | undefined): Promise<InputImage[]> {
  if (!specs?.length) return [];
  if (specs.length > MAX_INPUT_IMAGES) {
    throw new InputImageError(`At most ${MAX_INPUT_IMAGES} input images are accepted.`);
  }
  const batch = randomBytes(4).toString("hex");
  const images: InputImage[] = [];
  for (const [i, spec] of specs.entries()) {
    const label = `input_images[${i}]`;
    const bytes = await readInput(spec, label);
    const ext = await detectImage(bytes, label);
    // Server-chosen names: a caller's filename never reaches the filesystem.
    images.push({ name: `inputs/${batch}-${i + 1}.${ext}`, bytes });
  }
  return images;
}

async function readInput(spec: string, label: string): Promise<Buffer> {
  const limit = config.maxInputImageBytes;
  if (DATA_URL.test(spec)) {
    const data = spec.slice(spec.indexOf(",") + 1);
    // Check the encoded length before decoding, so an oversized upload is
    // refused without allocating it.
    if (data.length > Math.ceil(limit / 3) * 4) throw tooLarge(label, limit);
    if (!/^[A-Za-z0-9+/]*={0,2}$/.test(data)) {
      throw new InputImageError(`${label} is not valid base64.`);
    }
    const bytes = Buffer.from(data, "base64");
    if (bytes.length === 0) throw new InputImageError(`${label} is empty.`);
    if (bytes.length > limit) throw tooLarge(label, limit);
    return bytes;
  }
  if (spec.startsWith("data:")) {
    throw new InputImageError(`${label}: only base64 image data URLs are accepted.`);
  }

  // Decide from the text alone before touching the filesystem. On Windows,
  // even resolving a UNC path (\\host\share) makes the computer sign in to
  // that host, which can leak its credentials, so such paths never reach
  // realpath or open.
  // A path copied from a Rust-service result can be a verbatim drive path
  // (\\?\C:\...). That is an ordinary local path; other \\?\ forms stay refused.
  spec = spec.replace(/^\\\\\?\\(?=[A-Za-z]:\\)/, "");
  if (isNetworkPath(spec)) {
    throw new InputImageError(`${label}: network and device paths are refused.`);
  }
  const absolute = path.isAbsolute(spec) ? path.resolve(spec) : path.resolve(config.root, spec);
  if (within(absolute, config.root)) {
    // openConfined resolves links and refuses anything that leaves the root.
    const file = await openConfined(absolute).catch((err: unknown) => {
      throw new InputImageError(`${label}: ${err instanceof Error ? err.message : String(err)}`);
    });
    return readHandle(file.handle, file.size, label);
  }
  if (!path.isAbsolute(spec)) {
    throw new InputImageError(`${label} escapes the workspace root.`);
  }
  return readHostFile(absolute, label);
}

/** UNC (\\host\share, //host/share) and device (\\?\, \\.\) paths. */
function isNetworkPath(spec: string): boolean {
  return /^[\\/]{2}/.test(spec);
}

/** Owner-listed folders as written, absolute and local only. */
function listedDirs(): string[] {
  return config.inputImageDirs
    .filter((dir) => path.isAbsolute(dir) && !isNetworkPath(dir))
    .map((dir) => path.resolve(dir));
}

/**
 * A file outside the workspace root, allowed only inside an owner-listed
 * folder. Same shape as openConfined: resolve, open once without following a
 * final link, confirm the opened file is the one that was checked, then read
 * through the handle only.
 */
async function readHostFile(absolute: string, label: string): Promise<Buffer> {
  const listed = listedDirs();
  if (!listed.length) {
    throw new InputImageError(
      `${label} is outside the workspace root. Files elsewhere on this computer are off; ` +
        "the owner can allow folders with CODEX_INPUT_IMAGE_DIRS. Otherwise send the image as a " +
        "data URL or use a file inside a workspace.",
    );
  }
  // One message for "missing" and "not allowed", so a caller cannot use the
  // difference to learn which paths exist on this computer.
  const refused = new InputImageError(
    `${label} is not an existing file inside a folder allowed by CODEX_INPUT_IMAGE_DIRS.`,
  );
  // Lexical check first, so a path outside every listed folder is refused
  // without being looked up at all.
  if (!listed.some((dir) => within(absolute, dir))) throw refused;
  const allowed = await allowedDirs(listed);
  let real: string;
  try {
    real = await fs.realpath(absolute);
  } catch {
    throw refused;
  }
  if (!allowed.some((dir) => within(real, dir))) throw refused;
  const handle = await fs.open(real, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
  try {
    const opened = await handle.stat({ bigint: true });
    if (!opened.isFile()) throw new InputImageError(`${label} is not a regular file.`);
    const named = await fs.lstat(real, { bigint: true });
    if (named.ino !== opened.ino || named.dev !== opened.dev) {
      throw new InputImageError(`${label} was replaced while being opened.`);
    }
    // O_NOFOLLOW guards only the last component; recheck the parents.
    const after = await fs.realpath(real);
    if (after !== real || !allowed.some((dir) => within(after, dir))) {
      throw new InputImageError(`${label}: a parent folder changed while opening.`);
    }
    return await readHandle(handle, Number(opened.size), label, false);
  } finally {
    await handle.close();
  }
}

/** Owner-listed folders, resolved. A folder that does not exist is skipped. */
async function allowedDirs(listed: string[]): Promise<string[]> {
  const dirs: string[] = [];
  for (const dir of listed) {
    try {
      dirs.push(await fs.realpath(dir));
    } catch {
      // Missing folder: nothing in it can be read.
    }
  }
  return dirs;
}

function within(target: string, dir: string): boolean {
  const a = process.platform === "win32" ? target.toLowerCase() : target;
  const b = process.platform === "win32" ? dir.toLowerCase() : dir;
  return a === b || a.startsWith(b.endsWith(path.sep) ? b : b + path.sep);
}

async function readHandle(
  handle: import("node:fs/promises").FileHandle,
  size: number,
  label: string,
  close = true,
): Promise<Buffer> {
  try {
    const limit = config.maxInputImageBytes;
    if (size > limit) throw tooLarge(label, limit);
    if (size === 0) throw new InputImageError(`${label} is empty.`);
    // Read at most limit + 1 bytes: the file can grow after the stat.
    const buffer = Buffer.alloc(Math.min(size, limit) + 1);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    if (bytesRead > limit) throw tooLarge(label, limit);
    return buffer.subarray(0, bytesRead);
  } finally {
    if (close) await handle.close();
  }
}

async function detectImage(bytes: Buffer, label: string): Promise<string> {
  let format: string | undefined;
  try {
    format = (await sharp(bytes).metadata()).format;
  } catch {
    format = undefined;
  }
  const ext = format && EXTENSIONS[format];
  if (!ext) {
    throw new InputImageError(
      `${label} is not a PNG, JPEG, WebP or GIF image${format ? ` (found ${format})` : ""}.`,
    );
  }
  return ext;
}

function tooLarge(label: string, limit: number): InputImageError {
  return new InputImageError(`${label} is larger than ${Math.floor(limit / 1_048_576)} MB.`);
}

/**
 * Copy the inputs into the workspace. Called after the workspace is ready and
 * BEFORE the first snapshot, so the inputs are part of the baseline and never
 * reported as generated artifacts. `inputs/` is checked after creation, because
 * a reused workspace may hold a link left by an earlier run, and each file is
 * created exclusively so nothing existing is overwritten or followed.
 */
export async function writeInputImages(workspace: string, images: InputImage[]): Promise<void> {
  if (!images.length) return;
  const dir = path.join(workspace, "inputs");
  await assertInsideRoot(dir);
  await fs.mkdir(dir, { recursive: true });
  const real = await assertInsideRoot(dir);
  if (real !== path.resolve(dir)) {
    throw new InputImageError("The workspace's inputs folder is a link; refusing to write into it.");
  }
  for (const image of images) {
    await fs.writeFile(path.join(real, path.basename(image.name)), image.bytes, { flag: "wx" });
  }
}

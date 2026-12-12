import fs from "node:fs/promises";
import path from "node:path";
import { createHash, randomBytes } from "node:crypto";
import { config } from "./config.js";
import { assertInsideRoot } from "./workspace.js";

/**
 * One-time upload links for input images. A photo is too large to travel as
 * base64 inside a tool call (the model would have to write it out, and the
 * HTTP service caps request bodies near 1 MB), so codex_create_upload_link
 * hands out a link the file is sent to directly: with `curl -T`, or from a
 * small page in the browser. The file lands in `<root>/uploads/` and is used
 * as `input_images: ["upload:<id>"]`.
 *
 * The link's token is its only credential, so it is 256 random bits, works
 * once, and expires. Tokens are kept as SHA-256 hashes, so a lookup never
 * compares secrets directly. State lives in this module, shared by the MCP
 * servers created per request and the HTTP routes.
 */

export const UPLOAD_TTL_MS = 15 * 60_000;
/** How long a received upload can still be named as upload:<id>. */
const RECEIVED_TTL_MS = 24 * 60 * 60_000;
const MAX_LINKS = 64;

interface Entry {
  id: string;
  expires: number;
  /** Set while a file is being written, so two requests cannot both use the link. */
  busy: boolean;
  /** Workspace-root-relative path once a file was received. */
  file?: string;
}

const byToken = new Map<string, Entry>();
const byId = new Map<string, Entry>();
let origin: URL | undefined;

export class UploadError extends Error {
  constructor(message: string, readonly status = 400) {
    super(message);
  }
}

/** Called by the HTTP server with its public origin. Without it, there are no links. */
export function setUploadOrigin(url: URL | undefined): void {
  origin = url;
}

function hash(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

function prune(now = Date.now()): void {
  for (const [key, entry] of byToken) {
    if (entry.expires <= now) byToken.delete(key);
  }
  for (const [id, entry] of byId) {
    if (entry.expires <= now) byId.delete(id);
  }
}

export interface UploadLink {
  id: string;
  url: string;
  expiresInSec: number;
}

export function createUploadLink(): UploadLink {
  if (!origin) {
    throw new UploadError(
      "Upload links need the HTTP connection (CODEX_MCP_TRANSPORT=http, as the Windows app uses). " +
        "Over stdio, pass a data URL or a path instead.",
    );
  }
  prune();
  if (byToken.size >= MAX_LINKS) {
    throw new UploadError("Too many open upload links. Use or let some expire first.");
  }
  const token = randomBytes(32).toString("hex");
  const id = randomBytes(8).toString("hex");
  const entry: Entry = { id, expires: Date.now() + UPLOAD_TTL_MS, busy: false };
  byToken.set(hash(token), entry);
  byId.set(id, entry);
  return { id, url: new URL(`/upload/${token}`, origin).href, expiresInSec: UPLOAD_TTL_MS / 1000 };
}

/** The open link for a token, or undefined. Tokens are 64 hex characters. */
export function openLink(token: string): Entry | undefined {
  if (!/^[0-9a-f]{64}$/.test(token)) return undefined;
  prune();
  const entry = byToken.get(hash(token));
  return entry && !entry.file ? entry : undefined;
}

/**
 * Store an uploaded file for a link. `check` decodes the bytes and returns the
 * file extension, or throws; a failed check leaves the link usable until it
 * expires, so the user can pick another file.
 */
export async function receiveUpload(
  token: string,
  bytes: Buffer,
  check: (bytes: Buffer) => Promise<string>,
): Promise<string> {
  const entry = openLink(token);
  if (!entry) throw new UploadError("This upload link is invalid, used or expired.", 404);
  if (entry.busy) throw new UploadError("A file is already being uploaded to this link.", 409);
  entry.busy = true;
  try {
    if (!bytes.length) throw new UploadError("The upload is empty.");
    if (bytes.length > config.maxInputImageBytes) {
      throw new UploadError(`The image is larger than ${Math.floor(config.maxInputImageBytes / 1_048_576)} MB.`, 413);
    }
    let ext: string;
    try {
      ext = await check(bytes);
    } catch (err) {
      throw new UploadError(err instanceof Error ? err.message.replace(/^input_images\[\d+\] /, "The file ") : "Not an image.", 415);
    }
    const dir = path.join(config.root, "uploads");
    await assertInsideRoot(dir);
    await fs.mkdir(dir, { recursive: true });
    const real = await assertInsideRoot(dir);
    if (real !== (await fs.realpath(config.root)) + path.sep + "uploads") {
      throw new UploadError("The uploads folder is a link; refusing to write into it.", 500);
    }
    const name = `${entry.id}.${ext}`;
    await fs.writeFile(path.join(real, name), bytes, { flag: "wx" });
    // Used: the token stops working; the id stays nameable for a day.
    entry.file = `uploads/${name}`;
    entry.expires = Date.now() + RECEIVED_TTL_MS;
    for (const [key, value] of byToken) if (value === entry) byToken.delete(key);
    return entry.file;
  } finally {
    entry.busy = false;
  }
}

/** Resolve `upload:<id>` to its workspace-root-relative file. */
export function resolveUpload(id: string): string {
  prune();
  const entry = /^[0-9a-f]{16}$/.test(id) ? byId.get(id) : undefined;
  if (!entry) throw new UploadError(`Unknown upload "${id}". It may have expired or the server restarted.`);
  if (!entry.file) {
    throw new UploadError(`Upload "${id}" has not received a file yet. Open its link and pick a photo first.`);
  }
  return entry.file;
}

/** Tests only. */
export function resetUploads(): void {
  byToken.clear();
  byId.clear();
}

/**
 * The page a person opens from the link. It sends the chosen file to the same
 * URL with PUT. Its one inline script is allowed by hash, nothing else runs,
 * and results go in with textContent.
 */
export const UPLOAD_SCRIPT = `
const form = document.getElementById("f"), out = document.getElementById("o");
form.addEventListener("submit", async (e) => {
  e.preventDefault();
  const file = document.getElementById("p").files[0];
  if (!file) return;
  out.textContent = "Uploading...";
  try {
    const r = await fetch(location.pathname, { method: "PUT", body: file,
      headers: { "content-type": file.type || "application/octet-stream" } });
    const body = await r.json().catch(() => ({}));
    out.textContent = r.ok ? "Uploaded. Tell Claude it is done: " + body.input_image : (body.error || "Upload failed.");
    if (r.ok) form.remove();
  } catch { out.textContent = "Upload failed. Check the connection and try again."; }
});`;

export const UPLOAD_PAGE = `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Upload a photo for Codex</title>
<style>body{font:16px system-ui,sans-serif;max-width:32rem;margin:3rem auto;padding:0 1rem;color:#182438}
button{font:inherit;padding:.5rem 1rem;margin-top:1rem}p{line-height:1.5}</style></head>
<body><h1>Upload a photo</h1>
<p>Pick a PNG, JPEG, WebP or GIF image. This link works once and expires 15 minutes after it was created.</p>
<form id="f"><input id="p" type="file" accept="image/png,image/jpeg,image/webp,image/gif" required><br>
<button type="submit">Upload</button></form><p id="o" role="status"></p>
<script>${UPLOAD_SCRIPT}</script></body></html>`;

export const UPLOAD_PAGE_CSP =
  `default-src 'none'; script-src 'sha256-${createHash("sha256").update(UPLOAD_SCRIPT).digest("base64")}'; ` +
  "style-src 'unsafe-inline'; connect-src 'self'; form-action 'none'; frame-ancestors 'none'; base-uri 'none'";

import { describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { resultText, useMcpClient, type ToolResult } from "./mcp-client.js";
// @ts-expect-error - plain JS test helper
import { installFakeCodex, makeRoot } from "./setup-fake-codex.mjs";

// config reads env at import time, so the environment must be set up first.
const root: string = makeRoot();
const allowed = fs.mkdtempSync(path.join(os.tmpdir(), "codex-mcp-photos-"));
const elsewhere = fs.mkdtempSync(path.join(os.tmpdir(), "codex-mcp-private-"));
process.env.CODEX_MCP_ROOT = root;
process.env.CODEX_BIN = installFakeCodex();
process.env.CODEX_INPUT_IMAGE_DIRS = allowed;
process.env.CODEX_MAX_INPUT_IMAGE_BYTES = "4096";

const mcp = useMcpClient("input-images-test");

// 1x1 PNG.
const PNG_B64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
const PNG = Buffer.from(PNG_B64, "base64");
const DATA_URL = `data:image/png;base64,${PNG_B64}`;

function generate(args: Record<string, unknown>): Promise<ToolResult> {
  return mcp.call("codex_generate_image", { prompt: "make the sky purple", open: false, ...args });
}

function notes(workspace: string): string {
  return fs.readFileSync(path.join(root, workspace, "notes.txt"), "utf8");
}

function inputsOf(workspace: string): string[] {
  const dir = path.join(root, workspace, "inputs");
  return fs.existsSync(dir) ? fs.readdirSync(dir) : [];
}

describe("input_images", () => {
  it("copies an uploaded image into inputs/, names it in the prompt and attaches it", async () => {
    const result = await generate({ workspace: "upload", input_images: [DATA_URL] });
    expect(result.isError).toBeFalsy();

    const [name] = inputsOf("upload");
    expect(name).toMatch(/^[0-9a-f]{8}-1\.png$/);
    expect(fs.readFileSync(path.join(root, "upload", "inputs", name))).toEqual(PNG);

    const seen = notes("upload");
    expect(seen).toContain(`Edit the attached input image (saved as ./inputs/${name}`);
    expect(seen).toContain("make the sky purple");
    // Attached with --image, before the other options so "-" stays last.
    const argv: string[] = JSON.parse(/argv: (.*)/.exec(seen)![1]);
    expect(argv[1]).toBe("--image");
    // .native expands Windows 8.3 short names (RUNNER~1), which plain realpath keeps.
    expect(fs.realpathSync.native(argv[2])).toBe(
      fs.realpathSync.native(path.join(root, "upload", "inputs", name)),
    );
    expect(argv.at(-1)).toBe("-");
  });

  it("never reports an input as a generated artifact", async () => {
    const text = resultText(await generate({ workspace: "not-artifact", input_images: [DATA_URL] }));
    expect(text).toContain("output/img.png");
    expect(text).not.toContain("inputs/");
  });

  it("reads an image already in a workspace", async () => {
    await generate({ workspace: "first" });
    const result = await generate({ workspace: "second", input_images: ["first/output/img.png"] });
    expect(result.isError).toBeFalsy();
    expect(inputsOf("second")).toHaveLength(1);
  });

  // The Rust service prints canonical Windows paths, so a pasted result path
  // can carry a verbatim \\?\ drive prefix.
  it.runIf(process.platform === "win32")("reads a workspace file given as a verbatim drive path", async () => {
    await generate({ workspace: "verbatim-src" });
    const printed = "\\\\?\\" + path.join(root, "verbatim-src", "output", "img.png");
    const result = await generate({ workspace: "verbatim", input_images: [printed] });
    expect(result.isError, resultText(result)).toBeFalsy();
    expect(inputsOf("verbatim")).toHaveLength(1);
  });

  it("reads a file inside an owner-allowed folder", async () => {
    const photo = path.join(allowed, "holiday.png");
    fs.writeFileSync(photo, PNG);
    const result = await generate({ workspace: "host", input_images: [photo] });
    expect(result.isError).toBeFalsy();
    expect(inputsOf("host")).toHaveLength(1);
  });

  it("refuses a file outside the root and the allowed folders, before any job", async () => {
    const secret = path.join(elsewhere, "secret.png");
    fs.writeFileSync(secret, PNG);
    const result = await generate({ workspace: "outside", input_images: [secret] });
    expect(result.isError).toBe(true);
    expect(resultText(result)).toContain("CODEX_INPUT_IMAGE_DIRS");
    expect(fs.existsSync(path.join(root, "outside", "notes.txt"))).toBe(false);
  });

  it("gives the same answer for a missing file and one outside the allowed folders", async () => {
    const secret = path.join(elsewhere, "exists.png");
    fs.writeFileSync(secret, PNG);
    const outside = resultText(await generate({ workspace: "probe-1", input_images: [secret] }));
    const missing = resultText(
      await generate({ workspace: "probe-2", input_images: [path.join(elsewhere, "missing.png")] }),
    );
    expect(outside).toBe(missing);
  });

  it("refuses a link inside an allowed folder that points elsewhere", async () => {
    if (process.platform === "win32") return; // Symlinks need privileges on Windows.
    const secret = path.join(elsewhere, "linked.png");
    fs.writeFileSync(secret, PNG);
    const link = path.join(allowed, "link.png");
    fs.symlinkSync(secret, link);
    const result = await generate({ workspace: "linked", input_images: [link] });
    expect(result.isError).toBe(true);
    expect(fs.existsSync(path.join(root, "linked", "notes.txt"))).toBe(false);
  });

  it("refuses network and device paths without looking them up", async () => {
    for (const spec of ["\\\\attacker\\share\\x.png", "//attacker/share/x.png", "\\\\?\\UNC\\attacker\\share\\x.png", "\\\\.\\C:\\x.png"]) {
      const result = await generate({ workspace: "unc", input_images: [spec] });
      expect(result.isError).toBe(true);
      expect(resultText(result)).toContain("network and device paths are refused");
    }
  });

  it("refuses a relative path that escapes the root", async () => {
    const result = await generate({ workspace: "escape", input_images: ["../secret.png"] });
    expect(result.isError).toBe(true);
  });

  it("refuses a file that is not an image, whatever its name", async () => {
    const fake = path.join(allowed, "notes.png");
    fs.writeFileSync(fake, "just text, renamed");
    const result = await generate({ workspace: "not-image", input_images: [fake] });
    expect(result.isError).toBe(true);
    expect(resultText(result)).toContain("not a PNG, JPEG, WebP or GIF");
    expect(fs.existsSync(path.join(root, "not-image", "notes.txt"))).toBe(false);
  });

  it("refuses an oversized input, uploaded or on disk", async () => {
    const big = Buffer.concat([PNG, Buffer.alloc(5000)]);
    const upload = await generate({
      workspace: "big-upload",
      input_images: [`data:image/png;base64,${big.toString("base64")}`],
    });
    expect(upload.isError).toBe(true);
    expect(resultText(upload)).toContain("larger than");

    const file = path.join(allowed, "big.png");
    fs.writeFileSync(file, big);
    const disk = await generate({ workspace: "big-disk", input_images: [file] });
    expect(disk.isError).toBe(true);
  });

  it("refuses more than four inputs", async () => {
    const result = await generate({ workspace: "many", input_images: Array(5).fill(DATA_URL) });
    expect(result.isError).toBe(true);
  });

  it("refuses to write through an inputs folder that is a link", async () => {
    if (process.platform === "win32") return;
    fs.mkdirSync(path.join(root, "junction"), { recursive: true });
    fs.symlinkSync(elsewhere, path.join(root, "junction", "inputs"));
    const result = await generate({ workspace: "junction", input_images: [DATA_URL] });
    expect(resultText(result)).toMatch(/outside the workspace root|is a link/);
    expect(fs.readdirSync(elsewhere).some((f) => /^[0-9a-f]{8}-1\.png$/.test(f))).toBe(false);
  });

  it("leaves the prompt unchanged without inputs", async () => {
    await generate({ workspace: "plain" });
    expect(notes("plain")).toContain("Generate an image: make the sky purple");
    expect(notes("plain")).not.toContain("--image");
  });
});

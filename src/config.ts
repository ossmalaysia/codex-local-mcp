import fs from "node:fs";
import os from "node:os";
import path from "node:path";

function num(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

/**
 * Resolve the Codex executable to an absolute path once, at startup.
 *
 * A bare command name is dangerous: it is looked up at spawn time, and on
 * Windows the lookup includes the child's working directory, which is a
 * workspace Codex itself can write to. A previous run could drop a `codex.cmd`
 * there and the next run would execute it outside any sandbox. Relative PATH
 * entries are skipped for the same reason.
 */
function resolveCodexBin(raw: string): string {
  return resolveExecutable(
    raw,
    process.platform === "win32"
      ? (process.env.PATHEXT || ".COM;.EXE;.BAT;.CMD").split(";").filter(Boolean)
      : [""],
  );
}

/**
 * The same absolute resolution for git. Only `.exe` is accepted on Windows:
 * git is spawned directly, never through cmd.exe, so a `.cmd` or `.bat`
 * launcher could not run without a shell.
 */
function resolveGitBin(raw: string): string {
  return resolveExecutable(raw, process.platform === "win32" ? [".exe"] : [""]);
}

function resolveExecutable(raw: string, exts: string[]): string {
  if (path.isAbsolute(raw)) return raw;

  for (const dir of (process.env.PATH || "").split(path.delimiter)) {
    if (!dir || !path.isAbsolute(dir)) continue;
    for (const ext of exts) {
      const candidate = path.join(dir, raw + ext);
      try {
        if (fs.statSync(candidate).isFile()) return candidate;
      } catch {
        // Keep looking.
      }
    }
  }
  // Not found. Return the bare name so the launch fails with a clear message
  // rather than silently resolving against an untrusted directory later.
  return raw;
}

export const config = {
  /** Absolute path to the Codex executable; see resolveCodexBin. */
  codexBin: resolveCodexBin(process.env.CODEX_BIN || "codex"),
  /** Every workspace lives under this root; callers cannot escape it. */
  root: path.resolve(
    process.env.CODEX_MCP_ROOT || path.join(os.homedir(), ".codex-mcp", "workspaces"),
  ),
  /** Empty means "whatever codex is configured to use". */
  model: process.env.CODEX_MODEL || "",
  /**
   * Models a caller may choose per task. Empty means no restriction. Checked
   * at startup by assertModelConfig and per call by validateModel (models.ts).
   */
  allowedModels: (process.env.CODEX_ALLOWED_MODELS || "")
    .split(",")
    .map((m) => m.trim())
    .filter(Boolean),
  defaultTimeoutSec: num("CODEX_TIMEOUT_SEC", 300),
  maxTimeoutSec: num("CODEX_MAX_TIMEOUT_SEC", 1800),
  /** Codex output is capped so a runaway build log cannot flood the caller. */
  maxOutputChars: num("CODEX_MAX_OUTPUT_CHARS", 40_000),
  /**
   * Budgets are measured in BASE64 CHARACTERS, not file bytes, because that is
   * what the client actually receives and counts. Encoding inflates by 4/3, so
   * a budget expressed in file bytes silently overshoots by a third.
   */
  maxInlineImageB64: num("CODEX_MAX_INLINE_IMAGE_B64", 350_000),
  /** Ceiling for ALL inlined images in one response combined. */
  maxResponseB64: num("CODEX_MAX_RESPONSE_B64", 750_000),
  /** Cap on how many changed files we report. */
  maxReportedFiles: num("CODEX_MAX_REPORTED_FILES", 200),
  /** Image APIs need the network; workspace-write blocks it unless we opt in. */
  networkAccess: process.env.CODEX_NETWORK_ACCESS !== "false",
  sandboxMode: process.env.CODEX_SANDBOX_MODE || "workspace-write",
  windowsSandbox: process.env.CODEX_WINDOWS_SANDBOX || "",
  runtimeRoot: process.env.CODEX_RUNTIME_ROOT || "",
  privateRoot: process.env.CODEX_PRIVATE_ROOT || "",
  /**
   * How long a tool call waits for its job before answering "still running".
   * Must stay under the 60-second request timeout that MCP clients built on
   * the official SDK use by default, with room for the response to travel.
   */
  waitSec: num("CODEX_WAIT_SEC", 45),
  maxWaitSec: 50,
  /**
   * Jobs outlive the call that started them, so a caller could otherwise start
   * Codex processes faster than they finish. This bounds how many run at once.
   */
  maxRunningJobs: num("CODEX_MAX_RUNNING_JOBS", 4),
  /** How long a finished job's result stays retrievable. */
  jobRetentionSec: num("CODEX_JOB_RETENTION_SEC", 3600),
  /**
   * Advertise the in-chat image view (an MCP App) on codex_generate_image.
   * Off by default: in Claude Desktop's device-connected chats, declaring the
   * view stopped image calls from ever reaching this server (two 4-minute
   * timeouts, no tools/call logged), while the same call without it worked.
   */
  mcpAppView: process.env.CODEX_MCP_APP_VIEW === "true",
  /**
   * Local git clones codex_task may work on, as raw JSON. Parsed and validated
   * by projects.ts, which reports a bad value per call instead of crashing.
   */
  projectsJson: process.env.CODEX_PROJECTS || "",
  /**
   * GitHub orgs whose repositories codex_task may clone on first use, as raw
   * comma-separated text. Validated by projects.ts, reported per call.
   */
  allowedOrgs: process.env.CODEX_ALLOWED_ORGS || "",
  /** Where those clones live. Must be outside root; checked per call. */
  reposRoot: path.resolve(process.env.CODEX_REPOS_ROOT || path.join(os.homedir(), ".codex-mcp", "repos")),
  /** Absolute path to git, resolved like codexBin; see resolveGitBin. */
  gitBin: resolveGitBin(process.env.CODEX_GIT_BIN || "git"),
  /**
   * Folders outside the workspace root whose images codex_generate_image may
   * read as input_images, separated like PATH (";" on Windows). Owner
   * configuration only, never a tool argument; empty turns such paths off.
   */
  inputImageDirs: (process.env.CODEX_INPUT_IMAGE_DIRS || "")
    .split(path.delimiter)
    .map((d) => d.trim())
    .filter(Boolean),
  /** Largest input image accepted, in decoded bytes. */
  maxInputImageBytes: num("CODEX_MAX_INPUT_IMAGE_BYTES", 20 * 1024 * 1024),
  /** A patch up to this many characters is inlined; a larger one is linked. */
  maxPatchChars: num("CODEX_MAX_PATCH_CHARS", 200_000),
};

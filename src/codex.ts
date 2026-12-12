import { spawn } from "node:child_process";
import path from "node:path";
import { config } from "./config.js";
import { sandboxArguments, type SandboxOverrides } from "./sandbox.js";
import { CodexProgress, type TaskPhase } from "./activity.js";
import { REASONING_EFFORTS, SAFE_MODEL, UnsafeArgumentError } from "./models.js";

export { UnsafeArgumentError };

export interface RunOptions {
  prompt: string;
  cwd: string;
  timeoutSec: number;
  model?: string;
  reasoningEffort?: string;
  onProgress?: (phase: TaskPhase) => void;
  /**
   * Aborting stops the run: the process tree is killed and the promise resolves
   * normally with `cancelled: true`, so the caller still diffs and reports
   * whatever the run wrote before it was stopped.
   */
  signal?: AbortSignal;
  /** Sandbox adjustments for this run (codex_task's review mode and cache). */
  sandbox?: SandboxOverrides;
  /** Extra environment for Codex and the commands it runs. */
  env?: Record<string, string>;
  /** Codex writes its final message here, so nothing parses its log. */
  outputLastMessage?: string;
  /** Absolute paths of images to attach to the prompt (codex exec --image). */
  images?: string[];
}

export interface RunResult {
  stdout: string;
  stderr: string;
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  timedOut: boolean;
  cancelled: boolean;
  durationMs: number;
  command: string;
}

export class CodexNotFoundError extends Error {
  constructor(bin: string) {
    super(
      `Could not run "${bin}". Install the Codex CLI (npm i -g @openai/codex), run "codex login", ` +
        `or set CODEX_BIN to its full path.`,
    );
  }
}

function buildArgs(opts: RunOptions): string[] {
  const args = [
    "exec",
    // --image takes several values, so it goes before the other options:
    // the next option ends its list. Placed last, it would swallow the "-"
    // that makes Codex read the prompt from stdin.
    ...(opts.images ?? []).flatMap((image) => ["--image", image]),
    "--cd",
    opts.cwd,
    ...sandboxArguments(
      config.sandboxMode,
      config.windowsSandbox,
      config.networkAccess,
      process.platform,
      config.runtimeRoot,
      config.privateRoot,
      opts.sandbox,
    ),
    // Workspaces are plain folders, not repos; without this codex refuses to run.
    "--skip-git-repo-check",
  ];
  const model = opts.model || config.model;
  if (model) {
    if (!SAFE_MODEL.test(model)) throw new UnsafeArgumentError(model);
    args.push("--model", model);
  }
  if (opts.reasoningEffort && opts.reasoningEffort !== "default") {
    if (!(REASONING_EFFORTS as readonly string[]).includes(opts.reasoningEffort))
      throw new Error("Invalid reasoning effort");
    args.push("-c", `model_reasoning_effort=${opts.reasoningEffort}`);
  }
  if (opts.outputLastMessage) args.push("--output-last-message", opts.outputLastMessage);
  // Trailing "-" makes codex read the prompt from stdin, so no shell quoting of
  // untrusted prompt text is ever needed.
  args.push("-");
  return args;
}

function systemDir(): string {
  return path.join(process.env.SystemRoot || "C:\\Windows", "System32");
}

/**
 * Windows spawn cannot kill a process tree, and codex spawns node/python
 * children. Both the launch failure and the exit status are handled here: an
 * unhandled child "error" event would terminate this server.
 */
export function killTree(pid: number): void {
  if (process.platform === "win32") {
    const killer = spawn(
      path.join(systemDir(), "taskkill.exe"),
      ["/pid", String(pid), "/T", "/F"],
      { stdio: "ignore", windowsHide: true },
    );
    killer.on("error", (err) => {
      console.error("codex-local-mcp: could not run taskkill:", err);
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // Already gone.
      }
    });
    return;
  }
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // Already gone.
    }
  }
}

/**
 * With verbatim arguments, Windows hands the command line to cmd.exe as written,
 * so any path containing a space would split into two arguments. Quote them all.
 * The prompt travels on stdin and is never quoted.
 */
export function quoteForShell(value: string): string {
  if (value !== "" && !/[\s"^&|<>()%!]/.test(value)) return value;
  return `"${value.replace(/"/g, '""')}"`;
}

/**
 * The child's PATH must be usable (codex.cmd re-invokes node) without ever
 * containing a relative entry: "." would resolve against the working directory,
 * and a workspace is something Codex itself can write to.
 */
export function childEnv(): NodeJS.ProcessEnv {
  const extra = [path.dirname(config.codexBin), path.dirname(process.execPath)];
  if (process.platform === "win32") extra.push(systemDir());

  const current = process.env.PATH || process.env.Path || "";
  const merged = [...extra, ...current.split(path.delimiter)]
    .filter((entry) => entry && path.isAbsolute(entry))
    .filter((entry, index, all) => all.indexOf(entry) === index)
    .join(path.delimiter);
  const env: NodeJS.ProcessEnv = { ...process.env, PATH: merged, Path: merged };
  // Remote login credentials must never reach generated code or CLI subprocesses.
  for (const key of Object.keys(env)) {
    if (
      /^(CODEX_MCP_PASSWORD|CODEX_MCP_TUNNEL_TOKEN|CODEX_MCP_ACTIVITY|TUNNEL_TOKEN)/i.test(
        key,
      )
    )
      delete env[key];
  }
  return env;
}

/**
 * Add variables to a child environment. Windows names are case-insensitive, so
 * an existing NPM_CONFIG_CACHE would otherwise sit beside our npm_config_cache
 * as a second key, and the child would get whichever Windows picked first.
 */
export function withEnv(base: NodeJS.ProcessEnv, extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env = { ...base };
  for (const [key, value] of Object.entries(extra)) {
    if (process.platform === "win32") {
      for (const existing of Object.keys(env)) {
        if (existing.toLowerCase() === key.toLowerCase()) delete env[existing];
      }
    }
    env[key] = value;
  }
  return env;
}

/** Check configured credentials through the CLI, without reading its credential files. */
export async function validateCodexLogin(): Promise<void> {
  if (!path.isAbsolute(config.codexBin))
    throw new CodexNotFoundError(config.codexBin);
  const windows = process.platform === "win32";
  const useCmd = windows && !config.codexBin.toLowerCase().endsWith(".exe");
  const file = useCmd
    ? process.env.ComSpec || path.join(systemDir(), "cmd.exe")
    : config.codexBin;
  const command = [config.codexBin, "login", "status"]
    .map(quoteForShell)
    .join(" ");
  await new Promise<void>((resolve, reject) => {
    const child = spawn(
      file,
      useCmd ? ["/d", "/s", "/c", `"${command}"`] : ["login", "status"],
      {
        cwd: config.root,
        env: childEnv(),
        windowsHide: true,
        windowsVerbatimArguments: useCmd,
        detached: !windows,
        stdio: ["ignore", "ignore", "ignore"],
      },
    );
    const timer = setTimeout(() => {
      if (child.pid) killTree(child.pid);
      reject(
        new Error(
          "Codex login validation timed out. Run codex login on the server.",
        ),
      );
    }, 10_000);
    child.on("error", () => {
      clearTimeout(timer);
      reject(new Error("Could not validate Codex login. Check CODEX_BIN."));
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code === 0) resolve();
      else
        reject(
          new Error("Codex is not logged in. Run codex login on the server."),
        );
    });
  });
}

/** Keeps the head and tail of a stream without ever holding all of it in memory. */
export class BoundedBuffer {
  private head = "";
  private tail = "";
  private dropped = 0;

  constructor(private readonly max: number) {}

  push(chunk: string): void {
    const headRoom = Math.floor(this.max / 2) - this.head.length;
    if (headRoom > 0) {
      this.head += chunk.slice(0, headRoom);
      chunk = chunk.slice(headRoom);
      if (!chunk) return;
    }
    this.tail += chunk;
    const tailMax = Math.ceil(this.max / 2);
    if (this.tail.length > tailMax) {
      this.dropped += this.tail.length - tailMax;
      this.tail = this.tail.slice(-tailMax);
    }
  }

  toString(): string {
    if (!this.dropped) return this.head + this.tail;
    return `${this.head}\n\n...[${this.dropped} characters omitted]...\n\n${this.tail}`;
  }
}

export function runCodex(opts: RunOptions): Promise<RunResult> {
  // Argument validation must surface as a rejection, not a synchronous throw:
  // callers await this, and a sync throw skips their error handling path.
  let rawArgs: string[];
  try {
    rawArgs = buildArgs(opts);
  } catch (err) {
    return Promise.reject(err);
  }
  // Validate caller input first, then refuse executable lookup in a writable root.
  if (!path.isAbsolute(config.codexBin))
    return Promise.reject(new CodexNotFoundError(config.codexBin));

  const isWindows = process.platform === "win32";
  const useCmd = isWindows && !config.codexBin.toLowerCase().endsWith(".exe");
  const started = Date.now();

  const file = useCmd
    ? process.env.ComSpec || path.join(systemDir(), "cmd.exe")
    : config.codexBin;
  const commandLine = [config.codexBin, ...rawArgs]
    .map(quoteForShell)
    .join(" ");
  // /d skips AutoRun scripts, /c runs and exits. The outer quotes matter: with
  // /s cmd strips the first and last quote of the line, so an unwrapped line
  // whose first argument is quoted loses the closing quote of a *different* one.
  const args = useCmd ? ["/d", "/s", "/c", `"${commandLine}"`] : rawArgs;
  const command = isWindows
    ? commandLine
    : `${config.codexBin} ${rawArgs.join(" ")}`;

  // Cancelled before it started: there is nothing to kill, so do not start it.
  if (opts.signal?.aborted) {
    return Promise.resolve({
      stdout: "",
      stderr: "",
      exitCode: null,
      signal: null,
      timedOut: false,
      cancelled: true,
      durationMs: 0,
      command,
    });
  }

  return new Promise((resolve, reject) => {
    const child = spawn(file, args, {
      // Deliberately NOT the task workspace: on Windows the executable lookup
      // includes the working directory, and Codex can write to its workspace.
      // Codex gets its own working directory from --cd instead.
      cwd: config.root,
      windowsVerbatimArguments: useCmd,
      detached: !isWindows,
      windowsHide: true,
      env: withEnv(childEnv(), opts.env),
    });

    const stdout = new BoundedBuffer(config.maxOutputChars);
    const stderr = new BoundedBuffer(config.maxOutputChars);
    const progress = new CodexProgress((phase) => opts.onProgress?.(phase));
    let timedOut = false;
    let cancelled = false;
    let settled = false;
    let reaper: NodeJS.Timeout | undefined;

    const finish = (exitCode: number | null, signal: NodeJS.Signals | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (reaper) clearTimeout(reaper);
      opts.signal?.removeEventListener("abort", onAbort);
      resolve({
        stdout: stdout.toString(),
        stderr: stderr.toString(),
        exitCode,
        signal,
        timedOut,
        cancelled,
        durationMs: Date.now() - started,
        command,
      });
    };

    // Shared by the timeout and cancellation: kill the whole tree, then settle.
    const stop = () => {
      if (reaper || settled) return;
      if (child.pid) killTree(child.pid);
      // A detached grandchild can hold the pipes open, so "close" may never
      // arrive. Settle anyway shortly after the kill rather than hanging.
      reaper = setTimeout(() => finish(null, "SIGKILL"), 5_000);
      reaper.unref();
    };

    const timer = setTimeout(() => {
      timedOut = true;
      stop();
    }, opts.timeoutSec * 1000);

    function onAbort() {
      if (settled || timedOut) return;
      cancelled = true;
      stop();
    }
    opts.signal?.addEventListener("abort", onAbort, { once: true });

    child.stdout.on("data", (chunk: Buffer) =>
      stdout.push(chunk.toString("utf8")),
    );
    child.stderr.on("data", (chunk: Buffer) => {
      const text = chunk.toString("utf8");
      stderr.push(text);
      progress.push(text);
    });

    child.on("error", (err: NodeJS.ErrnoException) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (reaper) clearTimeout(reaper);
      opts.signal?.removeEventListener("abort", onAbort);
      if (err.code === "ENOENT") {
        reject(new CodexNotFoundError(config.codexBin));
        return;
      }
      err.message = `codex failed to launch (${err.code ?? "unknown"}): ${err.message}`;
      reject(err);
    });

    child.on("close", (code, signal) => finish(code, signal));

    child.stdin.on("error", () => {
      // Codex exited before reading the prompt; the close handler reports it.
    });
    child.stdin.end(opts.prompt, "utf8");
  });
}

/** Keep the head and tail of long output; the middle is where build noise lives. */
export function capOutput(text: string, max = config.maxOutputChars): string {
  if (text.length <= max) return text;
  const half = Math.floor(max / 2);
  const dropped = text.length - max;
  return `${text.slice(0, half)}\n\n...[${dropped} characters omitted]...\n\n${text.slice(-half)}`;
}

import {
  McpServer,
  ResourceTemplate,
} from "@modelcontextprotocol/sdk/server/mcp.js";
import fs from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { config } from "./config.js";
import { fileUri, readArtifact, imageMimeType, uriToPath } from "./artifacts.js";
import {
  cancelJob,
  clampWait,
  getJob,
  jobStatus,
  listJobs,
  startJob,
  reportJob,
  waitForJob,
  type Job,
} from "./jobs.js";
import {
  assertModelConfig,
  modelsReport,
  REASONING_EFFORTS,
  validateModel,
} from "./models.js";
import { openInViewer } from "./open.js";
import {
  executeTask,
  imagePromptTemplate,
  parseImageSize,
  taskFailed,
  type TaskResult,
} from "./task.js";
import { resolveWorkspace } from "./workspace.js";
import { loadInputImages, MAX_INPUT_IMAGES } from "./inputs.js";
import { describeProjects, resolveProject, validateRef } from "./projects.js";
import { executeCodingTask, tasksDir, type CodingTaskResult } from "./coding.js";

type Content =
  | { type: "text"; text: string }
  | {
      type: "image";
      data: string;
      mimeType: string;
      annotations?: Record<string, unknown>;
    }
  | {
      type: "resource_link";
      uri: string;
      name: string;
      mimeType?: string;
      description?: string;
    };

// A type alias rather than an interface: only aliases get the implicit index
// signature the SDK's CallToolResult requires.
type ToolResult = {
  content: Content[];
  isError?: boolean;
};

function textResult(text: string): ToolResult {
  return { content: [{ type: "text", text }] };
}

/** How long codex_job_cancel waits for the stopped job to settle. */
const CANCEL_WAIT_SEC = 10;

function errorResult(err: unknown): ToolResult {
  const message = err instanceof Error ? err.message : String(err);
  return {
    content: [{ type: "text", text: `Error: ${message}` }],
    isError: true,
  };
}

/** Schema for the optional per-call wait, shared by every job-backed tool. */
const waitSecSchema = z
  .number()
  .optional()
  .describe(
    `Seconds to wait for the result before returning a job_id instead. Default ${config.waitSec}, ` +
      `maximum ${config.maxWaitSec}, which keeps the call under common 60-second client timeouts.`,
  );

/** Shared by every tool that lets the caller choose a model. */
const modelDescription =
  "Codex model id for this task. Defaults to the server's configured model. Call codex_models " +
  "to see allowed values.";
const reasoningDescription =
  "Codex reasoning effort for this task; supported values depend on the model. Call " +
  "codex_models to see allowed values and the default.";

function runningResult(job: Job<unknown>): ToolResult {
  const elapsed = Math.round((Date.now() - job.startedAt) / 1000);
  return {
    content: [
      {
        type: "text",
        text:
          `status: running\njob_id: ${job.id}\nworkspace: ${job.workspace}\nelapsed: ${elapsed}s\n\n` +
          `Codex is still working. Call codex_job_result with this job_id to collect the result; ` +
          `each call waits up to ${config.waitSec}s. Any files it produces also appear in the ` +
          `workspace above.`,
      },
    ],
  };
}

/** Wait a bounded time, then return the finished result or a pollable job id. */
async function respondWithJob(
  job: Job<ToolResult>,
  waitSec: number,
  signal?: AbortSignal,
): Promise<ToolResult> {
  const finished = await waitForJob(job, waitSec, signal);
  if (!finished || !job.outcome) return runningResult(job);
  return job.outcome.ok ? job.outcome.value : errorResult(job.outcome.error);
}

/**
 * Resolve the workspace before the job starts, so a bad name fails immediately
 * and the job can report where its files will appear. Returns the relative name
 * to hand to executeTask, which resolves it to the same directory.
 */
function prepareWorkspace(name?: string): {
  workspace: string;
  relName: string;
} {
  const workspace = resolveWorkspace(name);
  return { workspace, relName: path.relative(config.root, workspace) };
}

function formatTask(result: TaskResult) {
  const { artifacts } = result;
  const header = [
    `workspace: ${result.workspace}`,
    `exit code: ${result.exitCode ?? "n/a"}${result.signal ? ` (killed by ${result.signal})` : ""}${
      result.timedOut ? " (TIMED OUT - process killed)" : ""
    }${result.cancelled ? " (CANCELLED - process killed)" : ""}`,
    `duration: ${(result.durationMs / 1000).toFixed(1)}s`,
  ].join("\n");

  const fileList = artifacts.files.length
    ? artifacts.files
        .map(
          (f) =>
            `- ${f.path} (${f.bytes} bytes${f.width ? `, ${f.width}x${f.height}` : ""})${
              f.inlined ? " [shown below]" : ""
            }${f.note ? ` - ${f.note}` : ""}`,
        )
        .join("\n")
    : "(none)";

  const content: Content[] = [
    {
      type: "text",
      text: `${header}\n\n--- codex output ---\n${result.output}\n\n--- files created or changed ---\n${fileList}${
        artifacts.truncated ? "\n(file list truncated)" : ""
      }`,
    },
  ];
  for (const image of artifacts.images) {
    content.push({
      type: "text",
      text: image.note
        ? `Image: ${image.path} (${image.note})`
        : `Image: ${image.path}`,
    });
    content.push({
      type: "image",
      data: image.data,
      mimeType: image.mimeType,
      annotations: { audience: ["user", "assistant"], priority: 0.9 },
    });
  }

  // Full-resolution files are referenced, not embedded. A client that supports
  // resource links can fetch them on demand via resources/read.
  for (const link of artifacts.links) {
    content.push({
      type: "resource_link",
      uri: link.uri,
      name: link.name,
      mimeType: link.mimeType,
      description: link.description,
    });
  }

  return { content, isError: taskFailed(result) };
}

/**
 * codex_task's result. The header lines are stable and machine-readable, so a
 * calling agent can pick out the base commit and apply the patch on top of it.
 */
function formatCodingTask(result: CodingTaskResult): ToolResult {
  // Same rule as taskFailed: a timeout, a cancel, a signal or any non-zero exit.
  const failed =
    result.timedOut || result.cancelled || Boolean(result.signal) || result.exitCode !== 0;
  const header = [
    `status: ${result.cancelled ? "cancelled" : failed ? "failed" : "completed"}`,
    `job_id: ${result.jobId}`,
    `project: ${result.project}`,
    `ref: ${result.ref}`,
    `base: ${result.base}`,
    `exit code: ${result.exitCode ?? "n/a"}${result.signal ? ` (killed by ${result.signal})` : ""}${
      result.timedOut ? " (TIMED OUT - process killed)" : ""
    }${result.cancelled ? " (CANCELLED - process killed)" : ""}`,
    `duration: ${(result.durationMs / 1000).toFixed(1)}s`,
  ].join("\n");

  const review = result.mode === "review";
  const empty = !review && result.patchBytes === 0;
  const diffstat = review ? "(review mode: no patch)" : empty ? "(no changes)" : result.diffstat;
  const checks = result.checks.length
    ? result.checks.map((c) => `- ${c.name}: ${c.command}`).join("\n") +
      "\nResults are reported by Codex in the summary (not independently verified)."
    : "(none requested)";
  let patch: string;
  if (review) patch = "(review mode: no patch)";
  else if (empty) patch = "(no changes)";
  else if (result.patch !== undefined) patch = result.patch;
  else
    patch =
      `Saved to ${result.patchFile} (${result.patchBytes} bytes), ${result.patchNote}. ` +
      "Fetch it through the resource link below, or with codex_read_artifact.";

  const content: Content[] = [
    {
      type: "text",
      text:
        `${header}\n\n--- summary ---\n${result.summary}\n\n--- diffstat ---\n${diffstat}` +
        `\n\n--- checks ---\n${checks}\n\n--- patch ---\n${patch}`,
    },
  ];
  // The saved patch stays reachable whether or not it was inlined.
  if (result.patchFile && !empty) {
    content.push({
      type: "resource_link",
      uri: fileUri(result.patchFile),
      name: `${result.jobId}.patch`,
      mimeType: "text/x-diff",
      description: `${result.patchBytes} bytes; apply with git apply on top of ${result.base}`,
    });
  }
  return { content, isError: failed };
}

/**
 * One source of truth for the version. Releases are git tags cut by
 * semantic-release, and package.json carries a development placeholder between
 * them, so this reports "0.0.0-development" for an untagged checkout.
 */
const { version } = createRequire(import.meta.url)("../package.json") as {
  version: string;
};

/**
 * The in-chat image view (an MCP App). Hosts that support MCP Apps render this
 * resource inline under a codex_generate_image call; others ignore the link.
 * Built by scripts/build-ui.mjs. The path resolves to <package>/dist/ui from
 * both dist/server.js and src/server.ts.
 */
const IMAGE_VIEW_URI = "ui://codex-local-mcp/image-viewer.html";
const MCP_APP_MIME = "text/html;profile=mcp-app";
const IMAGE_VIEW_FILE = fileURLToPath(
  new URL("../dist/ui/image-viewer.html", import.meta.url),
);

/**
 * Build the MCP server with every tool and resource registered, but not yet
 * connected to a transport. index.ts connects it to stdio; tests connect it to
 * an in-memory transport and drive it through a real MCP client.
 */
export function createServer(): McpServer {
  // A bad allowlist must stop the server, not fail every task later.
  assertModelConfig();
  const server = new McpServer({ name: "codex-local-mcp", version });

  server.registerTool(
    "codex_run",
    {
      title: "Run a task with the local Codex CLI",
      description:
        "Hand a natural-language task to the local Codex CLI coding agent. Codex can write and run " +
        "code, install packages and call APIs inside an isolated workspace folder, then this returns " +
        "its output plus any files it created. If Codex takes longer than wait_sec, this returns " +
        "status: running and a job_id instead; call codex_job_result with it to collect the result.",
      inputSchema: {
        prompt: z
          .string()
          .min(1)
          .describe("The task for Codex, written as you would to a developer."),
        workspace: z
          .string()
          .optional()
          .describe(
            "Relative workspace folder name under the workspace root. Reuse the same name to " +
              "continue working on the same files. Defaults to a new timestamped folder.",
          ),
        timeout_sec: z
          .number()
          .optional()
          .describe(
            `Seconds before Codex is killed. Default ${config.defaultTimeoutSec}.`,
          ),
        model: z
          .string()
          .optional()
          .describe(modelDescription),
        reasoning_effort: z
          .enum(REASONING_EFFORTS)
          .optional()
          .describe(reasoningDescription),
        wait_sec: waitSecSchema,
      },
    },
    async (args, extra) => {
      try {
        // Validate before starting a job, so a refused model never runs.
        validateModel(args.model);
        const { workspace, relName } = prepareWorkspace(args.workspace);
        const job = startJob<ToolResult>("codex_run", workspace, async (job) =>
          formatTask(
            await executeTask({
              prompt: args.prompt,
              workspace: relName,
              timeout_sec: args.timeout_sec,
              model: args.model,
              reasoning_effort: args.reasoning_effort,
              onProgress: (progress) => reportJob(job, progress),
              signal: job.signal,
            }),
          ),
        );
        return await respondWithJob(
          job,
          clampWait(args.wait_sec),
          extra.signal,
        );
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    "codex_generate_image",
    {
      title: "Generate images via the local Codex CLI",
      description:
        "Generate images with the local Codex CLI. The prompt is passed through as written. Returns " +
        "the saved file paths and shows the images inline, downscaling a preview when a file is too " +
        "large to inline. Defaults to a fast low-quality 1024x1024 draft; raise quality for final assets. " +
        "Image generation often takes longer than wait_sec, in which case this returns status: running " +
        "and a job_id; call codex_job_result with it to collect the images. To edit existing photos " +
        "instead of drawing new ones, pass them in input_images.",
      inputSchema: {
        prompt: z.string().min(1).describe("What the image should depict, or for input_images, the edit to make."),
        input_images: z
          .array(z.string().min(1))
          .min(1)
          .max(MAX_INPUT_IMAGES)
          .optional()
          .describe(
            `Up to ${MAX_INPUT_IMAGES} existing images to edit, each one of: a data URL ` +
              '("data:image/jpeg;base64,..."); a path relative to the workspace root, such as an ' +
              "image an earlier call generated; or an absolute path on this computer inside a folder " +
              "the owner allowed (CODEX_INPUT_IMAGE_DIRS). PNG, JPEG, WebP or GIF. Each is copied into " +
              "the workspace's inputs/ folder and attached for Codex.",
          ),
        count: z
          .number()
          .int()
          .min(1)
          .max(10)
          .optional()
          .describe("How many images. Default 1."),
        size: z
          .string()
          .optional()
          .describe(
            'Pixel size as WIDTHxHEIGHT, e.g. "1024x1024" (fastest, the default), "1536x1024" ' +
              'landscape, "1024x1536" portrait, or "auto". This is a request to Codex; the actual ' +
              "dimensions are reported in the result.",
          ),
        quality: z
          .enum(["low", "medium", "high", "auto"])
          .optional()
          .describe(
            'Generation quality. Default "low" - fastest, good for drafts. Use "high" for final assets.',
          ),
        model: z
          .string()
          .optional()
          .describe(modelDescription),
        reasoning_effort: z
          .enum(REASONING_EFFORTS)
          .optional()
          .describe(reasoningDescription),
        output_format: z
          .enum(["png", "jpeg", "webp"])
          .optional()
          .describe(
            "Requested saved format. Default JPEG for smaller opaque images.",
          ),
        output_compression: z
          .number()
          .int()
          .min(1)
          .max(100)
          .optional()
          .describe(
            "Requested JPEG or WebP output quality, 1 to 100. Default 80. PNG is lossless.",
          ),
        background: z
          .enum(["opaque", "transparent", "auto"])
          .optional()
          .describe(
            "Requested image background. Use PNG or WebP for transparency.",
          ),
        target_file_kb: z
          .number()
          .int()
          .min(16)
          .max(10240)
          .optional()
          .describe(
            "Target KB per image, default 256. A prompt preference; actual size is reported.",
          ),
        workspace: z
          .string()
          .optional()
          .describe("Workspace folder name. Defaults to a new folder."),
        timeout_sec: z
          .number()
          .optional()
          .describe("Seconds before Codex is killed."),
        open: z
          .boolean()
          .optional()
          .describe(
            "Open the generated images in the user's default image viewer. Default true, because " +
              "MCP clients do not render tool-result images into the chat.",
          ),
        wait_sec: waitSecSchema,
      },
      // Links the tool to the in-chat view, only when opted in. See
      // config.mcpAppView for why this is not the default.
      ...(config.mcpAppView
        ? { _meta: { ui: { resourceUri: IMAGE_VIEW_URI } } }
        : {}),
    },
    async (args, extra) => {
      try {
        const size = args.size ?? "1024x1024";
        // Reject a malformed size or workspace here, before starting a job.
        const requested = parseImageSize(size);
        validateModel(args.model);
        const { workspace, relName } = prepareWorkspace(args.workspace);
        // Read and decode inputs now, so a bad one fails this call, not a job.
        const inputImages = await loadInputImages(args.input_images);

        const job = startJob<ToolResult>(
          "codex_generate_image",
          workspace,
          async (job) => {
            const result = await executeTask({
              prompt: imagePromptTemplate(
                args.prompt,
                args.count ?? 1,
                size,
                args.quality ?? "low",
                args,
                inputImages.map((image) => image.name),
              ),
              workspace: relName,
              inputImages,
              model: args.model,
              reasoning_effort: args.reasoning_effort,
              timeout_sec: args.timeout_sec,
              onProgress: (progress) => reportJob(job, progress),
              signal: job.signal,
            });
            return finishImages(result, requested, args.open !== false);
          },
        );
        return await respondWithJob(
          job,
          clampWait(args.wait_sec),
          extra.signal,
        );
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    "codex_job_result",
    {
      title: "Collect the result of a running Codex job",
      description:
        "Get the result of a codex_run or codex_generate_image call that returned status: running. " +
        "Waits up to wait_sec for the job to finish; if it is still running, call again, or stop it " +
        "with codex_job_cancel. Results " +
        `stay available for ${Math.round(config.jobRetentionSec / 60)} minutes after the job finishes.`,
      inputSchema: {
        job_id: z
          .string()
          .min(1)
          .describe(
            "The job_id returned by codex_run or codex_generate_image.",
          ),
        wait_sec: waitSecSchema,
      },
    },
    async (args, extra) => {
      const job = getJob(args.job_id);
      if (!job) {
        return errorResult(
          `Unknown job "${args.job_id}". It may have expired, or the server restarted. ` +
            "Any files it produced are still in its workspace.",
        );
      }
      return respondWithJob(
        job as Job<ToolResult>,
        clampWait(args.wait_sec),
        extra.signal,
      );
    },
  );

  /**
   * Remainder of the image tool, run inside the job once Codex finishes, so it
   * happens whether or not anyone is still waiting on the original call.
   */
  async function finishImages(
    result: TaskResult,
    requested: ReturnType<typeof parseImageSize>,
    open: boolean,
  ): Promise<ToolResult> {
    const response = formatTask(result);

    // The size is a request to the agent, not something this server can
    // enforce, so say plainly when the result differs from what was asked.
    if (requested !== "auto") {
      for (const f of result.artifacts.files) {
        if (!f.width || !f.height) continue;
        if (f.width !== requested.width || f.height !== requested.height) {
          response.content.push({
            type: "text",
            text:
              `Note: ${f.path} is ${f.width}x${f.height}, not the requested ` +
              `${requested.width}x${requested.height}.`,
          });
        }
      }
    }

    if (open) {
      const opened: string[] = [];
      const failures: string[] = [];
      for (const file of result.artifacts.files) {
        if (!imageMimeType(file.path)) continue;
        const failure = await openInViewer(
          path.join(result.workspace, file.path),
        );
        if (failure) failures.push(failure);
        else opened.push(file.path);
      }
      if (opened.length) {
        response.content.push({
          type: "text",
          text: `Opened in the default image viewer: ${opened.join(", ")}`,
        });
      }
      if (failures.length) {
        response.content.push({ type: "text", text: failures[0] });
      }
    }
    return response;
  }

  server.registerTool(
    "codex_read_artifact",
    {
      title: "Read a file produced by Codex",
      description:
        "Read one file from a Codex workspace, for artifacts that were too large to inline. " +
        "Images come back as image content, everything else as text.",
      inputSchema: {
        path: z
          .string()
          .min(1)
          .describe(
            "Path to the file, relative to the workspace root or absolute inside it.",
          ),
        max_bytes: z
          .number()
          .optional()
          .describe("Refuse files larger than this. Default 5000000."),
      },
    },
    async (args) => {
      try {
        const file = await readArtifact(args.path, args.max_bytes ?? 5_000_000);
        const content: Content[] = [
          { type: "text", text: `${file.absPath} (${file.bytes} bytes)` },
        ];
        if (file.base64 && file.mimeType?.startsWith("image/")) {
          content.push({
            type: "image",
            data: file.base64,
            mimeType: file.mimeType,
          });
        } else if (file.base64) {
          content.push({
            type: "text",
            text: `Binary file (${file.mimeType}); fetch it via its resource link to get the bytes.`,
          });
        } else {
          content.push({ type: "text", text: file.text ?? "" });
        }
        return { content };
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    "codex_models",
    {
      title: "List the Codex models and reasoning efforts allowed here",
      description:
        "List the model ids and reasoning efforts this server accepts, and the defaults used when " +
        "a task does not choose. Call this before passing model or reasoning_effort to a task tool.",
      inputSchema: {},
    },
    async () => ({ content: [{ type: "text", text: modelsReport() }] }),
  );

  server.registerTool(
    "codex_job_cancel",
    {
      title: "Cancel a running Codex job",
      description:
        "Stop a running job started by codex_run, codex_generate_image or codex_task. The Codex process is " +
        "killed; files it already wrote stay in the workspace and are listed in the job's result, " +
        "which codex_job_result returns marked CANCELLED. Cancelling a finished job does nothing.",
      inputSchema: {
        job_id: z.string().min(1).describe("The job_id of the job to stop."),
      },
    },
    async (args) => {
      const outcome = cancelJob(args.job_id);
      switch (outcome.kind) {
        case "unknown":
          return errorResult(
            `Unknown job "${args.job_id}". It may have expired, or the server restarted.`,
          );
        case "finished":
          return textResult(
            `status: ${outcome.status}\njob_id: ${outcome.job.id}\n\n` +
              "The job already finished, so there was nothing to cancel. Call codex_job_result " +
              "with this job_id to collect its result.",
          );
        case "already_cancelling":
        case "cancelled": {
          // Give the kill a moment to land so the caller usually sees the final
          // state, but never hold the call anywhere near the client timeout.
          await waitForJob(outcome.job, CANCEL_WAIT_SEC);
          const status = jobStatus(outcome.job);
          return textResult(
            `status: ${status === "running" ? "cancelling" : status}\njob_id: ${outcome.job.id}\n` +
              `workspace: ${outcome.job.workspace}\n\n` +
              (status === "running"
                ? "Cancellation was requested and the Codex process is being stopped. "
                : "The job was stopped. ") +
              "Call codex_job_result with this job_id for its output and any files it wrote.",
          );
        }
      }
    },
  );

  server.registerTool(
    "codex_jobs_list",
    {
      title: "List Codex jobs",
      description:
        "List the jobs this server holds, newest first: job_id, tool, status (running, completed, " +
        "failed or cancelled), phase, workspace and elapsed seconds. Finished jobs are kept for " +
        `${Math.round(config.jobRetentionSec / 60)} minutes. Use it to find a job_id to poll or cancel.`,
      inputSchema: {
        status: z
          .enum(["running", "finished", "all"])
          .optional()
          .describe('Which jobs to list. Default "all".'),
      },
    },
    async (args) => {
      const filter = args.status ?? "all";
      const now = Date.now();
      const lines = listJobs()
        .filter((job) => {
          const running = !job.outcome;
          return filter === "all" || (filter === "running") === running;
        })
        .map((job) => {
          const elapsed = Math.round(((job.finishedAt ?? now) - job.startedAt) / 1000);
          // Never the prompt: this is a listing anyone holding the connection can read.
          return (
            `job_id: ${job.id} | tool: ${job.label} | status: ${jobStatus(job)} | ` +
            `phase: ${job.progress?.phase ?? "queued"} | elapsed: ${elapsed}s | workspace: ${job.workspace}`
          );
        });
      return textResult(
        lines.length ? lines.join("\n") : `No ${filter === "all" ? "" : `${filter} `}jobs.`,
      );
    },
  );

  server.registerTool(
    "codex_projects",
    {
      title: "List the local projects codex_task can work on",
      description:
        "List the git projects configured on this computer for codex_task, with the check names " +
        "each one defines and whether it has a setup command, and the GitHub orgs whose " +
        "repositories codex_task may clone on first use. Local paths are not shown.",
      inputSchema: {},
    },
    async () => {
      try {
        return { content: [{ type: "text", text: describeProjects() }] };
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    "codex_task",
    {
      title: "Delegate a coding task on a local git project to Codex",
      description:
        "Have the local Codex CLI work on a configured git project (see codex_projects). Push your " +
        "branch first: the server fetches `ref` from the project's origin into a fresh worktree of " +
        "the local clone, Codex works there inside its sandbox, and the result is Codex's final " +
        "message plus a git patch against the `base:` commit, to apply with `git apply`. Nothing " +
        "is pushed. If Codex takes longer than wait_sec, this returns status: running and a " +
        "job_id; call codex_job_result with it to collect the result.",
      inputSchema: {
        task: z
          .string()
          .min(1)
          .describe("The task for Codex, written as you would to a developer. Passed through as written."),
        project: z
          .string()
          .min(1)
          .describe(
            'Project name from codex_projects, or "<org>/<repo>" for a GitHub repository in an org ' +
              "codex_projects lists as allowed (cloned on first use).",
          ),
        ref: z
          .string()
          .min(1)
          .describe("Branch, tag or commit to fetch from the project's origin and work on."),
        mode: z
          .enum(["edit", "review"])
          .optional()
          .describe('"edit" (default) changes files and returns a patch; "review" is read-only and returns no patch.'),
        acceptance: z
          .string()
          .optional()
          .describe('Acceptance criteria, appended to the task under a "Done when:" line.'),
        checks: z
          .array(z.string())
          .optional()
          .describe(
            "Names of the project's configured checks for Codex to run before finishing. Codex runs " +
              "them inside its sandbox and reports the results; they are not independently verified.",
          ),
        return: z
          .enum(["patch", "summary"])
          .optional()
          .describe('"patch" (default) inlines the patch when small enough; "summary" only links it.'),
        model: z.string().optional().describe(modelDescription),
        reasoning_effort: z.enum(REASONING_EFFORTS).optional().describe(reasoningDescription),
        timeout_sec: z
          .number()
          .optional()
          .describe(`Seconds before Codex is killed. Default ${config.defaultTimeoutSec}.`),
        wait_sec: waitSecSchema,
      },
    },
    async (args, extra) => {
      try {
        // Everything is checked here, so a bad request never becomes a job.
        const checks = [...new Set(args.checks ?? [])];
        const project = resolveProject(args.project, checks);
        validateRef(args.ref);
        validateModel(args.model);
        const job = startJob<ToolResult>(
          "codex_task",
          tasksDir(project.dir),
          async (job) =>
            formatCodingTask(
              await executeCodingTask({
                jobId: job.id,
                project,
                ref: args.ref,
                task: args.task,
                mode: args.mode ?? "edit",
                acceptance: args.acceptance,
                checks,
                returnPatch: (args.return ?? "patch") === "patch",
                model: args.model,
                reasoning_effort: args.reasoning_effort,
                timeout_sec: args.timeout_sec,
                onProgress: (progress) => reportJob(job, progress),
                // codex_job_cancel aborts this: git and Codex are stopped and
                // the worktree is still removed.
                signal: job.signal,
              }),
            ),
        );
        return await respondWithJob(job, clampWait(args.wait_sec), extra.signal);
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  /**
   * Serve workspace files as MCP resources so the resource_link blocks returned
   * by the tools can actually be fetched, instead of the caller needing the file
   * pasted into the response. Reads are confined to the workspace root by
   * readArtifact, exactly like codex_read_artifact.
   */
  // Only when opted in, so the default server offers exactly what v0.2.0 did.
  if (config.mcpAppView) {
    server.registerResource(
      "image-viewer",
      IMAGE_VIEW_URI,
      {
        title: "Codex image viewer",
        description:
          "Shows images generated by codex_generate_image inside the chat.",
        mimeType: MCP_APP_MIME,
      },
      async () => {
        let html: string;
        try {
          html = await fs.readFile(IMAGE_VIEW_FILE, "utf8");
        } catch {
          throw new Error(
            `The in-chat image view has not been built (${IMAGE_VIEW_FILE}). Run "npm run build".`,
          );
        }
        return {
          contents: [
            { uri: IMAGE_VIEW_URI, mimeType: MCP_APP_MIME, text: html },
          ],
        };
      },
    );
  }

  server.registerResource(
    "workspace-file",
    new ResourceTemplate("file:///{+path}", { list: undefined }),
    {
      title: "Codex workspace file",
      description:
        "A file produced by Codex inside the workspace root. Reads outside the root are refused.",
    },
    async (uri) => {
      // fileURLToPath handles drive letters, POSIX roots and percent-encoding.
      // Hand-stripping the leading slash turns an absolute POSIX path into a
      // relative one, which then resolves under the root twice over.
      const target = uriToPath(uri.href);
      const file = await readArtifact(target, 50_000_000);
      return {
        contents: [
          file.base64 && file.mimeType
            ? { uri: uri.href, mimeType: file.mimeType, blob: file.base64 }
            : { uri: uri.href, mimeType: "text/plain", text: file.text ?? "" },
        ],
      };
    },
  );

  return server;
}

# codex-local-mcp

An MCP server that lets an LLM drive the local Codex CLI. Node 20+, TypeScript, ESM,
stdio transport only.

## Commands

```bash
npm install
npm run build     # tsc -> dist/, type-checks ui/, bundles the in-chat view
npm test          # vitest, no Codex CLI or API key required
npm run dev       # tsc --watch
```

Tests run against a **fake Codex** (`test/fake-codex.mjs`) wrapped in a platform-native shim,
so the suite is hermetic. Never make a test depend on the real CLI. The fake writes the prompt
it received to `notes.txt`, which is how tests check what actually reached Codex.

Test tool behaviour through a real MCP client: `createServer()` connected to
`InMemoryTransport.createLinkedPair()` (see `test/image-size.test.ts`). That exercises schema
validation and result formatting, which calling internal functions directly would skip.

## Commits and releases

PR titles must be Conventional Commits (`feat:`, `fix:`, `docs:` ...): PRs are squash-merged
with the title as the commit, and semantic-release derives the next version from those titles.
`feat` is a minor release, `fix`/`perf` a patch, `!` or a `BREAKING CHANGE:` footer a major;
other types release nothing. Releases are tags only, so never hand-edit the `package.json`
version (`0.0.0-development` is intentional). See CONTRIBUTING.md.

## Architecture

One job per module. Keep it that way.

| File | Responsibility |
|---|---|
| `src/index.ts` | Entrypoint: connects the server to stdio. Nothing else. |
| `src/server.ts` | `createServer()`: tool and resource registration, schemas, result formatting. No business logic. |
| `src/codex.ts` | Spawning `codex exec`, timeout, process-tree kill, output capping. |
| `src/workspace.ts` | Workspace resolution (escape-proof) and before/after snapshots. |
| `src/artifacts.ts` | Classifying changed files, inlining images, reading one artifact. |
| `src/preview.ts` | Downscaling oversized images with sharp. |
| `src/open.ts` | Opening a file in the OS viewer. |
| `src/inputs.ts` | Reading, checking and copying `input_images` for `codex_generate_image`. |
| `src/task.ts` | Orchestration: prepare, snapshot, run, diff, report. |
| `src/jobs.ts` | Running tasks detached from the call that started them, and polling for results. |
| `src/projects.ts` | Parsing and validating `CODEX_PROJECTS`, `CODEX_ALLOWED_ORGS`, refs and check names for `codex_task`. |
| `src/gitwork.ts` | git for `codex_task`: clone an allowed-org repo on first use, fetch into a worktree, collect the patch, remove the worktree. Hooks off. |
| `src/coding.ts` | Orchestrating one `codex_task`: worktree, Codex run, patch, cleanup. |
| `src/config.ts` | Environment configuration, read once at import. |
| `src/models.ts` | Model allowlist checks (`validateModel`) and the `codex_models` report. |
| `ui/image-viewer.ts` | The in-chat image view (an MCP App), bundled by `scripts/build-ui.mjs` into `dist/ui/image-viewer.html`. |
| `ui/parse.ts` | Pure parsing of tool results for the view. Unit-tested; no DOM. |

Flow: resolve workspace → start job → snapshot → spawn codex → snapshot → diff → report. The
tool call waits for the job for up to `wait_sec`, then returns either the result or a `job_id`
that `codex_job_result` collects later.

## Invariants

Changing any of these needs a matching test. They are also security properties, documented
in `SECURITY.md`.

- **stdout is the MCP transport.** All human-facing logging goes to `console.error`. A stray
  `console.log` corrupts the protocol stream.
- **The prompt is passed on stdin**, never as a command-line argument. This is what keeps
  prompt text out of the shell.
- **Workspace paths that escape `CODEX_MCP_ROOT` are refused, not clamped.** Same for
  `readArtifact`.
- **Artifacts are discovered by filesystem diff**, not by parsing Codex's output. Do not add
  output parsing; it is brittle and Codex's format is not a contract.
- **Every tool returns a readable error result**, never an unhandled rejection.
- **No tool call blocks longer than `maxWaitSec` (50s).** MCP clients built on the official SDK
  abandon a request at 60 seconds by default, and an image routinely takes longer. Work that
  outlasts the wait keeps running as a job and is collected with `codex_job_result`. A
  cancelled or timed-out call stops the *wait*, never the job.
- **Cancelling a job stops the run, not the job.** `codex_job_cancel` aborts the job's signal
  (a cancellation token in Rust); the run kills the process tree and returns normally with
  `cancelled`, so the job still snapshots, diffs and reports what was written. Never cancel by
  dropping or deleting the job.
- **Validate before starting a job.** Bad sizes and workspace names must fail in the calling
  request, not become a job that fails later.
- **A caller-chosen model goes through `validateModel()`** (Rust: `models::validate`) before a
  job starts. With `CODEX_ALLOWED_MODELS` set, unlisted models are refused, and a default model
  outside the list stops startup. New tools that accept `model` must call it.
- **Concurrent jobs are capped** (`CODEX_MAX_RUNNING_JOBS`). Jobs outlive their calls, so without
  a cap a caller could start Codex processes faster than they finish.
- **Inline budgets are measured in base64 characters, never file bytes.** A raw-byte budget
  understates the payload by a third and lets an image just under the limit produce a larger
  response than one far over it. There is a per-image budget and a per-response total.
- **Anything not inlined is still reachable**, via a `resource_link` plus `resources/read`,
  and carries a note explaining why it was not inlined. Nothing is dropped silently.
- **Never check a path and then re-open that path.** Use `openConfined()`, which validates,
  opens once without following links, verifies the opened file's identity, and hands back a
  handle. Reading by name after checking by name is a race: the name can be repointed in
  between. This applies to previews too, which take bytes rather than a path.
- **Confinement is checked against resolved paths, not lexical ones.** `assertInsideRoot()`
  uses `realpath`, because a symlink or Windows junction inside the root passes a lexical
  check and still points outside.
- **Never let a relative entry onto the child's PATH, and never run the CLI with a task
  workspace as the working directory.** Windows resolves executables against the working
  directory, and Codex can write to its workspace, so either mistake lets a dropped
  `codex.cmd` run outside the sandbox. `CODEX_BIN` is resolved absolutely at startup.
- **Every spawned helper needs an `error` listener.** `try/catch` does not catch a child
  process's asynchronous launch failure, and an unhandled one terminates the server.
- **The in-chat view reads the text the server writes for the model.** `ui/parse.ts` parses
  `status: running`, `job_id:`, `workspace:` and `Image: <path> (<detail>)` lines. Changing
  that output in `src/server.ts` means changing the parser; `test/image-view.test.ts` feeds
  the parser real server results so drift fails a test.
- **The view never treats result data as markup.** Text goes in with `textContent`, and image
  sources are only built for PNG, JPEG, GIF and WebP data. Filenames come from Codex.
- **The view is opt-in (`CODEX_MCP_APP_VIEW`) and must stay off by default.** In Claude
  Desktop's device-connected chats, advertising it (the `_meta.ui` link or the `ui://` resource)
  stopped image calls reaching the server entirely. With the flag off, the server's tools and
  resources match what worked before. Do not flip the default without re-testing there.
- **The view must stay self-contained.** Hosts render it with a policy that blocks the network,
  so the bundle inlines all script and style; it calls tools through the host, never `fetch`.
- **`codex_task` never runs repository code outside the Codex sandbox.** The server runs only
  git, with hooks disabled (`core.hooksPath` beneath the git executable), `core.fsmonitor=false`
  and `--no-ext-diff --no-textconv`. Project `setup` and `checks` are appended to the task text
  for Codex to run inside its sandbox, and their results are labelled "reported by Codex (not
  independently verified)". Do not add a code path that executes them in the server; the
  Codex CLI's `codex sandbox` command was not verifiable on the Windows backends.
- **`codex_task` validates the project, ref and checks before starting a job**, and the ref can
  never be an option, a range or a refspec. `codex_projects` never reveals local paths.
- **Allowed orgs are set only by the owner.** `CODEX_ALLOWED_ORGS` is configuration, never a tool
  argument. A caller names `<org>/<repo>`; the server builds the `https://github.com/` URL itself
  and clones under `CODEX_REPOS_ROOT`, which must stay outside `CODEX_MCP_ROOT`.
- **The TypeScript and Rust services expose the same `codex_task` contract.** Change both, and
  regenerate `native/service/contract.json`; `scripts/test-native.mjs` and
  `test/coding-task.test.ts` check the same behaviour.
- **Input images are read only from the root or an owner-listed folder.** `input_images` paths
  outside `CODEX_MCP_ROOT` need `CODEX_INPUT_IMAGE_DIRS`, which is configuration, never a tool
  argument. Inputs are decoded to prove they are images, read before the job starts, written
  into `inputs/` with server-chosen names before the first snapshot, and attached with
  `--image` placed before the other options so it cannot swallow the trailing `-`. TypeScript
  (`src/inputs.ts`) and Rust (`native/service/src/inputs.rs`) keep the same contract;
  `test/input-images.test.ts` covers it.
- **Resource reads honour the same root confinement as the tools.** `resources/read` goes
  through `readArtifact`, so a path outside `CODEX_MCP_ROOT` is refused.

## Windows specifics

This project is developed on Windows and these were all real bugs. Do not "simplify" them.

- Do **not** use `shell: true`. MCP clients launch servers with a minimal environment where
  Node cannot resolve `cmd.exe`, giving `spawn cmd.exe ENOENT`. Resolve the interpreter
  absolutely via `ComSpec`/`SystemRoot`.
- Quote arguments yourself. Node does not quote for the shell, and paths containing spaces
  (`C:\Users\First Last\...`) silently split into two arguments.
- Wrap the whole `cmd /d /s /c` command line in outer quotes. With `/s`, cmd strips the first
  and last quote of the line, which otherwise corrupts a later argument.
- The child needs an augmented `PATH`: `codex.cmd` re-invokes `node`.
- Killing a timed-out run needs `taskkill /T /F`; Node cannot kill a process tree on Windows.

## Conventions

- Comments explain *why*, especially for the platform workarounds above. Do not remove them.
- Size control belongs in this server, not in the prompt. Codex's built-in `image_gen` tool
  does not accept `quality` or `output_format` as arguments (those are fallback-CLI-only
  controls), and generated PNGs routinely run to several megabytes, so they are essentially
  always too large to inline untouched. Enforce limits in code.
- A requested image `size` is validated for shape only (`WIDTHxHEIGHT` or `auto`). Do not add
  the gpt-image-2 API limits (multiples of 16, a 655,360-pixel minimum): they govern Codex's API
  fallback, not its built-in tool, which has returned an exact 800x600. The server cannot force
  a size, so it reports actual dimensions and flags mismatches instead.
- Prompts sent to Codex are pass-through. Codex is an agent that already knows how to work;
  over-scripting its prompt causes it to take worse paths (an early version instructed it to
  call an image API, which made it ignore its own native image tool).
- No new runtime dependencies without a reason that a reviewer would agree with.

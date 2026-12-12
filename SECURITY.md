# Security Policy

## What this software does

`codex-local-mcp` is an MCP server that lets an LLM run the Codex CLI on your machine.
Codex writes and executes code. **Any client that can call these tools can cause arbitrary
code to run on the host, as the user who started the server.**

Read that sentence again before deploying this anywhere other than your own computer.

## Threat model

### In scope

The server is designed to hold these properties. A reproducible failure of any of them is a
vulnerability; please report it.

| Property | How it is enforced |
|---|---|
| Codex command writes follow the selected sandbox | The default `workspace-write` policy limits writes; the installer uses the stricter `isolated` permission profile |
| Installed Windows execution restricts host reads | A minimal-runtime and workspace permission profile, explicit private-directory denial, and a real startup probe enforce the selected MXC or elevated backend |
| A caller cannot escape the workspace root via the `workspace` argument | `resolveWorkspace()` refuses absolute paths and any path resolving outside the root |
| A file cannot be swapped between the check and the read | `openConfined()` opens once with `O_NOFOLLOW` where supported and compares the opened file's device and inode with what was checked; all reads use that handle |
| Symlinks and Windows junctions cannot be used to escape the root | `assertInsideRoot()` resolves links with `realpath` and checks the real target, on workspace creation, artifact collection and every read |
| A caller cannot read arbitrary files via `codex_read_artifact` or `resources/read` | Both go through `readArtifact()`, which refuses any path resolving outside the root |
| The Codex executable cannot be substituted by workspace contents | `CODEX_BIN` is resolved to an absolute path at startup, relative entries are stripped from the child `PATH`, and the child's working directory is the root rather than the task workspace |
| `input_images` cannot read arbitrary files | A path is accepted only inside the workspace root (through `openConfined()`) or inside a folder the owner listed in `CODEX_INPUT_IMAGE_DIRS`, which is configuration and never a tool argument; with none listed, paths outside the root are refused. Outside the root the file is resolved, opened once without following a final link, and the opened file is checked against the allowed folders before it is read through the handle. Every input must decode as PNG, JPEG, WebP or GIF, whatever its name, and is size-capped before decoding (an upload's base64 length is checked first) |
| `input_images` cannot write outside the workspace | Inputs are copied into `inputs/` of the job's workspace under server-chosen names, never the caller's. The folder is refused if it is a link or junction, and each file is created exclusively. The copy happens before the run's first snapshot, so inputs are never reported as artifacts. The Windows app refuses input folders that overlap the application or its private data |
| A failed helper process cannot take down the server | `taskkill` and the image viewer both handle the asynchronous `error` event |
| Callers cannot choose a model outside `CODEX_ALLOWED_MODELS` | One shared check refuses an unlisted `model` before a job starts; a default model outside the list stops the server at startup |
| Callers cannot start unbounded numbers of Codex processes | Tasks run as jobs that outlive their calls, so concurrent jobs are capped at `CODEX_MAX_RUNNING_JOBS` (default 4); further starts are refused |
| The in-chat image view cannot run code from a result | It inserts text with `textContent`, builds image sources only for PNG, JPEG, GIF and WebP data, loads nothing from the network, and runs in the host's sandbox; it can only call this server's own tools, which keep their confinement |
| Runaway output cannot exhaust server memory | Both streams are buffered head-and-tail with a fixed budget while draining |
| Prompt text cannot break out into the host shell | The prompt is passed to Codex on **stdin**, never as a command-line argument |
| A hung or runaway Codex run cannot persist | Timeout kills the whole process tree (`taskkill /T` on Windows, process group kill elsewhere) |
| Tool output cannot exhaust the caller's context | Output is capped; oversized images are downscaled into previews |
| `codex_task` runs no repository code outside the Codex sandbox | The server itself only runs git: `fetch`, `rev-parse`, `worktree add/remove/prune`, `add -A` and `diff`. Every git call disables hooks (`core.hooksPath` points beneath the git executable, where no hook can exist), turns off `core.fsmonitor`, and diffs with `--no-ext-diff --no-textconv`. git is an absolute executable, spawned without a shell |
| `codex_task` setup and check commands run only inside the Codex sandbox | They are caller-chosen repository code, so the server never executes them. They are appended to the task (`First run: ...`, `Before finishing, run these checks and report pass/fail: ...`) and Codex runs them under its own sandbox. Results are labelled "reported by Codex (not independently verified)" |
| `codex_task` cannot fetch arbitrary refspecs or reach local paths | Projects are only those in `CODEX_PROJECTS`, plus `<org>/<repo>` for orgs in `CODEX_ALLOWED_ORGS`. For those, the caller names only the org and repository (`^[A-Za-z0-9][A-Za-z0-9-]{0,38}$` and `^[A-Za-z0-9._-]{1,100}$`); the server builds the URL, always `https://github.com/<org>/<repo>.git`, so the user's credentials only go to github.com for orgs the user allowed. No tool can add an org. The clone is made under `CODEX_REPOS_ROOT`, which must be outside the workspace root so no task can change its `.git/config`, with `--no-checkout`, in a temporary folder renamed into place on success. `ref` must match `^[A-Za-z0-9._/-]{1,200}$`, with no leading `-` and no `..`, so it cannot be an option, a range or a refspec that writes local refs. Project and check names match `^[A-Za-z0-9._-]{1,64}$` and cannot be `.` or `..`. `codex_projects` never shows local paths |
| `codex_task` gives Codex no git credentials and pushes nothing | The fetch runs in the server with the user's credentials before Codex starts, and Codex works in a detached worktree. Reads are limited only by the selected sandbox: `workspace-write` permits reading the host, `isolated` does not |

### Out of scope

These are inherent to what the tool is, not bugs:

- **Codex executes code inside the workspace.** That is the entire purpose. Scripts it writes
  can consume CPU, disk and network within the sandbox.
- **Network access is enabled by default** (`CODEX_NETWORK_ACCESS=true`), because image
  generation and package installation need it. Code Codex runs can therefore make outbound
  requests. Set `CODEX_NETWORK_ACCESS=false` to deny this.
- **Prompt injection.** If you ask Codex to process untrusted content (a downloaded page, a
  third-party repository), that content may influence what Codex does within its sandbox.
  Treat any workspace that has touched untrusted input as untrusted.
- **The sandbox is the Codex CLI's sandbox.** This project configures it; it does not
  implement it. Sandbox escapes belong to the upstream Codex CLI.
- **`codex_task` check results are not verified.** Codex is asked to run the checks and report
  them, so a result can be wrong. Treat the returned patch like any contribution and run your
  own CI on it. Running checks through the Codex CLI's standalone `codex sandbox` command was
  considered, but its behaviour with the Windows MXC and elevated backends and the `isolated`
  permission profile could not be verified, so the server does not run repository code itself.
- **An allowed org exposes every repository in it.** Anyone who can call `codex_task` can have
  any repository in an allowed org cloned to this computer and given to Codex. Allow only orgs
  whose repositories every authorized client may see. Clones are kept for reuse; delete a folder
  under `CODEX_REPOS_ROOT` to remove one.
- **`codex_task` shares a package cache per project.** `CODEX_MCP_ROOT/.cache/<project>` is
  writable by every task on that project, so one task can influence what a later task installs.
- **`codex_task` worktrees live under the workspace root.** A `codex_run` call whose workspace
  is `tasks/<project>` can see and change them while a task runs. Every client is the same
  owner (see the deployment guidance), so this is not a boundary between callers.
- **Secrets in the environment are visible to Codex.** Anything you put in the server's `env`
  (for example `OPENAI_API_KEY`) is inherited by the code Codex runs. Pass only what is needed.

## Deployment guidance

- **Stdio is the default.** HTTP mode requires an administrator password and OAuth authorization.
  Use an HTTPS reverse proxy for public access. See [remote setup](README.md#remote-access-with-oauth).
- **Remote access grants code execution.** Every authorized client uses the same local account,
  workspace root, artifacts, and jobs. This is a single-owner service, without tenant isolation.
- **OAuth protects every MCP request.** The server issues resource-bound access tokens after browser login
  and PKCE validation. Codes expire after 60 seconds and can be used once.
  Access tokens expire after 15 minutes. Refresh tokens rotate within a 24-hour authorization lifetime.
  Refresh token reuse and revocation invalidate all tokens in the same family.
- **Login approval requires browser binding.** Login forms expire after five minutes and require an HttpOnly,
  SameSite cookie. HTTPS origins use Secure cookies. Login attempts have a per-IP rate limit.
  The password is hashed with scrypt in memory and excluded from Codex subprocess environments.
- **Codex login stays local.** HTTP startup and MCP requests check CLI login status.
  Successful checks are cached for 30 seconds. This does not verify credentials with OpenAI.
- **Restart revokes remote access.** Clients, authorization codes, and tokens are held in bounded memory stores.
  Clients must register and sign in again after a restart.
  The Windows native service instead saves clients and SHA-256 token fingerprints in its private directory,
  for a 30-day sign-in that survives updates. A changed username, password, or origin discards them.
- **Tunnel activation is explicit.** `npm run start:tunnel` or `CODEX_MCP_TUNNEL=quick` publishes the OAuth-protected service.
  The connector targets IPv4 loopback. Activation waits for a public URL and an established connection.
  The server closes its listener if the connector exits. Shutdown stops both processes.
  Connector processes receive only selected operating system and network environment settings.
  A temporary empty configuration prevents existing named tunnel settings from changing the destination.
- **Interactive login setup is session-only.** Password input is hidden and is not written to a credential file.
  Environment variables can provide credentials for unattended startup.
- **Windows configuration secrets use DPAPI.** The desktop configuration app encrypts MCP passwords and tunnel tokens for the current Windows user.
  Its data directory permits the current user and SYSTEM. The sandbox has an explicit deny rule for that directory.
  The app uses a separate Codex home and passes a limited environment to server processes.
- **Installed execution is checked before exposure.** A native Codex sandbox probe must permit workspace writes and refuse private reads and writes.
  When command networking is disabled, the probe must also refuse a local test connection.
  MXC or elevated setup errors stop startup. There is no automatic fallback to unelevated or full access.
- **Isolation is provided by the Codex native process sandbox.** The CLI and selected Windows backend enforce its permissions.
  Windows, Codex, and runtime updates remain necessary. Required runtime folders are readable by design.
- **Installer integrity is recorded.** Bundled Cloudflare downloads use pinned SHA256 values and
  require a valid publisher signature. Codex packages use npm integrity verification.
  Each release has a SHA256 file and a source and version manifest.
  The setup EXE has no Windows Authenticode signature. Verify its SHA256 before the first install.
- **Updates are signed.** The Windows app verifies Minisign update metadata with a pinned public key,
  then checks the installer's size, SHA256, version, and repository before it runs setup.
- **Give it its own workspace root.** Point `CODEX_MCP_ROOT` at a dedicated directory, not at
  your source tree or home directory.
- **Prefer a machine you can rebuild.** For untrusted workloads, run it in a VM or container.

## Reporting a vulnerability

Please **do not open a public issue** for a security problem.

Use GitHub's private vulnerability reporting on this repository:
**Security → Report a vulnerability**.

Include what you did, what happened, what you expected, and the smallest reproduction you
have. We aim to acknowledge within 7 days and to agree a disclosure timeline with you.

## Supported versions

Only the **latest release** receives security fixes. Fixes are released as soon as they
merge, as a patch release, and are never backported to older versions. The project is pre-1.0,
so upgrade to the newest tag rather than pinning an old one.

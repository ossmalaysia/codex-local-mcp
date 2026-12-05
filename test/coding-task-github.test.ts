import { describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
// @ts-expect-error - plain JS test helper
import { installFakeCodex, makeRoot } from "./setup-fake-codex.mjs";
import { resultText, useMcpClient } from "./mcp-client.js";

/**
 * codex_task on "<org>/<repo>" from CODEX_ALLOWED_ORGS, hermetically: a global
 * git config rewrites https://github.com/ to a folder of bare repositories, so
 * the server's fixed github.com URL is cloned from disk. No network.
 */
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "codex-mcp-gh-"));
const hub = path.join(scratch, "hub");
const gitId = ["-c", "user.name=Test", "-c", "user.email=test@example.com", "-c", "init.defaultBranch=main", "-c", "core.autocrlf=false"];
const run = (cwd: string, ...args: string[]) =>
  execFileSync("git", [...gitId, ...args], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });

const origin = path.join(hub, "acme", "widget.git");
fs.mkdirSync(path.dirname(origin), { recursive: true });
run(scratch, "init", "-q", "--bare", origin);
const seed = path.join(scratch, "seed");
run(scratch, "init", "-q", seed);
fs.writeFileSync(path.join(seed, "README.md"), "# Widget\n");
run(seed, "add", "-A");
run(seed, "commit", "-q", "-m", "initial");
run(seed, "push", "-q", origin, "HEAD:refs/heads/main");

const gitconfig = path.join(scratch, "gitconfig");
const hubUrl = `file://${hub.replace(/\\/g, "/").replace(/^([A-Za-z]):/, "/$1:")}/`;
fs.writeFileSync(gitconfig, `[url "${hubUrl}"]\n\tinsteadOf = https://github.com/\n[protocol "file"]\n\tallow = always\n`);
process.env.GIT_CONFIG_GLOBAL = gitconfig;

const root: string = makeRoot();
const repos = path.join(scratch, "repos");
process.env.CODEX_MCP_ROOT = root;
process.env.CODEX_BIN = installFakeCodex();
process.env.CODEX_TIMEOUT_SEC = "30";
process.env.CODEX_PROJECTS = "";
process.env.CODEX_ALLOWED_ORGS = " Acme , other-org,acme";
process.env.CODEX_REPOS_ROOT = repos;

const { call } = useMcpClient("coding-task-github-test");

describe("codex_task with allowed GitHub orgs", () => {
  it("lists the allowed orgs without local paths", async () => {
    const listed = resultText(await call("codex_projects", {}));
    expect(listed).toContain("allowed GitHub orgs: acme, other-org");
    expect(listed).toContain('"<org>/<repo>"');
    expect(listed).not.toContain(repos);
  });

  it("clones on first use, reuses the clone, and returns a patch", async () => {
    const first = await call("codex_task", { project: "Acme/Widget", ref: "main", task: "EDIT_REPO", wait_sec: 30 });
    expect(first.isError).toBe(false);
    const text = resultText(first);
    expect(text).toContain("status: completed");
    expect(text).toContain("project: acme/widget");
    expect(text).toContain("+Edited by fake codex.");
    expect(text).not.toContain(repos);
    const clone = path.join(repos, "acme", "widget");
    expect(fs.existsSync(path.join(clone, ".git"))).toBe(true);
    // Tasks and caches for org repos sit apart from configured project names.
    expect(fs.existsSync(path.join(root, "tasks", "@github", "acme", "widget"))).toBe(true);
    // No half-made clone is left beside it, and the worktree is gone.
    expect(fs.readdirSync(path.join(repos, "acme"))).toEqual(["widget"]);
    expect(run(clone, "worktree", "list", "--porcelain").match(/^worktree /gm)).toHaveLength(1);

    // A new commit upstream reaches the next task through fetch, not a re-clone.
    fs.writeFileSync(path.join(seed, "second.txt"), "two\n");
    run(seed, "add", "-A");
    run(seed, "commit", "-q", "-m", "second");
    run(seed, "push", "-q", origin, "HEAD:refs/heads/main");
    const second = await call("codex_task", { project: "acme/widget.git", ref: "main", task: "EDIT_REPO", wait_sec: 30 });
    expect(second.isError).toBe(false);
    expect(resultText(second)).toContain(`base: ${run(seed, "rev-parse", "HEAD").trim()}`);
  });

  it("reports a repository that does not exist as a readable failure", async () => {
    const result = await call("codex_task", { project: "acme/missing", ref: "main", task: "x", wait_sec: 30 });
    expect(result.isError).toBe(true);
    expect(resultText(result)).toContain("Could not clone https://github.com/acme/missing.git");
    expect(fs.existsSync(path.join(repos, "acme", "missing"))).toBe(false);
    expect(fs.readdirSync(path.join(repos, "acme")).filter((n) => n.startsWith(".clone-"))).toEqual([]);
  });

  it("refuses repositories outside the allowed orgs, bad names and checks before any job", async () => {
    const cases: Array<[Record<string, unknown>, string]> = [
      [{ project: "evil/widget" }, "not in an allowed GitHub org. Allowed orgs: acme, other-org."],
      [{ project: "acme/../x" }, "Invalid repository"],
      [{ project: "acme/a/b" }, "Invalid repository"],
      [{ project: "-acme/x" }, "Invalid repository"],
      [{ project: "acme/.git" }, "Invalid repository"],
      [{ project: "acme/widget", checks: ["test"] }, "has no configured checks"],
      [{ project: "nope" }, 'use "<org>/<repo>"'],
    ];
    for (const [args, message] of cases) {
      const result = await call("codex_task", { ref: "main", task: "x", ...args });
      expect(result.isError, JSON.stringify(args)).toBe(true);
      expect(resultText(result)).toContain(message);
      expect(resultText(result)).not.toContain("job_id");
    }
    expect(fs.existsSync(path.join(repos, "evil"))).toBe(false);
  });

  it("validates CODEX_ALLOWED_ORGS", async () => {
    const { parseOrgs } = await import("../src/projects.js");
    expect(parseOrgs("")).toEqual({ ok: true, orgs: [] });
    expect(parseOrgs("B, a ,b")).toEqual({ ok: true, orgs: ["a", "b"] });
    for (const bad of ["-x", "a_b", "a/b", "x".repeat(40), "github.com/acme"]) {
      expect(parseOrgs(bad).ok, bad).toBe(false);
    }
  });
});

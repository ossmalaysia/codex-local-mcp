import fs from "node:fs";
import path from "node:path";
import { config } from "./config.js";

/**
 * Local git projects that codex_task may work on, from CODEX_PROJECTS:
 *
 *   {"<name>": {"path": "<absolute clone>", "setup": "<cmd>", "checks": {"<check>": "<cmd>"}}}
 *
 * The desktop app writes exactly this shape. A malformed value must never stop
 * the server: it is reported, readably, by the two tools that need it.
 */

export interface Project {
  name: string;
  /** Absolute path to the user's clone. Never shown to callers. */
  path: string;
  setup?: string;
  checks: Record<string, string>;
  /**
   * Folder for this project's tasks and cache, relative to tasks/ and .cache/.
   * The name for a configured project; "@github/<org>/<repo>" for a repository
   * from an allowed org. "@" is not a valid project name character, so the two
   * can never share a folder.
   */
  dir: string;
  /**
   * Set for a repository from an allowed org: the clone URL, fixed to
   * github.com. The clone is made on first use, inside the job.
   */
  remote?: string;
}

export type ProjectConfig =
  | { ok: true; projects: Map<string, Project> }
  | { ok: false; error: string };

/** Project and check names become path segments and prompt labels. */
const NAME_CHARS = /^[A-Za-z0-9._-]{1,64}$/;
/** "." and ".." match the characters but would climb out as a path segment. */
export function validName(name: string): boolean {
  return NAME_CHARS.test(name) && name !== "." && name !== "..";
}

/**
 * Refs reach git as an argument. No leading "-" (an option), no ".." (a range
 * or a path climb), and no ":" or "+" (a refspec that writes local refs).
 */
const REF = /^[A-Za-z0-9._/-]{1,200}$/;

export class ProjectError extends Error {}

export function parseProjects(raw: string): ProjectConfig {
  if (!raw.trim()) return { ok: true, projects: new Map() };
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return { ok: false, error: "CODEX_PROJECTS is not valid JSON." };
  }
  if (!isObject(value)) {
    return { ok: false, error: "CODEX_PROJECTS must be a JSON object of project names." };
  }
  const projects = new Map<string, Project>();
  // Sorted, here and for checks, so both implementations list them identically.
  for (const [name, entry] of Object.entries(value).sort(byKey)) {
    const fail = (why: string): ProjectConfig => ({
      ok: false,
      error: `CODEX_PROJECTS: project "${name.slice(0, 64)}" ${why}`,
    });
    if (!validName(name)) return fail("has an invalid name; use 1-64 letters, digits, '.', '_' or '-'.");
    if (!isObject(entry)) return fail("must be an object with a \"path\".");
    for (const key of Object.keys(entry)) {
      if (!["path", "setup", "checks"].includes(key)) return fail(`has an unknown field "${key}".`);
    }
    if (typeof entry.path !== "string" || !path.isAbsolute(entry.path)) {
      return fail("needs \"path\": an absolute path to a local git clone.");
    }
    if (entry.setup !== undefined && (typeof entry.setup !== "string" || !entry.setup.trim())) {
      return fail("has a \"setup\" that is not a non-empty string.");
    }
    const checks: Record<string, string> = {};
    if (entry.checks !== undefined) {
      if (!isObject(entry.checks)) return fail("has \"checks\" that is not an object of commands.");
      for (const [check, command] of Object.entries(entry.checks).sort(byKey)) {
        if (!validName(check)) return fail(`has an invalid check name "${check.slice(0, 64)}".`);
        if (typeof command !== "string" || !command.trim()) {
          return fail(`has check "${check}" whose command is not a non-empty string.`);
        }
        checks[check] = command;
      }
    }
    projects.set(name, {
      name,
      path: path.resolve(entry.path),
      setup: entry.setup as string | undefined,
      checks,
      dir: name,
    });
  }
  return { ok: true, projects };
}

/** Code-unit order, which matches the Rust service's byte order for these ASCII names. */
function byKey([a]: [string, unknown], [b]: [string, unknown]): number {
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Parsed once: config is read once at import, so the value cannot change. */
let parsed: ProjectConfig | undefined;
export function loadProjects(): Map<string, Project> {
  parsed ??= parseProjects(config.projectsJson);
  if (!parsed.ok) throw new ProjectError(parsed.error);
  return parsed.projects;
}

/**
 * GitHub organisations (or users) from CODEX_ALLOWED_ORGS, whose repositories
 * codex_task may clone on first use as "<org>/<repo>". Comma-separated. Only
 * the owner of this computer sets it: there is no tool that adds an org, so a
 * caller can never widen what the server clones or fetches with the user's
 * credentials. Kept lower case: GitHub names are case-insensitive.
 */
export type OrgConfig = { ok: true; orgs: string[] } | { ok: false; error: string };

/** GitHub's own rule for user and organisation names. */
const ORG = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
/** GitHub repository names: letters, digits, ".", "_" and "-", at most 100. */
const REPO = /^[A-Za-z0-9._-]{1,100}$/;

export function parseOrgs(raw: string): OrgConfig {
  const orgs: string[] = [];
  for (const entry of raw.split(",")) {
    const org = entry.trim();
    if (!org) continue;
    if (!ORG.test(org)) {
      return {
        ok: false,
        error: `CODEX_ALLOWED_ORGS: "${org.slice(0, 64)}" is not a GitHub organisation or user name.`,
      };
    }
    const lower = org.toLowerCase();
    if (!orgs.includes(lower)) orgs.push(lower);
  }
  // Code-unit order, matching the Rust service's byte order (not locale order).
  return { ok: true, orgs: orgs.sort((a, b) => (a === b ? 0 : a < b ? -1 : 1)) };
}

let parsedOrgs: OrgConfig | undefined;
export function loadOrgs(): string[] {
  parsedOrgs ??= parseOrgs(config.allowedOrgs);
  if (!parsedOrgs.ok) throw new ProjectError(parsedOrgs.error);
  return parsedOrgs.orgs;
}

/**
 * "<org>/<repo>" for a repository in an allowed org. The clone lives under
 * CODEX_REPOS_ROOT, which must be outside the workspace root: a clone there
 * could be changed by any codex_run, and its .git/config decides where the next
 * fetch sends the user's credentials.
 */
function resolveGitHubRepo(name: string, checks: string[]): Project {
  const orgs = loadOrgs();
  const shown = name.slice(0, 200);
  const match = /^([^/]+)\/([^/]+)$/.exec(name);
  if (!match || !ORG.test(match[1]) || !REPO.test(match[2]) || match[2] === "." || match[2] === "..") {
    throw new ProjectError(`Invalid repository "${shown}": use "<org>/<repo>" as on GitHub.`);
  }
  const org = match[1].toLowerCase();
  // ".git" is the clone URL's suffix, not part of the name.
  const repo = match[2].toLowerCase().replace(/\.git$/, "");
  if (!repo || repo === "." || repo === "..") {
    throw new ProjectError(`Invalid repository "${shown}": use "<org>/<repo>" as on GitHub.`);
  }
  if (!orgs.includes(org)) {
    throw new ProjectError(
      `Repository "${shown}" is not in an allowed GitHub org. ` +
        (orgs.length
          ? `Allowed orgs: ${orgs.join(", ")}.`
          : "No orgs are allowed (CODEX_ALLOWED_ORGS); the owner of this computer sets them."),
    );
  }
  if (checks.length) {
    throw new ProjectError(
      `Repository "${org}/${repo}" has no configured checks. Put the commands to run in "acceptance" instead.`,
    );
  }
  const root = config.reposRoot;
  const inside = (child: string, parent: string) => {
    const rel = path.relative(parent, child);
    return !rel || (!rel.startsWith("..") && !path.isAbsolute(rel));
  };
  if (inside(root, config.root) || inside(config.root, root)) {
    throw new ProjectError("CODEX_REPOS_ROOT must be outside the workspace root (CODEX_MCP_ROOT).");
  }
  return {
    name: `${org}/${repo}`,
    path: path.join(root, org, repo),
    checks: {},
    dir: path.join("@github", org, repo),
    remote: `https://github.com/${org}/${repo}.git`,
  };
}

export function validateRef(ref: string): void {
  if (!REF.test(ref) || ref.startsWith("-") || ref.includes("..") || ref.endsWith("/") || ref.endsWith(".lock")) {
    throw new ProjectError(
      `Invalid ref "${ref.slice(0, 200)}": use a branch, tag or commit made of letters, digits and . _ / -, ` +
        "not starting with '-' and without '..'.",
    );
  }
}

/** Look up a project and its requested checks, failing before any job starts. */
export function resolveProject(name: string, checks: string[] = []): Project {
  if (name.includes("/")) return resolveGitHubRepo(name, checks);
  const projects = loadProjects();
  const project = projects.get(name);
  if (!project) {
    const known = [...projects.keys()];
    throw new ProjectError(
      `Unknown project "${name.slice(0, 64)}". ` +
        (known.length ? `Configured projects: ${known.join(", ")}.` : "No projects are configured (CODEX_PROJECTS).") +
        (loadOrgs().length ? ' For a repository in an allowed GitHub org, use "<org>/<repo>".' : ""),
    );
  }
  for (const check of checks) {
    if (!Object.hasOwn(project.checks, check)) {
      const known = Object.keys(project.checks);
      throw new ProjectError(
        `Unknown check "${check.slice(0, 64)}" for project "${name}". ` +
          (known.length ? `Configured checks: ${known.join(", ")}.` : "This project has no checks configured."),
      );
    }
  }
  // Stated without the path: callers never learn where the clone lives.
  let isDir = false;
  try {
    isDir = fs.statSync(project.path).isDirectory();
  } catch {
    // Reported below.
  }
  if (!isDir) throw new ProjectError(`Project "${name}" points to a folder that does not exist on this computer.`);
  return project;
}

/** What codex_projects shows: names and capabilities, never local paths. */
export function describeProjects(): string {
  const projects = loadProjects();
  const orgs = loadOrgs();
  if (!projects.size && !orgs.length) {
    return (
      "No projects are configured. Add local git clones to CODEX_PROJECTS, or allow GitHub orgs " +
      "with CODEX_ALLOWED_ORGS, to use codex_task."
    );
  }
  const sections = [...projects.values()].map((p) => {
    const checks = Object.keys(p.checks);
    return [
      `project: ${p.name}`,
      `checks: ${checks.length ? checks.join(", ") : "(none)"}`,
      `setup: ${p.setup ? "defined" : "none"}`,
    ].join("\n");
  });
  if (orgs.length) {
    sections.push(
      `allowed GitHub orgs: ${orgs.join(", ")}\n` +
        'Use project "<org>/<repo>" for any repository in these orgs. It is cloned from github.com ' +
        "on first use; it has no setup or checks, so put commands to run in acceptance.",
    );
  }
  return sections.join("\n\n");
}

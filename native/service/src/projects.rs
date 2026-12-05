//! Local git projects that codex_task may work on, from CODEX_PROJECTS:
//! `{"<name>": {"path": "<absolute clone>", "setup": "<cmd>", "checks": {"<check>": "<cmd>"}}}`.
//! The desktop app writes exactly this shape. A malformed value never stops the
//! service: it is reported, readably, by the two tools that need it.
use anyhow::{Result, bail, ensure};
use serde_json::Value;
use std::{
    collections::BTreeMap,
    path::{Path, PathBuf},
};

#[derive(Clone, Debug)]
pub struct Project {
    pub name: String,
    /// Absolute path to the user's clone. Never shown to callers.
    pub path: PathBuf,
    pub setup: Option<String>,
    /// Sorted by name, as codex_projects lists them in both implementations.
    pub checks: Vec<(String, String)>,
    /// Folder for this project's tasks and cache, relative to tasks/ and
    /// .cache/. The name for a configured project; "@github/<org>/<repo>" for a
    /// repository from an allowed org. "@" is not a valid project name
    /// character, so the two can never share a folder.
    pub dir: String,
    /// Set for a repository from an allowed org: the clone URL, fixed to
    /// github.com. The clone is made on first use, inside the job.
    pub remote: Option<String>,
}

pub type Projects = BTreeMap<String, Project>;

/// Project and check names become path segments and prompt labels. "." and
/// ".." match the characters but would climb out as a path segment.
pub fn valid_name(name: &str) -> bool {
    (1..=64).contains(&name.len())
        && name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b))
        && name != "."
        && name != ".."
}

/// Refs reach git as an argument. No leading "-" (an option), no ".." (a range
/// or a path climb), and no ":" or "+" (a refspec that writes local refs).
pub fn validate_ref(reference: &str) -> Result<()> {
    let shown: String = reference.chars().take(200).collect();
    ensure!(
        (1..=200).contains(&reference.len())
            && reference
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"._/-".contains(&b))
            && !reference.starts_with('-')
            && !reference.contains("..")
            && !reference.ends_with('/')
            && !reference.ends_with(".lock"),
        "Invalid ref \"{shown}\": use a branch, tag or commit made of letters, digits and . _ / -, not starting with '-' and without '..'."
    );
    Ok(())
}

pub fn parse(raw: &str) -> Result<Projects, String> {
    if raw.trim().is_empty() {
        return Ok(Projects::new());
    }
    let value: Value =
        serde_json::from_str(raw).map_err(|_| "CODEX_PROJECTS is not valid JSON.".to_owned())?;
    let Some(entries) = value.as_object() else {
        return Err("CODEX_PROJECTS must be a JSON object of project names.".into());
    };
    let mut projects = Projects::new();
    for (name, entry) in entries {
        let shown: String = name.chars().take(64).collect();
        let fail = |why: &str| Err(format!("CODEX_PROJECTS: project \"{shown}\" {why}"));
        if !valid_name(name) {
            return fail("has an invalid name; use 1-64 letters, digits, '.', '_' or '-'.");
        }
        let Some(entry) = entry.as_object() else {
            return fail("must be an object with a \"path\".");
        };
        if let Some(key) = entry
            .keys()
            .find(|k| !["path", "setup", "checks"].contains(&k.as_str()))
        {
            return fail(&format!("has an unknown field \"{key}\"."));
        }
        let path = match entry.get("path").and_then(Value::as_str) {
            Some(p) if PathBuf::from(p).is_absolute() => PathBuf::from(p),
            _ => return fail("needs \"path\": an absolute path to a local git clone."),
        };
        let setup = match entry.get("setup") {
            None => None,
            Some(Value::String(s)) if !s.trim().is_empty() => Some(s.clone()),
            Some(_) => return fail("has a \"setup\" that is not a non-empty string."),
        };
        let mut checks = Vec::new();
        match entry.get("checks") {
            None => {}
            Some(Value::Object(map)) => {
                for (check, command) in map {
                    if !valid_name(check) {
                        let shown: String = check.chars().take(64).collect();
                        return fail(&format!("has an invalid check name \"{shown}\"."));
                    }
                    match command.as_str() {
                        Some(c) if !c.trim().is_empty() => checks.push((check.clone(), c.into())),
                        _ => {
                            return fail(&format!(
                                "has check \"{check}\" whose command is not a non-empty string."
                            ));
                        }
                    }
                }
            }
            Some(_) => return fail("has \"checks\" that is not an object of commands."),
        }
        checks.sort();
        projects.insert(
            name.clone(),
            Project {
                name: name.clone(),
                path,
                setup,
                checks,
                dir: name.clone(),
                remote: None,
            },
        );
    }
    Ok(projects)
}

/// GitHub's own rule for user and organisation names.
fn valid_org(org: &str) -> bool {
    (1..=39).contains(&org.len())
        && org.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
        && !org.starts_with('-')
}
/// GitHub repository names: letters, digits, ".", "_" and "-", at most 100.
fn valid_repo(repo: &str) -> bool {
    (1..=100).contains(&repo.len())
        && repo
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b))
        && repo != "."
        && repo != ".."
}

/// GitHub organisations (or users) from CODEX_ALLOWED_ORGS, whose repositories
/// codex_task may clone on first use as "<org>/<repo>". Comma-separated. Only
/// the owner of this computer sets it: there is no tool that adds an org, so a
/// caller can never widen what the service clones or fetches with the user's
/// credentials. Kept lower case and sorted: GitHub names are case-insensitive.
pub fn parse_orgs(raw: &str) -> Result<Vec<String>, String> {
    let mut orgs = Vec::new();
    for org in raw.split(',').map(str::trim).filter(|o| !o.is_empty()) {
        if !valid_org(org) {
            let shown: String = org.chars().take(64).collect();
            return Err(format!(
                "CODEX_ALLOWED_ORGS: \"{shown}\" is not a GitHub organisation or user name."
            ));
        }
        let lower = org.to_ascii_lowercase();
        if !orgs.contains(&lower) {
            orgs.push(lower);
        }
    }
    orgs.sort();
    Ok(orgs)
}

/// Where repositories from allowed orgs may be cloned, and what is allowed.
pub struct Orgs<'a> {
    pub orgs: &'a Result<Vec<String>, String>,
    /// CODEX_REPOS_ROOT.
    pub repos: &'a Path,
    /// CODEX_MCP_ROOT, which the clones must stay outside.
    pub root: &'a Path,
}

/// "<org>/<repo>" for a repository in an allowed org. The clone lives under
/// CODEX_REPOS_ROOT, which must be outside the workspace root: a clone there
/// could be changed by any codex_run, and its .git/config decides where the
/// next fetch sends the user's credentials.
fn resolve_github(orgs: &Orgs, name: &str, checks: &[String]) -> Result<Project> {
    let allowed = orgs.orgs.as_ref().map_err(|e| anyhow::anyhow!("{e}"))?;
    let shown: String = name.chars().take(200).collect();
    let invalid =
        || anyhow::anyhow!("Invalid repository \"{shown}\": use \"<org>/<repo>\" as on GitHub.");
    let (org, repo) = name.split_once('/').ok_or_else(invalid)?;
    ensure!(
        !repo.contains('/') && valid_org(org) && valid_repo(repo),
        invalid()
    );
    let org = org.to_ascii_lowercase();
    // ".git" is the clone URL's suffix, not part of the name.
    let lower = repo.to_ascii_lowercase();
    let repo = lower.strip_suffix(".git").unwrap_or(&lower).to_owned();
    ensure!(!repo.is_empty() && repo != "." && repo != "..", invalid());
    if !allowed.contains(&org) {
        if allowed.is_empty() {
            bail!(
                "Repository \"{shown}\" is not in an allowed GitHub org. No orgs are allowed (CODEX_ALLOWED_ORGS); the owner of this computer sets them."
            );
        }
        bail!(
            "Repository \"{shown}\" is not in an allowed GitHub org. Allowed orgs: {}.",
            allowed.join(", ")
        );
    }
    ensure!(
        checks.is_empty(),
        "Repository \"{org}/{repo}\" has no configured checks. Put the commands to run in \"acceptance\" instead."
    );
    let repos = std::path::absolute(orgs.repos)?;
    let root = std::path::absolute(orgs.root)?;
    ensure!(
        !repos.starts_with(&root) && !root.starts_with(&repos),
        "CODEX_REPOS_ROOT must be outside the workspace root (CODEX_MCP_ROOT)."
    );
    Ok(Project {
        name: format!("{org}/{repo}"),
        path: repos.join(&org).join(&repo),
        setup: None,
        checks: vec![],
        dir: format!("@github/{org}/{repo}"),
        remote: Some(format!("https://github.com/{org}/{repo}.git")),
    })
}

/// Look up a project and its requested checks, failing before any job starts.
pub fn resolve(
    projects: &Result<Projects, String>,
    orgs: &Orgs,
    name: &str,
    checks: &[String],
) -> Result<Project> {
    if name.contains('/') {
        return resolve_github(orgs, name, checks);
    }
    let projects = projects.as_ref().map_err(|e| anyhow::anyhow!("{e}"))?;
    let shown: String = name.chars().take(64).collect();
    let Some(project) = projects.get(name) else {
        let hint = match orgs.orgs {
            Ok(o) if !o.is_empty() => {
                " For a repository in an allowed GitHub org, use \"<org>/<repo>\"."
            }
            Ok(_) => "",
            Err(e) => bail!("{e}"),
        };
        if projects.is_empty() {
            bail!(
                "Unknown project \"{shown}\". No projects are configured (CODEX_PROJECTS).{hint}"
            );
        }
        bail!(
            "Unknown project \"{shown}\". Configured projects: {}.{hint}",
            projects.keys().cloned().collect::<Vec<_>>().join(", ")
        );
    };
    for check in checks {
        if !project.checks.iter().any(|(c, _)| c == check) {
            let shown: String = check.chars().take(64).collect();
            if project.checks.is_empty() {
                bail!(
                    "Unknown check \"{shown}\" for project \"{name}\". This project has no checks configured."
                );
            }
            bail!(
                "Unknown check \"{shown}\" for project \"{name}\". Configured checks: {}.",
                project
                    .checks
                    .iter()
                    .map(|(c, _)| c.as_str())
                    .collect::<Vec<_>>()
                    .join(", ")
            );
        }
    }
    // Stated without the path: callers never learn where the clone lives.
    ensure!(
        project.path.is_dir(),
        "Project \"{name}\" points to a folder that does not exist on this computer."
    );
    Ok(project.clone())
}

/// What codex_projects shows: names and capabilities, never local paths.
pub fn describe(
    projects: &Result<Projects, String>,
    orgs: &Result<Vec<String>, String>,
) -> Result<String> {
    let projects = projects.as_ref().map_err(|e| anyhow::anyhow!("{e}"))?;
    let orgs = orgs.as_ref().map_err(|e| anyhow::anyhow!("{e}"))?;
    if projects.is_empty() && orgs.is_empty() {
        return Ok(
            "No projects are configured. Add local git clones to CODEX_PROJECTS, or allow GitHub orgs with CODEX_ALLOWED_ORGS, to use codex_task."
                .into(),
        );
    }
    let mut sections: Vec<String> = projects
        .values()
        .map(|p| {
            let checks: Vec<_> = p.checks.iter().map(|(c, _)| c.as_str()).collect();
            format!(
                "project: {}\nchecks: {}\nsetup: {}",
                p.name,
                if checks.is_empty() {
                    "(none)".into()
                } else {
                    checks.join(", ")
                },
                if p.setup.is_some() { "defined" } else { "none" }
            )
        })
        .collect();
    if !orgs.is_empty() {
        sections.push(format!(
            "allowed GitHub orgs: {}\nUse project \"<org>/<repo>\" for any repository in these orgs. It is cloned from github.com on first use; it has no setup or checks, so put commands to run in acceptance.",
            orgs.join(", ")
        ));
    }
    Ok(sections.join("\n\n"))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn absolute() -> String {
        std::env::temp_dir().to_string_lossy().into_owned()
    }

    #[test]
    fn names_and_refs() {
        for good in ["demo", "my.project_1-a", "A"] {
            assert!(valid_name(good), "{good}");
        }
        for bad in ["", ".", "..", "a b", "a/b", &"x".repeat(65)] {
            assert!(!valid_name(bad), "{bad}");
        }
        for good in ["main", "feature/x", "v1.2.3", "0123abcd", "release-1_2"] {
            assert!(validate_ref(good).is_ok(), "{good}");
        }
        for bad in [
            "",
            "-uupload-pack=x",
            "a..b",
            "main:refs/heads/x",
            "+main",
            "a b",
            "x/",
            "x.lock",
            &"x".repeat(201),
        ] {
            assert!(validate_ref(bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn parses_and_reports_problems() {
        assert!(parse("").unwrap().is_empty());
        let path = absolute();
        let raw = serde_json::json!({"demo":{"path":path,"setup":"npm ci","checks":{"test":"npm test","lint":"npm run lint"}},"plain":{"path":path}}).to_string();
        let projects = parse(&raw).unwrap();
        assert_eq!(projects["demo"].checks[0].0, "lint");
        assert_eq!(projects["demo"].checks[1].0, "test");
        let listed = describe(&Ok(projects.clone()), &Ok(vec![])).unwrap();
        assert!(listed.contains("project: demo\nchecks: lint, test\nsetup: defined"));
        assert!(listed.contains("project: plain\nchecks: (none)\nsetup: none"));
        assert!(!listed.contains(&path));
        let ok = Ok(projects);
        let none = Ok(vec![]);
        let tmp = std::env::temp_dir();
        let orgs = Orgs {
            orgs: &none,
            repos: &tmp.join("repos"),
            root: &tmp.join("root"),
        };
        assert!(resolve(&ok, &orgs, "demo", &["test".into()]).is_ok());
        let unknown = resolve(&ok, &orgs, "nope", &[]).unwrap_err().to_string();
        assert!(unknown.contains("Configured projects: demo, plain"));
        let check = resolve(&ok, &orgs, "demo", &["deploy".into()])
            .unwrap_err()
            .to_string();
        assert!(check.contains("Configured checks: lint, test"));

        for (raw, message) in [
            ("{not json".to_owned(), "not valid JSON"),
            ("[]".to_owned(), "must be a JSON object"),
            (r#"{"..":{"path":"/x"}}"#.to_owned(), "invalid name"),
            (
                r#"{"demo":{"path":"relative/path"}}"#.to_owned(),
                "absolute path",
            ),
            (r#"{"demo":"/x"}"#.to_owned(), "must be an object"),
            (
                serde_json::json!({"demo":{"path":path,"setup":3}}).to_string(),
                "setup",
            ),
            (
                serde_json::json!({"demo":{"path":path,"checks":{"a b":"x"}}}).to_string(),
                "invalid check name",
            ),
            (
                serde_json::json!({"demo":{"path":path,"extra":true}}).to_string(),
                "unknown field \"extra\"",
            ),
        ] {
            let error = parse(&raw).unwrap_err();
            assert!(error.contains(message), "{raw}: {error}");
            assert!(
                describe(&Err(error.clone()), &Ok(vec![]))
                    .unwrap_err()
                    .to_string()
                    .contains(message)
            );
        }
    }

    #[test]
    fn allowed_orgs() {
        assert_eq!(parse_orgs(""), Ok(vec![]));
        assert_eq!(parse_orgs("B, a ,b"), Ok(vec!["a".into(), "b".into()]));
        for bad in ["-x", "a_b", "a/b", &"x".repeat(40), "github.com/acme"] {
            assert!(parse_orgs(bad).is_err(), "{bad}");
        }
        let allowed = parse_orgs(" Acme , other-org").unwrap();
        let listed = describe(&Ok(Projects::new()), &Ok(allowed.clone())).unwrap();
        assert!(listed.starts_with("allowed GitHub orgs: acme, other-org\n"));
        assert!(
            describe(&Ok(Projects::new()), &Ok(vec![]))
                .unwrap()
                .starts_with("No projects are configured.")
        );

        let tmp = std::env::temp_dir();
        let (repos, root) = (tmp.join("repos"), tmp.join("root"));
        let allowed = Ok(allowed);
        let orgs = Orgs {
            orgs: &allowed,
            repos: &repos,
            root: &root,
        };
        let none = Ok(Projects::new());
        let project = resolve(&none, &orgs, "Acme/Widget.git", &[]).unwrap();
        assert_eq!(project.name, "acme/widget");
        assert_eq!(project.dir, "@github/acme/widget");
        assert_eq!(
            project.path,
            std::path::absolute(&repos)
                .unwrap()
                .join("acme")
                .join("widget")
        );
        assert_eq!(
            project.remote.as_deref(),
            Some("https://github.com/acme/widget.git")
        );
        for (name, checks, message) in [
            ("evil/widget", vec![], "Allowed orgs: acme, other-org."),
            ("acme/../x", vec![], "Invalid repository"),
            ("acme/a/b", vec![], "Invalid repository"),
            ("-acme/x", vec![], "Invalid repository"),
            ("acme/.git", vec![], "Invalid repository"),
            (
                "acme/widget",
                vec!["test".to_owned()],
                "has no configured checks",
            ),
            ("nope", vec![], "use \"<org>/<repo>\""),
        ] {
            let error = resolve(&none, &orgs, name, &checks)
                .unwrap_err()
                .to_string();
            assert!(error.contains(message), "{name}: {error}");
        }
        // Clones inside the workspace root could be changed by any task.
        let inside = Orgs {
            orgs: &allowed,
            repos: &root.join("repos"),
            root: &root,
        };
        let error = resolve(&none, &inside, "acme/widget", &[])
            .unwrap_err()
            .to_string();
        assert!(error.contains("must be outside the workspace root"));
    }
}

//! An own project in and its work back out. In: the folder's HEAD pushed to `main` of `<person>/<name>` on the
//! kernel, with the kernel's credentials in git's environment, so nothing in the folder's own config changes, and none
//! of its hooks runs. Out: a new branch `shoal/<shift id>` in the person's repository (never one that exists), one
//! commit on top of the commit the shift started from, whose tree is the kernel's `main` without the notes of the
//! shift's own branches; their working tree, index, current branch and other branches are not touched.

use std::path::Path;
use std::process::Command;

/// git in `dir` with these variables, never asking for a password or using a stored one: what it printed, or why
/// it failed (what the kernel's hook said, when it refused a push).
pub(crate) fn git(dir: &Path, env: &[(String, String)], args: &[&str]) -> Result<String, String> {
    let out = Command::new("git")
        .args(["-c", "credential.helper="])
        .args(args)
        .current_dir(dir)
        .envs(env.iter().map(|(k, v)| (k, v)))
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GIT_ASKPASS", "")
        .output()
        .map_err(|e| format!("git: {e}"))?;
    if !out.status.success() {
        let said = String::from_utf8_lossy(&out.stderr);
        let remote: Vec<&str> = said
            .lines()
            .filter_map(|l| l.strip_prefix("remote:").map(str::trim))
            .filter(|l| !l.is_empty())
            .collect();
        return Err(if remote.is_empty() {
            format!("git {}: {}", args.first().unwrap_or(&""), said.trim())
        } else {
            remote.join(" ")
        });
    }
    Ok(String::from_utf8_lossy(&out.stdout).trim().to_string())
}

/// Puts the folder's HEAD on the kernel as `main` of a project of the person's named after the folder, made if it is
/// not there; one that holds other work (the push is not a fast-forward) gives way to `<name>-2`, `<name>-3`…
/// Returns the project (`<person>/<name>`) and the commit the shift starts from. Blocking.
pub fn import(forge: &crate::forge::Forge, folder: &Path) -> Result<(String, String), String> {
    let start = git(folder, &[], &["rev-parse", "HEAD"])
        .map_err(|_| shoal_core::say("shiftNoCommit", &[("folder", &folder.display())]))?;
    let base = folder
        .file_name()
        .map(|n| crate::local_mas::slug(&n.to_string_lossy()))
        .unwrap_or_else(|| "project".into());
    for k in 1..=20 {
        let name = if k == 1 {
            base.clone()
        } else {
            format!("{base}-{k}")
        };
        let repo = format!("{}/{name}", forge.person);
        if forge
            .api("GET", &format!("/api/repos/{repo}"), None)
            .is_err()
        {
            forge.api(
                "POST",
                "/api/user/repos",
                Some(serde_json::json!({ "name": name, "description": "A project of a shift", "auto_init": false })),
            )?;
        }
        match push_head(folder, &forge.repo_url(&name), &forge.own_git_env()) {
            Ok(_) => return Ok((repo, start)),
            // the project holds other work (an earlier shift's): the next name
            Err(e) if not_fast_forward(&e) => continue,
            // anything else the kernel or git refused is the person's to see, and no other project is made for it
            Err(e) => return Err(e),
        }
    }
    Err(shoal_core::say(
        "shiftNoProject",
        &[("folder", &folder.display())],
    ))
}

/// The folder's HEAD to `main` at `url`: none of the person's hooks runs (`--no-verify`), and their submodules are not
/// pushed.
pub(crate) fn push_head(
    folder: &Path,
    url: &str,
    env: &[(String, String)],
) -> Result<String, String> {
    git(
        folder,
        env,
        &[
            "-c",
            "push.recurseSubmodules=no",
            "push",
            "-q",
            "--no-verify",
            url,
            "HEAD:refs/heads/main",
        ],
    )
}

/// Whether a push was refused only because what it pushes to holds commits the push does not.
fn not_fast_forward(error: &str) -> bool {
    error.contains("non-fast-forward") || error.contains("(fetch first)")
}

/// The kernel's `main` fetched from `url` (with `env`) into a new branch of the folder's repository: one commit on
/// `start` whose tree is `main`'s without `routes/<b>` for each of `branches` (the notes of the shift's own branches;
/// any other folder under `routes/` is the project's). The branch is `branch`, or `branch-2`, `-3`… when that exists or
/// is checked out: no branch that exists is ever moved (one that holds this very tree on `start` is taken as it is).
/// The working tree, the index and HEAD are left as they are. Returns the branch. Blocking.
pub fn take_back(
    folder: &Path,
    url: &str,
    env: &[(String, String)],
    start: &str,
    branch: &str,
    branches: &[String],
    message: &str,
) -> Result<String, String> {
    // not into the person's submodules (`submodule.recurse` would send it there, with no credentials for them)
    git(
        folder,
        env,
        &[
            "-c",
            "fetch.recurseSubmodules=no",
            "fetch",
            "-q",
            url,
            "refs/heads/main",
        ],
    )?;
    let main = git(folder, &[], &["rev-parse", "FETCH_HEAD"])?;
    // a tree made in an index of its own, so the person's is never read or written
    let file = std::env::temp_dir().join(format!(
        "shoal-shift-index-{}-{}",
        std::process::id(),
        chrono::Utc::now().timestamp_nanos_opt().unwrap_or_default()
    ));
    let index = vec![(
        "GIT_INDEX_FILE".to_string(),
        file.to_string_lossy().into_owned(),
    )];
    let notes: Vec<String> = branches.iter().map(|b| format!("routes/{b}")).collect();
    let tree = git(folder, &index, &["read-tree", &main])
        .and_then(|_| {
            if notes.is_empty() {
                return Ok(String::new());
            }
            let mut args = vec!["rm", "-r", "-q", "--cached", "--ignore-unmatch", "--"];
            args.extend(notes.iter().map(String::as_str));
            git(folder, &index, &args)
        })
        .and_then(|_| git(folder, &index, &["write-tree"]));
    let _ = std::fs::remove_file(&file);
    let tree = tree?;
    // the commit is the person's; a repository without a name of its own set gets the computer's user
    let mut who = Vec::new();
    if git(folder, &[], &["config", "user.email"]).is_err() {
        let person = crate::forge::person_name();
        for k in ["AUTHOR", "COMMITTER"] {
            who.push((format!("GIT_{k}_NAME"), person.clone()));
            who.push((format!("GIT_{k}_EMAIL"), format!("{person}@users.noreply")));
        }
    }
    let commit = git(
        folder,
        &who,
        &["commit-tree", &tree, "-p", start, "-m", message],
    )?;
    let current = git(folder, &[], &["symbolic-ref", "-q", "--short", "HEAD"]).ok();
    // made only where nothing is: update-ref with the zero id as the old value refuses a ref that exists
    let none = "0".repeat(commit.len());
    for k in 1..=50 {
        let name = if k == 1 {
            branch.to_string()
        } else {
            format!("{branch}-{k}")
        };
        if current.as_deref() == Some(name.as_str()) {
            continue;
        }
        if git(
            folder,
            &[],
            &["rev-parse", "-q", "--verify", &format!("refs/heads/{name}")],
        )
        .is_ok()
        {
            let same = git(folder, &[], &["rev-parse", &format!("{name}^{{tree}}")]).ok()
                == Some(tree.clone())
                && git(folder, &[], &["rev-parse", &format!("{name}^")])
                    .ok()
                    .as_deref()
                    == Some(start);
            if same {
                return Ok(name);
            }
            continue;
        }
        let made = git(
            folder,
            &[],
            &["update-ref", &format!("refs/heads/{name}"), &commit, &none],
        );
        if made.is_ok() {
            return Ok(name);
        }
    }
    Err(shoal_core::say("shiftNoBranch", &[("branch", &branch)]))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn run(dir: &Path, args: &[&str]) -> String {
        let who = [
            ("GIT_AUTHOR_NAME", "ada"),
            ("GIT_AUTHOR_EMAIL", "ada@example.com"),
            ("GIT_COMMITTER_NAME", "ada"),
            ("GIT_COMMITTER_EMAIL", "ada@example.com"),
        ];
        let out = Command::new("git")
            .args(args)
            .current_dir(dir)
            .envs(who)
            .output()
            .unwrap();
        assert!(
            out.status.success(),
            "git {args:?}: {}",
            String::from_utf8_lossy(&out.stderr)
        );
        String::from_utf8_lossy(&out.stdout).trim().to_string()
    }

    #[test]
    fn the_work_comes_back_as_one_commit_on_the_start_without_the_notes_and_nothing_else_moves() {
        let dir = tempfile::tempdir().unwrap();
        let folder = dir.path().join("tidy");
        let kernel = dir.path().join("kernel.git");
        std::fs::create_dir_all(&folder).unwrap();
        run(&folder, &["init", "-q", "-b", "main"]);
        run(&folder, &["config", "user.name", "Ada"]);
        run(&folder, &["config", "user.email", "ada@example.com"]);
        std::fs::write(folder.join("tidy.py"), "def slug(s): return s\n").unwrap();
        run(&folder, &["add", "-A"]);
        run(&folder, &["commit", "-qm", "tidy 0.1"]);
        let start = run(&folder, &["rev-parse", "HEAD"]);
        run(
            dir.path(),
            &["init", "-q", "--bare", "-b", "main", "kernel.git"],
        );
        run(
            &folder,
            &[
                "push",
                "-q",
                kernel.to_str().unwrap(),
                "HEAD:refs/heads/main",
            ],
        );

        // the shift's work on the kernel: a fix and a session's notes
        let clone = dir.path().join("clone");
        run(
            dir.path(),
            &["clone", "-q", kernel.to_str().unwrap(), "clone"],
        );
        std::fs::write(clone.join("tidy.py"), "def slug(s): return s.lower()\n").unwrap();
        std::fs::create_dir_all(clone.join("routes/i1-slug")).unwrap();
        std::fs::write(
            clone.join("routes/i1-slug/README.md"),
            "---\nissue: 1\n---\n",
        )
        .unwrap();
        // a folder under routes/ that is the project's own, not a branch of this shift's
        std::fs::create_dir_all(clone.join("routes/theirs")).unwrap();
        std::fs::write(clone.join("routes/theirs/notes.md"), "theirs\n").unwrap();
        run(&clone, &["add", "-A"]);
        run(&clone, &["commit", "-qm", "#1: lower-case slugs"]);
        run(&clone, &["push", "-q", "origin", "main"]);

        // meanwhile the person has work of their own in the folder, staged and not
        std::fs::write(folder.join("notes.txt"), "mine\n").unwrap();
        run(&folder, &["add", "notes.txt"]);
        std::fs::write(folder.join("tidy.py"), "# editing\n").unwrap();
        let index = std::fs::read(folder.join(".git/index")).unwrap();
        let status = run(&folder, &["status", "--porcelain"]);

        let ours = vec!["i1-slug".to_string()];
        let back = |branch: &str| {
            take_back(
                &folder,
                kernel.to_str().unwrap(),
                &[],
                &start,
                branch,
                &ours,
                "Shift s1\n\n- #1 lower-case slugs",
            )
            .unwrap()
        };
        assert_eq!(back("shoal/s1"), "shoal/s1");
        assert_eq!(
            run(&folder, &["rev-parse", "shoal/s1^"]),
            start,
            "one commit on the start"
        );
        let files = run(&folder, &["ls-tree", "-r", "--name-only", "shoal/s1"]);
        assert_eq!(
            files, "routes/theirs/notes.md\ntidy.py",
            "the shift's own notes stay on the kernel, the project's own folder comes back"
        );
        assert_eq!(
            run(&folder, &["show", "shoal/s1:tidy.py"]),
            "def slug(s): return s.lower()"
        );
        // nothing of theirs moved
        assert_eq!(run(&folder, &["rev-parse", "HEAD"]), start);
        assert_eq!(run(&folder, &["symbolic-ref", "--short", "HEAD"]), "main");
        assert_eq!(std::fs::read(folder.join(".git/index")).unwrap(), index);
        assert_eq!(run(&folder, &["status", "--porcelain"]), status);
        assert_eq!(
            std::fs::read_to_string(folder.join("tidy.py")).unwrap(),
            "# editing\n"
        );

        // taken back again with nothing new: the same branch, as it was
        let first = run(&folder, &["rev-parse", "shoal/s1"]);
        assert_eq!(back("shoal/s1"), "shoal/s1");
        assert_eq!(run(&folder, &["rev-parse", "shoal/s1"]), first);

        // the person moved their branch of that name elsewhere: it is never moved back, a new name is taken
        run(&folder, &["branch", "-f", "shoal/s1", &start]);
        assert_eq!(back("shoal/s1"), "shoal/s1-2");
        assert_eq!(run(&folder, &["rev-parse", "shoal/s1"]), start);

        // nor is the branch they are on
        run(&folder, &["stash", "-q"]);
        run(&folder, &["switch", "-q", "-c", "shoal/s9"]);
        assert_eq!(back("shoal/s9"), "shoal/s9-2");
        assert_eq!(run(&folder, &["rev-parse", "shoal/s9"]), start);
    }

    #[test]
    fn the_work_comes_back_into_a_repository_whose_fetches_recurse_into_submodules() {
        let dir = tempfile::tempdir().unwrap();
        let (folder, sub) = (dir.path().join("tidy"), dir.path().join("sub"));
        for d in [&folder, &sub] {
            std::fs::create_dir_all(d).unwrap();
            run(d, &["init", "-q", "-b", "main"]);
            std::fs::write(d.join("a.txt"), "a\n").unwrap();
            run(d, &["add", "-A"]);
            run(d, &["commit", "-qm", "a"]);
        }
        run(
            &folder,
            &[
                "-c",
                "protocol.file.allow=always",
                "submodule",
                "add",
                "-q",
                sub.to_str().unwrap(),
                "sub",
            ],
        );
        run(&folder, &["commit", "-qm", "with a submodule"]);
        run(&folder, &["config", "submodule.recurse", "true"]);
        let start = run(&folder, &["rev-parse", "HEAD"]);
        run(
            dir.path(),
            &["init", "-q", "--bare", "-b", "main", "kernel.git"],
        );
        let kernel = dir.path().join("kernel.git");
        run(
            &folder,
            &[
                "push",
                "-q",
                "--no-recurse-submodules",
                kernel.to_str().unwrap(),
                "HEAD:refs/heads/main",
            ],
        );
        // the shift's work moves the submodule on: fetching it sends git into the submodule, on demand
        std::fs::write(sub.join("b.txt"), "b\n").unwrap();
        run(&sub, &["add", "-A"]);
        run(&sub, &["commit", "-qm", "b"]);
        let moved = run(&sub, &["rev-parse", "HEAD"]);
        let clone = dir.path().join("clone");
        run(
            dir.path(),
            &["clone", "-q", kernel.to_str().unwrap(), "clone"],
        );
        run(
            &clone,
            &[
                "update-index",
                "--add",
                "--cacheinfo",
                &format!("160000,{moved},sub"),
            ],
        );
        run(&clone, &["commit", "-qm", "the submodule moves on"]);
        run(&clone, &["push", "-q", "origin", "main"]);
        // the person's submodule comes from a remote that wants their own credentials, which the take-back does not
        // have (here: one that does not answer)
        run(
            &folder.join("sub"),
            &["remote", "set-url", "origin", "http://127.0.0.1:9/sub.git"],
        );
        let branch = take_back(
            &folder,
            kernel.to_str().unwrap(),
            &[],
            &start,
            "shoal/s1",
            &[],
            "back",
        )
        .expect("the fetch stays out of the submodule");
        assert_eq!(branch, "shoal/s1");
    }

    #[test]
    fn the_folder_goes_in_without_its_hooks_and_only_other_work_makes_another_project() {
        let dir = tempfile::tempdir().unwrap();
        let folder = dir.path().join("tidy");
        std::fs::create_dir_all(&folder).unwrap();
        run(&folder, &["init", "-q", "-b", "main"]);
        std::fs::write(folder.join("a.txt"), "a\n").unwrap();
        run(&folder, &["add", "-A"]);
        run(&folder, &["commit", "-qm", "a"]);
        // a hook of the person's that would refuse every push
        let hook = folder.join(".git/hooks/pre-push");
        std::fs::write(&hook, "#!/bin/sh\nexit 1\n").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&hook, std::fs::Permissions::from_mode(0o755)).unwrap();
        }
        run(
            dir.path(),
            &["init", "-q", "--bare", "-b", "main", "kernel.git"],
        );
        let kernel = dir.path().join("kernel.git");
        push_head(&folder, kernel.to_str().unwrap(), &[]).expect("the hook does not run");

        // other work there: a non-fast-forward, and only that, is a reason to take another name
        run(&folder, &["commit", "-q", "--amend", "-m", "a, again"]);
        let refused = push_head(&folder, kernel.to_str().unwrap(), &[]).unwrap_err();
        assert!(not_fast_forward(&refused), "{refused}");
        assert!(!not_fast_forward(
            "! [remote rejected] HEAD -> main (pre-receive hook declined)"
        ));
        assert!(!not_fast_forward(
            "README.md is 40.1 KB; the problem statement may be at most 32 KB"
        ));
    }
}

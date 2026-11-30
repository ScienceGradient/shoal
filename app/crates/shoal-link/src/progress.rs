//! How far a task taken from Shoal got on the site: who published it, the pull request the job's branch became,
//! whether its checks passed and whether it was adopted (merged). Read-only, four GETs at most; the session page's
//! track walks its last two stops on this, and a verdict that lands while nobody looks becomes a notification.

use crate::jobs::valid_repo;
use crate::site::Client;
use serde::Serialize;
use serde_json::Value;
use shoal_core::say;

#[derive(Debug, Clone, Default, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Progress {
    /// Who published the task
    pub author: Option<String>,
    /// The pull request the job's branch became, once it is pushed and opened
    pub pull: Option<Pull>,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Pull {
    pub number: u64,
    pub html_url: String,
    /// Adopted into the default branch
    pub merged: bool,
    /// Closed without being adopted
    pub closed: bool,
    /// `success`, `failure` or `pending`, as the site combines the checks of its head commit; none when it has none
    pub checks: Option<String>,
}

/// The number of the pull request made from `branch`, among a project's pull requests: an adopted one first, then
/// the newest. (The list does not say a pull request's head commit; the pull request itself does.)
fn pull_number(pulls: &Value, branch: &str) -> Option<u64> {
    pulls
        .as_array()?
        .iter()
        .filter(|p| p.pointer("/head/ref").and_then(Value::as_str) == Some(branch))
        .filter_map(|p| {
            let merged = p.get("merged").and_then(Value::as_bool).unwrap_or(false);
            Some((merged, p.get("number")?.as_u64()?))
        })
        .max()
        .map(|(_, number)| number)
}

/// A pull request as the site describes it, and its head commit, whose checks are asked for next.
fn pull_of(pull: &Value) -> Option<(Pull, Option<String>)> {
    let merged = pull.get("merged").and_then(Value::as_bool).unwrap_or(false);
    Some((
        Pull {
            number: pull.get("number")?.as_u64()?,
            html_url: pull.get("html_url")?.as_str()?.to_string(),
            merged,
            closed: !merged && pull.get("state").and_then(Value::as_str) == Some("closed"),
            checks: None,
        },
        pull.pointer("/head/sha")
            .and_then(Value::as_str)
            .map(str::to_string),
    ))
}

/// The combined state of a commit's checks; none when the commit has no check at all.
fn checks_of(status: &Value) -> Option<String> {
    if status.get("total_count").and_then(Value::as_u64) == Some(0) {
        return None;
    }
    status
        .get("state")
        .and_then(Value::as_str)
        .filter(|s| matches!(*s, "success" | "failure" | "pending" | "error"))
        .map(|s| if s == "error" { "failure" } else { s }.to_string())
}

async fn get(client: &Client, path: &str, query: &[(&str, &str)]) -> Result<Value, String> {
    client
        .get_json(path, query)
        .await
        .map_err(|e| say("readTask", &[("error", &e)]))
}

pub async fn fetch(
    client: &Client,
    repository: &str,
    number: u64,
    branch: Option<&str>,
) -> Result<Progress, String> {
    if !valid_repo(repository) {
        return Err(say("notProject", &[("repo", &repository)]));
    }
    let author = |issue: &Value| {
        issue
            .pointer("/user/login")
            .and_then(Value::as_str)
            .map(str::to_string)
    };
    let issue = format!("/api/repos/{repository}/issues/{number}");
    let Some(branch) = branch.filter(|b| !b.is_empty()) else {
        let author = author(&get(client, &issue, &[]).await?);
        return Ok(Progress { author, pull: None });
    };
    // Only the branch's pull requests (head=owner:branch, a branch of the project itself); a site that does not filter
    // lists them all, so the branch is matched here too. ponytail: there the newest 100 are searched; follow the Link
    // header when a project gets more than that between a push and its verdict
    let owner = repository.split('/').next().unwrap_or_default();
    let head = format!("{owner}:{branch}");
    let pulls = format!("/api/repos/{repository}/pulls");
    let of_branch = [
        ("state", "all"),
        ("per_page", "100"),
        ("head", head.as_str()),
    ];
    // neither waits for the other
    let (issue, pulls) =
        tokio::try_join!(get(client, &issue, &[]), get(client, &pulls, &of_branch))?;
    let author = author(&issue);
    let Some(number) = pull_number(&pulls, branch) else {
        return Ok(Progress { author, pull: None });
    };
    let found = get(
        client,
        &format!("/api/repos/{repository}/pulls/{number}"),
        &[],
    )
    .await?;
    let Some((mut pull, sha)) = pull_of(&found) else {
        return Ok(Progress { author, pull: None });
    };
    if let Some(sha) = sha.filter(|s| s.chars().all(|c| c.is_ascii_hexdigit())) {
        // a pull request without a readable status still shows as delivered
        if let Ok(status) = get(
            client,
            &format!("/api/repos/{repository}/commits/{sha}/status"),
            &[],
        )
        .await
        {
            pull.checks = checks_of(&status);
        }
    }
    Ok(Progress {
        author,
        pull: Some(pull),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::site::testing::{Answer, Site};
    use serde_json::json;

    fn pr(number: u64, branch: &str, state: &str, merged: bool) -> Value {
        json!({
            "number": number, "state": state, "merged": merged,
            "html_url": format!("https://shoal.club/shoal/orbit-wars/pull/{number}"),
            "head": {"ref": branch, "sha": "abc123"},
        })
    }

    #[test]
    fn the_pull_request_is_the_one_made_from_the_jobs_branch() {
        let pulls = json!([
            pr(7, "other", "open", false),
            pr(8, "bo-claude/1", "closed", false),
            pr(9, "bo-claude/1", "open", false),
        ]);
        assert_eq!(pull_number(&pulls, "bo-claude/1"), Some(9));
        assert_eq!(pull_number(&pulls, "nobody/2"), None);
        assert_eq!(
            pull_number(&json!({"message": "Not Found"}), "bo-claude/1"),
            None
        );
        // an adopted pull request wins over a newer one
        let pulls = json!([
            pr(8, "bo-claude/1", "closed", true),
            pr(9, "bo-claude/1", "closed", false),
        ]);
        assert_eq!(pull_number(&pulls, "bo-claude/1"), Some(8));
    }

    #[test]
    fn a_pull_request_says_whether_it_was_adopted_or_closed_and_its_head_commit() {
        let (pull, sha) = pull_of(&pr(9, "bo-claude/1", "open", false)).unwrap();
        assert_eq!((pull.number, pull.merged, pull.closed), (9, false, false));
        assert_eq!(sha.as_deref(), Some("abc123"));
        let (pull, _) = pull_of(&pr(8, "bo-claude/1", "closed", true)).unwrap();
        assert_eq!((pull.merged, pull.closed), (true, false));
        let (pull, _) = pull_of(&pr(8, "bo-claude/1", "closed", false)).unwrap();
        assert_eq!((pull.merged, pull.closed), (false, true));
        // the list leaves the head commit out: no checks are asked for, the rest stands
        let listed = json!({"number": 3, "state": "open", "merged": false, "html_url": "u", "head": {"ref": "b", "sha": null}});
        assert_eq!(pull_of(&listed).unwrap().1, None);
    }

    #[tokio::test]
    async fn only_the_jobs_branch_is_asked_for_and_a_site_that_lists_all_still_matches() {
        let site = Site::start(|seen| {
            Answer::json(
                200,
                match seen.path.as_str() {
                    "/api/repos/shoal/orbit-wars/issues/7" => json!({ "user": { "login": "bo" } }),
                    // a site from before the filter: every pull request
                    "/api/repos/shoal/orbit-wars/pulls" => json!([
                        pr(8, "other", "open", false),
                        pr(9, "bo-claude/1", "open", false)
                    ]),
                    "/api/repos/shoal/orbit-wars/pulls/9" => pr(9, "bo-claude/1", "open", false),
                    _ => json!({ "state": "success", "total_count": 1 }),
                },
            )
        })
        .await;
        let client = site.client(Some("t-claude"));
        let progress = fetch(&client, "shoal/orbit-wars", 7, Some("bo-claude/1"))
            .await
            .unwrap();
        assert_eq!(progress.author.as_deref(), Some("bo"));
        let pull = progress.pull.unwrap();
        assert_eq!((pull.number, pull.checks.as_deref()), (9, Some("success")));
        let seen = site.seen();
        let query = &seen
            .iter()
            .find(|s| s.path.ends_with("/pulls"))
            .unwrap()
            .query;
        let head = url::form_urlencoded::parse(query.as_bytes())
            .find(|(k, _)| k == "head")
            .map(|(_, v)| v.into_owned());
        assert_eq!(head.as_deref(), Some("shoal:bo-claude/1"), "{query}");
        assert_eq!(seen.len(), 4, "four GETs at most");
        assert!(seen
            .iter()
            .all(|s| s.method == "GET" && s.authorization.as_deref() == Some("Bearer t-claude")));

        // without a branch only the issue is read, for who published the task
        let unpushed = fetch(&client, "shoal/orbit-wars", 7, None).await.unwrap();
        assert_eq!(
            (unpushed.author.as_deref(), unpushed.pull),
            (Some("bo"), None)
        );
        assert_eq!(site.seen().len(), 5);
        assert!(fetch(&client, "shoal/../x", 7, None).await.is_err());
        assert_eq!(site.seen().len(), 5);
    }

    #[test]
    fn checks_are_the_sites_combined_state_or_none_without_any() {
        assert_eq!(
            checks_of(&json!({"state": "success", "total_count": 2})).as_deref(),
            Some("success")
        );
        assert_eq!(
            checks_of(&json!({"state": "error", "total_count": 1})).as_deref(),
            Some("failure")
        );
        assert_eq!(
            checks_of(&json!({"state": "pending", "total_count": 0})),
            None
        );
        assert_eq!(checks_of(&json!({"state": "odd", "total_count": 1})), None);
    }
}

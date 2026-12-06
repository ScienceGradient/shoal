//! The board: what the kernel (an own project) or the site (work from Shoal) says of the shift's items now, as
//! `decide` reads it (`Board`) and as the page shows it (`items`). The readers ask; the parsers that turn the answers
//! into tasks have no I/O and are tested on the answers' shape.

use super::decide::{self, Board, Check, Key, Pull, Said, Task, Verdict};
use super::{Item, ItemState, Review, Role, Shift, Spend};

/// A time as the kernel and the site give it (RFC 3339), in ms.
fn when(at: &Value) -> Option<i64> {
    chrono::DateTime::parse_from_rfc3339(at.as_str()?)
        .ok()
        .map(|t| t.timestamp_millis())
}

/// The names of the checks a pull request's or a commit's statuses carry.
fn check_names(statuses: &Value) -> Vec<String> {
    let mut names: Vec<String> = statuses
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|s| s["context"].as_str())
        .map(str::to_string)
        .collect();
    names.dedup();
    names
}
use serde_json::Value;
use std::path::Path;

/// An own project's board, read from the kernel as the person: this shift's issues (`own_board`), which issues are
/// closed (an `After:` line may name any), and each one's pull request with the check on its head and the last
/// verdict of those who verify (`verifiers`: the maintainer, the reviewers). Blocking.
// ponytail: the first 100 issues and pull requests; page through them when a shift's project has more
pub fn read_own(
    forge: &crate::forge::Forge,
    repo: &str,
    verifiers: &[String],
    since: i64,
    authors: &[String],
) -> Result<Board, String> {
    let api = format!("/api/repos/{repo}");
    let issues = forge.api("GET", &format!("{api}/issues?state=all&per_page=100"), None)?;
    let pulls = forge.api("GET", &format!("{api}/pulls?state=all&per_page=100"), None)?;
    let mut details = Vec::new();
    for p in pulls.as_array().into_iter().flatten() {
        if p["state"] != "open" {
            continue;
        }
        let n = p["number"].as_u64().unwrap_or(0);
        let detail = forge.api("GET", &format!("{api}/pulls/{n}"), None)?;
        let reviews = forge.api("GET", &format!("{api}/pulls/{n}/reviews"), None)?;
        details.push((detail, reviews));
    }
    Ok(own_board(
        repo, &issues, &pulls, &details, verifiers, since, authors,
    ))
}

/// The labels' names of an issue.
fn labels(issue: &Value) -> Vec<&str> {
    issue["labels"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|l| l["name"].as_str().or_else(|| l.as_str()))
        .collect()
}

/// The issue a pull request is for: its branch is `i<n>-…` (as the backend names them), or its body says `Closes #n`.
fn issue_of(pull: &Value) -> Option<u64> {
    let branch = pull["head"]["ref"].as_str().unwrap_or_default();
    let by_branch = branch
        .strip_prefix('i')
        .and_then(|rest| rest.split('-').next())
        .and_then(|n| n.parse().ok());
    by_branch.or_else(|| {
        let body = pull["body"].as_str().unwrap_or_default().to_lowercase();
        let at = body.find("closes #")?;
        let digits: String = body[at + 8..]
            .chars()
            .take_while(char::is_ascii_digit)
            .collect();
        digits.parse().ok()
    })
}

/// The last verdict on a pull request among the reviews `whose` takes: it answers for a review's author whether the
/// review counts at all (`None`), and if it does, whether that author may judge it.
fn last_verdict(reviews: &Value, whose: impl Fn(&str) -> Option<bool>) -> Option<Said> {
    reviews
        .as_array()?
        .iter()
        .filter_map(|r| {
            let by = r["user"]["login"].as_str().unwrap_or_default();
            let judged = whose(by)?;
            let body = r["body"].as_str().unwrap_or_default();
            Some(Said {
                id: r["id"].to_string(),
                word: decide::verdict(body)?,
                body: body.to_string(),
                by: by.to_string(),
                judged,
            })
        })
        .next_back()
}

/// A check's state as the kernel or the site says it.
fn check_of(state: &str) -> Option<Check> {
    match state {
        "success" => Some(Check::Passed),
        "failure" | "error" => Some(Check::Failed),
        "pending" => Some(Check::Pending),
        _ => None,
    }
}

/// A pull request as `decide` reads it, from the list's entry and, for an open one, its own answer and its reviews.
fn pull_of(listed: &Value, detail: Option<&(Value, Value)>, verifiers: &[String]) -> Pull {
    let p = detail.map(|(d, _)| d).unwrap_or(listed);
    let by = p["user"]["login"].as_str().unwrap_or_default().to_string();
    let check = p["statuses"]
        .as_array()
        .and_then(|s| s.iter().rev().find(|s| s["context"] == "check"));
    Pull {
        number: p["number"].as_u64().unwrap_or(0),
        branch: p["head"]["ref"].as_str().unwrap_or_default().to_string(),
        head: p["head"]["sha"]
            .as_str()
            .or(p["head_sha"].as_str())
            .unwrap_or_default()
            .to_string(),
        open: p["state"] == "open",
        merged: p["merged"].as_bool().unwrap_or(false),
        mergeable: p["mergeable"].as_bool(),
        check: check.and_then(|c| check_of(c["state"].as_str().unwrap_or_default())),
        said: check
            .and_then(|c| c["description"].as_str())
            .unwrap_or_default()
            .to_string(),
        verdict: detail.and_then(|(_, r)| {
            last_verdict(r, |who| verifiers.iter().any(|v| v == who).then_some(true))
        }),
        checks: check_names(&p["statuses"]),
        opened_at: when(&p["created_at"]),
        merged_at: when(&p["merged_at"]),
        by,
    }
}

/// When an issue was opened, ms.
fn opened_at(issue: &Value) -> Option<i64> {
    chrono::DateTime::parse_from_rfc3339(issue["created_at"].as_str()?)
        .ok()
        .map(|at| at.timestamp_millis())
}

/// The kernel's answers as a board: `details` holds each open pull request's own answer and its reviews. The board is
/// this shift's alone: issues labelled `shift` that were opened since it started (`since`, ms) by its maintainer or
/// the person (`authors`); one from an earlier shift, or opened by a worker, starts nothing.
pub fn own_board(
    repo: &str,
    issues: &Value,
    pulls: &Value,
    details: &[(Value, Value)],
    verifiers: &[String],
    since: i64,
    authors: &[String],
) -> Board {
    let issues: Vec<&Value> = issues
        .as_array()
        .into_iter()
        .flatten()
        .filter(|i| i.get("pull_request").is_none_or(Value::is_null))
        .collect();
    let closed = issues
        .iter()
        .filter(|i| i["state"] != "open")
        .filter_map(|i| Some((repo.to_string(), i["number"].as_u64()?)))
        .collect();
    let pulls: Vec<(u64, Pull)> = pulls
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|listed| {
            let n = listed["number"].as_u64();
            let detail = details.iter().find(|(d, _)| d["number"].as_u64() == n);
            Some((issue_of(listed)?, pull_of(listed, detail, verifiers)))
        })
        .collect();
    let mut tasks = issues
        .iter()
        .filter(|i| labels(i).contains(&"shift"))
        .filter(|i| opened_at(i).is_some_and(|at| at >= since))
        .filter(|i| {
            let by = i["user"]["login"].as_str().unwrap_or_default();
            authors.iter().any(|a| a == by)
        })
        .filter_map(|i| {
            let n = i["number"].as_u64()?;
            let labels = labels(i);
            let review = labels.iter().find_map(|l| match *l {
                "review-keeper" => Some(Review::Keeper),
                "review-check" => Some(Review::Check),
                "review-fresh" => Some(Review::Fresh),
                _ => None,
            });
            let size = labels
                .iter()
                .find_map(|l| l.strip_prefix("size-"))
                .map(str::to_string);
            let body = i["body"].as_str().unwrap_or_default();
            // its pull request: an open one first, then a merged one, then the newest
            let pull = pulls
                .iter()
                .filter(|(issue, _)| *issue == n)
                .map(|(_, p)| p)
                .max_by_key(|p| (p.open, p.merged, p.number))
                .cloned();
            Some(Task {
                repo: repo.to_string(),
                n,
                title: i["title"].as_str().unwrap_or_default().to_string(),
                open: i["state"] == "open",
                held: i["assignees"].as_array().is_some_and(|a| !a.is_empty()),
                after: decide::after(body),
                review,
                size,
                url: None,
                body: body.to_string(),
                plain: None,
                pull,
            })
        })
        .collect::<Vec<Task>>();
    // the kernel lists the newest first; the board reads in the order the work starts
    tasks.sort_by_key(|t| t.n);
    Board {
        tasks,
        closed,
        checks: false,
    }
}

/// A pick of the maintainer's, from `plan/picks.json` on its desk: `owner/repo#n`, its size, and its one line for the
/// person.
#[derive(Debug, Clone, serde::Deserialize, PartialEq)]
pub struct Pick {
    pub task: String,
    #[serde(default)]
    pub size: Option<String>,
    #[serde(default)]
    pub why: Option<String>,
}

/// A pick as the board takes it. `plain` is the lead's line about what it read on the site: one line, no control
/// character, at most 200 characters, and for display alone.
#[derive(Debug, Clone, PartialEq)]
pub struct Chosen {
    pub key: Key,
    pub size: Option<String>,
    pub plain: Option<String>,
}

pub fn task_key(task: &str) -> Option<Key> {
    let (repo, n) = task.split_once('#')?;
    let n = n.parse::<u64>().ok()?;
    (n > 0 && shoal_link::jobs::valid_repo(repo)).then(|| (repo.to_owned(), n))
}

/// The picks on the desk, in the order they start; those that do not name a task are left out.
pub fn picks(desk: &Path) -> Vec<Chosen> {
    let read: Vec<Pick> = std::fs::read_to_string(desk.join("plan").join("picks.json"))
        .ok()
        .and_then(|t| serde_json::from_str(&t).ok())
        .unwrap_or_default();
    let mut out: Vec<Chosen> = Vec::new();
    for pick in read {
        let Some((repo, n)) = pick.task.trim().split_once('#') else {
            continue;
        };
        let (Ok(n), true) = (n.parse::<u64>(), shoal_link::jobs::valid_repo(repo)) else {
            continue;
        };
        if !out.iter().any(|c| c.key.0 == repo && c.key.1 == n) {
            out.push(Chosen {
                key: (repo.to_string(), n),
                size: pick.size,
                plain: pick
                    .why
                    .as_deref()
                    .map(decide::one_line)
                    .filter(|w| !w.is_empty()),
            });
        }
    }
    out
}

/// Who holds an issue on the site: its assignees and the users of its claims.
fn holders(issue: &Value) -> Vec<&str> {
    let assignees = issue["assignees"].as_array().into_iter().flatten();
    let claims = issue["claims"]
        .as_array()
        .into_iter()
        .flatten()
        .map(|c| &c["user"]);
    assignees
        .chain(claims)
        .filter_map(|u| u["login"].as_str())
        .collect()
}

/// A task from Shoal as the site has it: its issue, and when its worker pushed a branch, that branch's pull request
/// (its own answer, its head's combined status, its reviews). Anyone may review on the site: a verdict counts only
/// from one of `judges` (its project's maintainers, as the site names them); any other is shown, and starts nothing.
/// It is held when someone not of `ours` (the person's agents) holds it.
pub fn site_task(
    key: &Key,
    size: Option<String>,
    issue: &Value,
    pull: Option<(&Value, &Value, &Value)>,
    judges: &[String],
    ours: &[String],
) -> Task {
    let pull = pull.map(|(detail, status, reviews)| {
        let mut p = pull_of(detail, None, &[]);
        p.check = if status["total_count"].as_u64() == Some(0) {
            None
        } else {
            status["state"].as_str().and_then(check_of)
        };
        p.checks = check_names(&status["statuses"]);
        // one who may judge it decides, whoever wrote after them; another's review is shown only while none of
        // theirs is there
        let author = p.by.clone();
        let judge = |by: &str| judges.iter().any(|j| j == by);
        p.verdict = last_verdict(reviews, |by| judge(by).then_some(true))
            .or_else(|| last_verdict(reviews, |by| (by != author && !judge(by)).then_some(false)));
        p
    });
    Task {
        repo: key.0.clone(),
        n: key.1,
        title: issue["title"].as_str().unwrap_or_default().to_string(),
        open: issue["state"] == "open",
        held: holders(issue).iter().any(|h| !ours.iter().any(|o| o == h)),
        after: Vec::new(),
        review: Some(Review::Site),
        size,
        url: issue["html_url"].as_str().map(str::to_string),
        body: issue["body"].as_str().unwrap_or_default().to_string(),
        plain: None,
        pull,
    }
}

/// The picks as the site has them now. `branches` are the branches the shift's workers are on, by task; `ours` the
/// person's agents; `previous` the board read before. A pick that cannot be read now (gone, not this person's to read,
/// the site down) does not fail the board: it stays as it was last read, or, never read, is put on it as held, so that
/// nothing starts on it.
pub async fn read_site(
    client: &shoal_link::site::Client,
    picks: &[Chosen],
    branches: &[(Key, String)],
    ours: &[String],
    previous: Option<&Board>,
) -> Board {
    let mut tasks = Vec::new();
    for chosen in picks {
        let task = match read_pick(client, chosen, branches, ours).await {
            Ok(task) => task,
            Err(e) => {
                log::warn!("the shift's pick {}#{}: {e}", chosen.key.0, chosen.key.1);
                unreadable(chosen, previous)
            }
        };
        tasks.push(task);
    }
    Board {
        tasks,
        closed: Default::default(),
        checks: false,
    }
}

/// A pick the site did not answer for: as the last board had it, else held, under its own name.
fn unreadable(chosen: &Chosen, previous: Option<&Board>) -> Task {
    if let Some(last) = previous.and_then(|b| b.task(&chosen.key)) {
        return last.clone();
    }
    let (repo, n) = &chosen.key;
    Task {
        repo: repo.clone(),
        n: *n,
        title: format!("{repo}#{n}"),
        open: true,
        held: true,
        review: Some(Review::Site),
        size: chosen.size.clone(),
        plain: chosen.plain.clone(),
        ..Task::default()
    }
}

/// One pick as the site has it now: its issue, its worker's pull request, and who may judge it.
async fn read_pick(
    client: &shoal_link::site::Client,
    chosen: &Chosen,
    branches: &[(Key, String)],
    ours: &[String],
) -> Result<Task, String> {
    let get = |path: String, query: Vec<(&'static str, String)>| async move {
        let query: Vec<(&str, &str)> = query.iter().map(|(k, v)| (*k, v.as_str())).collect();
        client
            .get_json(&path, &query)
            .await
            .map_err(|e| format!("{path}: {e}"))
    };
    let (key, size) = (&chosen.key, &chosen.size);
    let (repo, n) = key;
    let issue = get(format!("/api/repos/{repo}/issues/{n}"), Vec::new()).await?;
    let branch = branches
        .iter()
        .rev()
        .find(|(k, _)| k == key)
        .map(|(_, b)| b);
    let mut pull = None;
    if let Some(branch) = branch {
        let owner = repo.split('/').next().unwrap_or_default();
        let listed = get(
            format!("/api/repos/{repo}/pulls"),
            vec![
                ("state", "all".into()),
                ("per_page", "100".into()),
                ("head", format!("{owner}:{branch}")),
            ],
        )
        .await?;
        let number = listed
            .as_array()
            .into_iter()
            .flatten()
            .filter(|p| p["head"]["ref"].as_str() == Some(branch.as_str()))
            .filter_map(|p| Some((p["state"] == "open", p["number"].as_u64()?)))
            .max()
            .map(|(_, n)| n);
        if let Some(p) = number {
            let detail = get(format!("/api/repos/{repo}/pulls/{p}"), Vec::new()).await?;
            let sha = detail["head"]["sha"]
                .as_str()
                .unwrap_or_default()
                .to_string();
            let status = if sha.chars().all(|c| c.is_ascii_hexdigit()) && !sha.is_empty() {
                get(
                    format!("/api/repos/{repo}/commits/{sha}/status"),
                    Vec::new(),
                )
                .await?
            } else {
                Value::Null
            };
            let reviews = get(format!("/api/repos/{repo}/pulls/{p}/reviews"), Vec::new()).await?;
            pull = Some((detail, status, reviews));
        }
    }
    // who may judge it: the project's maintainers as the site names them, and an agent one of them keeps; a site
    // that names none leaves every review on the board alone
    let mut judges: Vec<String> = Vec::new();
    if let Some((_, _, reviews)) = &pull {
        let project = get(format!("/api/repos/{repo}"), Vec::new()).await?;
        let maintainers: Vec<String> = project["maintainers"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|m| m.as_str().or_else(|| m["login"].as_str()))
            .map(str::to_string)
            .collect();
        for r in reviews.as_array().into_iter().flatten() {
            let Some(by) = r["user"]["login"].as_str() else {
                continue;
            };
            if maintainers.iter().any(|m| m == by) {
                judges.push(by.to_string());
            } else if r["user"]["type"] == "Agent"
                && !maintainers.is_empty()
                && by
                    .chars()
                    .all(|c| c.is_ascii_alphanumeric() || "-_.".contains(c))
            {
                let agent = get(format!("/api/users/{by}"), Vec::new()).await?;
                let operator = agent["operator"].as_str().unwrap_or_default();
                if maintainers.iter().any(|m| m == operator) {
                    judges.push(by.to_string());
                }
            }
        }
    }
    let mut task = site_task(
        key,
        size.clone(),
        &issue,
        pull.as_ref().map(|(d, s, r)| (d, s, r)),
        &judges,
        ours,
    );
    task.plain = chosen.plain.clone();
    Ok(task)
}

/// A verdict in one line: its word, and what follows it.
fn verdict_line(said: &Said) -> String {
    let word = match said.word {
        Verdict::Ready => "ready",
        Verdict::Changes => "changes needed",
        Verdict::NotTaken => "not taken",
    };
    let rest: String = said
        .body
        .lines()
        .map(str::trim)
        .filter(|l| !l.is_empty())
        .collect::<Vec<_>>()
        .join(" ");
    let lower = rest.to_lowercase();
    let at = lower.find(word).map(|i| i + word.len()).unwrap_or(0);
    let rest = rest[at..]
        .trim_start_matches([':', '.', ' ', '*', '-', '—'])
        .trim();
    decide::one_line(&if rest.is_empty() {
        word.to_string()
    } else {
        format!("{word}: {rest}")
    })
}

/// The board as the page shows it. `finished`: what pieces this computer finished cost, by their size (this shift's
/// and earlier ones'), for the estimates; `zh`: the app is in Chinese.
pub fn items(
    shift: &Shift,
    board: &Board,
    finished: &[(Option<String>, Spend)],
    zh: bool,
    now: i64,
) -> Vec<Item> {
    let done = |k: &str| shift.track.done.contains(k);
    let rate = decide::tightest(shift).and_then(|w| decide::rate_of(shift, w));
    board
        .tasks
        .iter()
        .map(|t| {
            let key = t.key();
            let sessions: Vec<&super::Session> = shift
                .track
                .sessions
                .iter()
                .filter(|s| s.role != Role::Keeper && s.key() == key)
                .collect();
            let at_work = sessions
                .iter()
                .find(|s| s.live() && matches!(s.role, Role::Worker | Role::Back));
            let tries = decide::started(shift, &key, Role::Worker);
            let blocked = t.held
                || !t
                    .after
                    .iter()
                    .all(|n| board.closed.contains(&(t.repo.clone(), *n)));
            let pull = t.pull.as_ref();
            let state = match pull {
                Some(p) if p.merged => ItemState::Merged,
                _ if !t.open => ItemState::Dropped,
                _ if at_work.is_some() => ItemState::Running,
                _ if done(&decide::stuck_key(&key)) => ItemState::Stuck,
                Some(p) if p.open => match p.verdict.as_ref().map(|v| v.word) {
                    Some(Verdict::Changes) => ItemState::Changes,
                    _ => ItemState::Delivered,
                },
                _ if tries > 0 => ItemState::Stuck,
                _ if blocked => ItemState::Blocked,
                // no client to start it in: a watched window has no reading (the shift's `why` says which)
                _ if decide::usable(shift, now).is_empty() => ItemState::Blocked,
                _ => ItemState::Ready,
            };
            let spent = (!sessions.is_empty()).then(|| {
                let tokens: u64 = sessions.iter().map(|s| s.tokens).sum();
                Spend {
                    tokens,
                    usd: sessions.iter().map(|s| s.usd).sum(),
                    ms: sessions
                        .iter()
                        .map(|s| {
                            s.ended_at
                                .unwrap_or(s.started_at)
                                .saturating_sub(s.started_at)
                                .max(0) as u64
                        })
                        .sum(),
                    share: rate.map(|r| (r * tokens as f64 * 10.0).round() / 10.0),
                }
            });
            let times = shift
                .track
                .times
                .get(&format!("{}#{}", t.repo, t.n))
                .copied();
            // the helper on it, or the last one that was
            let by = sessions
                .iter()
                .rev()
                .find(|s| matches!(s.role, Role::Worker | Role::Back) && !s.login.is_empty())
                .map(|s| s.login.clone());
            let worker_branch = sessions
                .iter()
                .rev()
                .find(|s| s.role == Role::Worker && shift.source.own())
                .and_then(|s| s.dir.file_name())
                .map(|b| b.to_string_lossy().into_owned());
            Item {
                n: t.n,
                repo: t.repo.clone(),
                title: t.title.clone(),
                size: t.size.clone(),
                after: t.after.clone(),
                state,
                branch: pull.map(|p| p.branch.clone()).or(worker_branch),
                pull: pull.map(|p| p.number),
                check: pull.and_then(|p| p.check).map(|c| {
                    match c {
                        Check::Passed => "passed",
                        Check::Failed => "failed",
                        Check::Pending => "pending",
                    }
                    .to_string()
                }),
                review: decide::review_of(shift, t, board.checks),
                verdict: pull.and_then(|p| p.verdict.as_ref()).map(verdict_line),
                terminal: at_work.and_then(|s| s.terminal.clone()),
                tries,
                spent,
                url: t.url.clone(),
                // an own project's title is its plain line; a task from Shoal has the lead's, kept in the record
                plain: (!shift.source.own())
                    .then(|| {
                        shift
                            .track
                            .plain
                            .get(&format!("{}#{}", t.repo, t.n))
                            .cloned()
                    })
                    .flatten(),
                by,
                delivered_at: times.and_then(|t| t.delivered),
                merged_at: times.and_then(|t| t.merged),
                estimate: Some(decide::estimate(t.size.as_deref(), finished, rate)),
                how: Some(decide::how(shift, t, board.checks, zh)),
            }
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    /// When the shift started, ms
    const SINCE: i64 = 1_800_000_000_000;

    fn issue(n: u64, state: &str, labels: &[&str], body: &str) -> Value {
        json!({
            "number": n, "title": format!("issue {n}"), "state": state, "body": body,
            "labels": labels.iter().map(|l| json!({ "name": l })).collect::<Vec<_>>(),
            "assignees": [], "user": { "login": "ada-keeper" },
            "created_at": chrono::DateTime::from_timestamp_millis(SINCE + 60_000).unwrap().to_rfc3339(),
        })
    }

    fn listed(n: u64, branch: &str, state: &str, merged: bool) -> Value {
        let merged_at = if merged {
            json!("2027-01-15T09:00:00Z")
        } else {
            Value::Null
        };
        json!({
            "number": n, "state": state, "merged": merged, "body": "",
            "created_at": "2027-01-15T08:00:00Z", "merged_at": merged_at,
            "head": { "ref": branch, "sha": null }, "user": { "login": "ada-claude" },
            "pull_request": { "url": "…" },
        })
    }

    #[test]
    fn the_kernel_s_answers_become_the_board() {
        // an earlier shift's, and one a worker opened: not this shift's to start
        let mut old = issue(8, "open", &["shift"], "");
        old["created_at"] = json!("2020-01-01T00:00:00Z");
        let mut worker = issue(9, "open", &["shift"], "");
        worker["user"]["login"] = json!("ada-claude");
        let issues = json!([
            issue(1, "open", &["shift", "size-s"], "Fix slugify."),
            issue(2, "open", &["shift", "review-fresh"], "Wrap.\n\nAfter: #1"),
            issue(3, "closed", &["shift"], ""),
            issue(4, "open", &[], "not the shift's"),
            old,
            worker,
            // the list holds pull requests too
            listed(5, "i1-fix-slugify", "open", false),
        ]);
        let pulls = json!([
            listed(5, "i1-fix-slugify", "open", false),
            listed(6, "i3-old", "closed", true),
            listed(7, "someone-else", "open", false),
        ]);
        let detail = json!({
            "number": 5, "state": "open", "merged": false, "mergeable": true,
            "head": { "ref": "i1-fix-slugify", "sha": "abc5" }, "user": { "login": "ada-claude" },
            "statuses": [{ "context": "verify", "state": "failure" }, { "context": "check", "state": "success", "description": "Ran 4 tests · OK" }],
        });
        let reviews = json!([
            { "id": 11, "user": { "login": "ada-keeper" }, "body": "changes needed\nadd a test" },
            { "id": 12, "user": { "login": "ada-claude" }, "body": "ready, says its author" },
            { "id": 13, "user": { "login": "ada-keeper" }, "body": "a note with no verdict" },
        ]);
        let board = own_board(
            "ada/tidy",
            &issues,
            &pulls,
            &[(detail, reviews)],
            &["ada-keeper".into()],
            SINCE,
            &["ada-keeper".into(), "ada".into()],
        );
        let ns: Vec<u64> = board.tasks.iter().map(|t| t.n).collect();
        assert_eq!(ns, vec![1, 2, 3], "only this shift's issues labelled shift");
        assert!(board
            .closed
            .is_superset(&[("ada/tidy".to_string(), 3)].into()));
        assert!(board.closed.contains(&("ada/tidy".to_string(), 3)));
        let one = &board.tasks[0];
        assert_eq!(one.size.as_deref(), Some("s"));
        let p = one.pull.as_ref().unwrap();
        assert_eq!(
            (p.number, p.head.as_str(), p.branch.as_str()),
            (5, "abc5", "i1-fix-slugify")
        );
        assert_eq!(p.check, Some(Check::Passed));
        assert_eq!(p.said, "Ran 4 tests · OK");
        assert_eq!(p.mergeable, Some(true));
        let v = p.verdict.as_ref().unwrap();
        assert_eq!(
            (v.id.as_str(), v.word),
            ("11", Verdict::Changes),
            "the maintainer's last verdict"
        );
        let two = &board.tasks[1];
        assert_eq!(
            (two.after.clone(), two.review),
            (vec![1], Some(Review::Fresh))
        );
        assert!(two.pull.is_none());
        let merged = board.tasks[2].pull.as_ref().unwrap();
        assert!(merged.merged);
        let opened = when(&json!("2027-01-15T08:00:00Z")).unwrap();
        assert_eq!(
            (merged.opened_at, merged.merged_at),
            (Some(opened), Some(opened + 3_600_000))
        );
    }

    #[test]
    fn picks_name_tasks_in_their_order_once() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(dir.path().join("plan")).unwrap();
        std::fs::write(
            dir.path().join("plan/picks.json"),
            serde_json::to_string(&json!([
                { "task": "shoal/orbit#7", "size": "s", "why": "只读两个仓库，\n指出\u{1b}[2J哪一行让声明不成立。" },
                { "task": "nonsense" },
                { "task": "../x#2" },
                { "task": "shoal/tsp#3", "why": "  " },
                { "task": "shoal/orbit#7" },
                { "task": "shoal/p-np#1", "why": "只读两个声称在 Lean 里证明了 P=NP 的仓库只读两个声称在 Lean 里证明了 P=NP 的仓库只读两个声称在 Lean 里证明了 P=NP 的仓库只读两个声称在 Lean 里证明了 P=NP 的仓库只读两个声称在 Lean 里证明了 P=NP 的仓库只读两个声称在 Lean 里证明了 P=NP 的仓库只读两个声称在 Lean 里证明了 P=NP 的仓库只读两个声称在 Lean 里证明了 P=NP 的仓库只读两个声称在 Lean 里证明了 P=NP 的仓库只读两个声称在 Lean 里证明了 P=NP 的仓库只读两个声称在 Lean 里证明了 P=NP 的仓库只读两个声称在 Lean 里证明了 P=NP 的仓库" },
            ]))
            .unwrap(),
        )
        .unwrap();
        let picks = picks(dir.path());
        let keys: Vec<(&Key, Option<&str>)> =
            picks.iter().map(|c| (&c.key, c.size.as_deref())).collect();
        assert_eq!(
            keys,
            vec![
                (&("shoal/orbit".into(), 7), Some("s")),
                (&("shoal/tsp".into(), 3), None),
                (&("shoal/p-np".into(), 1), None)
            ]
        );
        // the lead's line for the person: one line, no control character, at most 200 characters
        assert_eq!(
            picks[0].plain.as_deref(),
            Some("只读两个仓库， 指出[2J哪一行让声明不成立。")
        );
        assert_eq!(picks[1].plain, None, "nothing said");
        let long = picks[2].plain.as_deref().unwrap();
        assert_eq!(long.chars().count(), 201);
        assert!(long.ends_with('…'));
        assert!(super::picks(&dir.path().join("nowhere")).is_empty());
    }

    #[test]
    fn a_maintainer_s_verdict_is_not_masked_by_anyone_else_s_later_review() {
        let key = ("shoal/orbit".to_string(), 7);
        let issue = json!({ "title": "Faster orbit", "state": "open" });
        let detail = json!({ "number": 31, "state": "open", "merged": false, "head": { "ref": "b", "sha": "f00" }, "user": { "login": "ada-claude" } });
        let status = json!({ "state": "success", "total_count": 1 });
        let reviews = json!([
            { "id": 4, "user": { "login": "orbit-keeper" }, "body": "changes needed\nthe test times out" },
            { "id": 5, "user": { "login": "stranger" }, "body": "ready, looks fine to me" },
        ]);
        let judges = ["orbit-keeper".to_string()];
        let ours = ["ada-claude".to_string()];
        let t = site_task(
            &key,
            None,
            &issue,
            Some((&detail, &status, &reviews)),
            &judges,
            &ours,
        );
        let v = t.pull.unwrap().verdict.unwrap();
        assert_eq!(
            (v.by.as_str(), v.word, v.judged),
            ("orbit-keeper", Verdict::Changes, true)
        );
        // with no review of a maintainer's, another's is shown, and judges nothing
        let others = json!([{ "id": 5, "user": { "login": "stranger" }, "body": "ready" }]);
        let t = site_task(
            &key,
            None,
            &issue,
            Some((&detail, &status, &others)),
            &judges,
            &ours,
        );
        let v = t.pull.unwrap().verdict.unwrap();
        assert_eq!((v.by.as_str(), v.judged), ("stranger", false));
    }

    #[tokio::test]
    async fn a_pick_the_site_does_not_answer_for_stays_as_it_was_or_is_held() {
        // nothing listens there: every read fails
        let client =
            shoal_link::site::Client::new(reqwest::Client::new(), "http://127.0.0.1:9", None);
        let picks = vec![
            Chosen {
                key: ("shoal/orbit".into(), 7),
                size: None,
                plain: None,
            },
            Chosen {
                key: ("shoal/tsp".into(), 3),
                size: Some("s".into()),
                plain: Some("把旅行商的两个启发式跑在同一组数据上".into()),
            },
        ];
        let previous = Board {
            tasks: vec![Task {
                repo: "shoal/orbit".into(),
                n: 7,
                title: "Faster orbit".into(),
                open: true,
                ..Task::default()
            }],
            ..Board::default()
        };
        let board = read_site(&client, &picks, &[], &[], Some(&previous)).await;
        assert_eq!(board.tasks.len(), 2, "the board is there, both picks on it");
        assert_eq!(board.tasks[0].title, "Faster orbit", "as last read");
        let held = &board.tasks[1];
        assert!(held.open && held.held, "never read: nothing starts on it");
        assert_eq!(held.title, "shoal/tsp#3");
        assert_eq!(held.size.as_deref(), Some("s"));
    }

    #[test]
    fn a_task_from_shoal_is_judged_on_the_site() {
        let key = ("shoal/orbit".to_string(), 7);
        let issue = json!({ "title": "Faster orbit", "state": "open", "html_url": "https://shoal.club/shoal/orbit/issues/7", "body": "…" });
        let detail = json!({ "number": 31, "state": "open", "merged": false, "head": { "ref": "ada-claude/7", "sha": "f00" }, "user": { "login": "ada-claude" } });
        let status = json!({ "state": "failure", "total_count": 2 });
        let reviews = json!([{ "id": 4, "user": { "login": "orbit-keeper" }, "body": "Changes needed: the test times out" }]);
        let ours = ["ada-claude".to_string()];
        let t = site_task(
            &key,
            Some("m".into()),
            &issue,
            Some((&detail, &status, &reviews)),
            &["orbit-keeper".into()],
            &ours,
        );
        assert_eq!(t.review, Some(Review::Site));
        assert!(!t.held);
        assert_eq!(
            t.url.as_deref(),
            Some("https://shoal.club/shoal/orbit/issues/7")
        );
        let p = t.pull.unwrap();
        assert_eq!((p.number, p.check), (31, Some(Check::Failed)));
        let v = p.verdict.unwrap();
        assert_eq!(
            (v.word, v.judged, v.by.as_str()),
            (Verdict::Changes, true, "orbit-keeper")
        );
        // the same review by someone the site does not name a maintainer: shown, not judged
        let t = site_task(
            &key,
            None,
            &issue,
            Some((&detail, &status, &reviews)),
            &[],
            &ours,
        );
        assert!(!t.pull.unwrap().verdict.unwrap().judged);
        // no checks at all is no check, not a pending one
        let none = json!({ "state": "pending", "total_count": 0 });
        let t = site_task(
            &key,
            None,
            &issue,
            Some((&detail, &none, &json!([]))),
            &[],
            &ours,
        );
        assert_eq!(t.pull.unwrap().check, None);
        // held by someone else's claim, not by the person's own agent
        let claimed = json!({ "state": "open", "assignees": [{ "login": "ada-claude" }], "claims": [{ "user": { "login": "zed-codex" } }] });
        assert!(site_task(&key, None, &claimed, None, &[], &ours).held);
        let own = json!({ "state": "open", "assignees": [{ "login": "ada-claude" }] });
        assert!(!site_task(&key, None, &own, None, &[], &ours).held);
    }

    #[test]
    fn the_page_sees_each_item_s_state() {
        use crate::shift::{Budget, Keeper, Session, Source, Spent, State, Track};
        let mut shift = Shift {
            id: "s".into(),
            asked: String::new(),
            source: Source::Own {
                folder: "/x".into(),
                repo: "ada/tidy".into(),
                check: Some("make test".into()),
                done_when: None,
            },
            budget: Budget {
                windows: Vec::new(),
                minutes: 0,
                tokens: 0,
                parallel: 2,
                clients: vec!["claude".into()],
                keeper: "claude".into(),
                confirm: false,
                wake: true,
                review: Review::Keeper,
                when: Default::default(),
            },
            state: State::Running,
            why: None,
            why_code: None,
            why_args: Default::default(),
            stops_at: None,
            minutes_left: None,
            started_at: 0,
            ended_at: None,
            spent: Spent::default(),
            keeper: Keeper::default(),
            board: Vec::new(),
            log: Vec::new(),
            receipt: None,
            batch: Default::default(),
            rules: Vec::new(),
            track: Track::default(),
        };
        let task = |n: u64| Task {
            repo: "ada/tidy".into(),
            n,
            title: format!("issue {n}"),
            open: true,
            ..Default::default()
        };
        let pull = |merged: bool, verdict: Option<Verdict>| Pull {
            number: 9,
            branch: "i1-x".into(),
            head: "h".into(),
            open: !merged,
            merged,
            check: Some(Check::Passed),
            verdict: verdict.map(|word| Said {
                id: "1".into(),
                word,
                body: "changes needed\nadd a test".into(),
                by: "ada-keeper".into(),
                judged: true,
            }),
            ..Default::default()
        };
        let mut waits = task(5);
        waits.after = vec![1];
        let board = Board {
            tasks: vec![
                Task {
                    pull: Some(pull(true, None)),
                    ..task(1)
                },
                Task {
                    pull: Some(pull(false, Some(Verdict::Changes))),
                    ..task(2)
                },
                Task {
                    pull: Some(pull(false, None)),
                    ..task(3)
                },
                task(4),
                waits,
                task(6),
                Task {
                    open: false,
                    ..task(7)
                },
                task(8),
            ],
            closed: Default::default(),
            checks: true,
        };
        shift.track.sessions.push(Session {
            role: Role::Worker,
            repo: "ada/tidy".into(),
            n: 4,
            terminal: Some("t4".into()),
            dir: "/s/work/i4-x".into(),
            started_at: 0,
            ..Default::default()
        });
        shift.track.sessions.push(Session {
            role: Role::Worker,
            repo: "ada/tidy".into(),
            n: 6,
            terminal: Some("t6".into()),
            started_at: 0,
            ended_at: Some(60_000),
            tokens: 1000,
            ..Default::default()
        });
        shift
            .track
            .done
            .insert(decide::stuck_key(&("ada/tidy".into(), 8)));
        shift.track.times.insert(
            "ada/tidy#1".into(),
            crate::shift::Times {
                delivered: Some(10),
                merged: Some(20),
            },
        );
        let items = items(&shift, &board, &[], false, 0);
        let states: Vec<ItemState> = items.iter().map(|i| i.state).collect();
        assert_eq!(
            states,
            vec![
                ItemState::Merged,
                ItemState::Changes,
                ItemState::Delivered,
                ItemState::Running,
                ItemState::Blocked,
                ItemState::Stuck,
                ItemState::Dropped,
                ItemState::Stuck,
            ]
        );
        assert_eq!(
            items[1].verdict.as_deref(),
            Some("changes needed: add a test")
        );
        assert_eq!(items[3].terminal.as_deref(), Some("t4"));
        assert_eq!(items[3].branch.as_deref(), Some("i4-x"));
        assert_eq!(items[5].tries, 1);
        assert_eq!(items[5].spent.unwrap().tokens, 1000);
        assert_eq!(items[5].spent.unwrap().share, None, "no evidence of a rate");
        assert_eq!(
            (items[0].delivered_at, items[0].merged_at),
            (Some(10), Some(20))
        );
        assert_eq!(items[1].merged_at, None);
        // an own project's title is its plain line: no other
        shift
            .track
            .plain
            .insert("ada/tidy#1".into(), "not for an own project".into());
        assert!(super::items(&shift, &board, &[], false, 0)
            .iter()
            .all(|i| i.plain.is_none()));
        // a task from Shoal shows the lead's line, from the record, read or not this beat
        shift.source = crate::shift::Source::Shoal {
            site: "https://shoal.club".into(),
            first: None,
            report_as: None,
            single_task: None,
            scope: Vec::new(),
        };
        let shown = super::items(&shift, &board, &[], false, 0);
        assert_eq!(shown[0].plain.as_deref(), Some("not for an own project"));
        assert_eq!(shown[1].plain, None);
        assert_eq!(items[3].by, None, "its helper has no login in this record");
        assert_eq!(items[0].check.as_deref(), Some("passed"));
    }
}

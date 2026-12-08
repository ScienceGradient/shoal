//! Persistent state for this managed order's submitted pull requests.
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};

#[derive(Debug, Default, Clone, Serialize, Deserialize, PartialEq)]
pub struct Reviews {
    #[serde(default)]
    pub since: Option<i64>,
    pub pulls: BTreeMap<String, Pull>,
    pub completed: BTreeSet<String>,
    pub repair: Option<String>,
    pub more: bool,
}

#[derive(Debug, Default, Clone, Serialize, Deserialize, PartialEq)]
pub struct Pull {
    pub head: Option<String>,
    pub checked: i64,
    pub handled: BTreeSet<String>,
    pub pending: BTreeSet<String>,
}

pub fn endpoint(key: &str) -> Option<String> {
    let (repo, number) = key.split_once('#')?;
    let (owner, name) = repo.split_once('/')?;
    for part in [owner, name] {
        if part.is_empty()
            || part.len() > 100
            || part.starts_with('.')
            || !part
                .bytes()
                .all(|c| c.is_ascii_alphanumeric() || b"._-".contains(&c))
        {
            return None;
        }
    }
    let n = number.parse::<u32>().ok()?;
    if n == 0 || number != n.to_string() {
        return None;
    }
    Some(format!("/api/repos/{owner}/{name}/pulls/{n}/follow-up"))
}

#[derive(Deserialize)]
pub struct Snapshot {
    pub state: String,
    pub head: Option<String>,
    pub created: Option<i64>,
    pub changes: Option<u64>,
    #[serde(default)]
    pub failed: Vec<String>,
}

impl Pull {
    pub fn refresh(&mut self, snapshot: Snapshot) {
        let mut current = BTreeSet::new();
        if let Some(review) = snapshot.changes {
            current.insert(format!("review:{review}"));
        }
        if let Some(head) = &snapshot.head {
            for check in snapshot.failed {
                current.insert(format!("check:{head}:{check}"));
            }
        }
        self.head = snapshot.head;
        self.pending = current.difference(&self.handled).cloned().collect();
    }
}

impl Reviews {
    pub fn count(&self) -> usize {
        self.pulls.values().filter(|p| p.head.is_some()).count()
    }
    pub fn add(&mut self, key: &str) -> Result<(), String> {
        if key.is_empty() {
            return Ok(());
        }
        endpoint(key).ok_or("Invalid delivered PR reference")?;
        if !self.completed.contains(key) {
            self.pulls.entry(key.to_owned()).or_default();
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn snapshot(head: &str, verdict: Option<u64>, failed: &[&str]) -> Snapshot {
        Snapshot {
            head: Some(head.into()),
            changes: verdict,
            failed: failed.iter().map(|s| s.to_string()).collect(),
            created: Some(0),
            state: "open".into(),
        }
    }
    #[test]
    fn current_head_only_and_one_repair_per_verdict() {
        let mut p = Pull::default();
        p.refresh(snapshot("old", Some(17), &["build", "verify"]));
        assert_eq!(p.pending.len(), 3);
        p.handled.append(&mut p.pending);
        let mut p: Pull = serde_json::from_slice(&serde_json::to_vec(&p).unwrap()).unwrap();
        p.refresh(snapshot("old", Some(17), &["build"]));
        assert!(p.pending.is_empty());
        p.refresh(snapshot("new", None, &[]));
        assert!(p.pending.is_empty());
        p.refresh(snapshot("new", Some(19), &["build"]));
        assert_eq!(
            p.pending,
            BTreeSet::from(["review:19".into(), "check:new:build".into()])
        );
        p.refresh(snapshot("new", None, &[]));
        assert!(p.pending.is_empty());
    }
    #[test]
    fn marker_accepts_only_canonical_repo_and_number() {
        for key in [
            "https://other/a/b#1",
            "../repo#1",
            "a/b?x#1",
            "a/b#001",
            "a/b#0",
            "a/b#1\nnext",
        ] {
            assert!(endpoint(key).is_none());
        }
        assert_eq!(
            endpoint("shoal/proof#12").as_deref(),
            Some("/api/repos/shoal/proof/pulls/12/follow-up")
        );
    }
}

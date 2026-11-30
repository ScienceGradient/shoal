//! What each plan's windows came to, kept on this computer in `quota-history.json` beside the settings.
//!
//! No client keeps this history, so it is written down here from the readings as they are taken, window open or
//! not: per window (`<client>:<window>`), how much of each past window was used by the time it reset, and the
//! readings of the window that is running. A past window is recorded only when it was read close to its reset;
//! the rest stay unknown rather than guessed. The file also remembers which notices a window has had
//! (`notices`), so a restart tells nobody twice.

use std::collections::BTreeMap;
use std::path::PathBuf;
use std::sync::Mutex;

use serde::{Deserialize, Serialize};

use crate::notices::{Notice, Told, Wants};
use crate::rule;
use crate::subscription::SubscriptionQuota;

/// Past windows kept per plan window.
const KEEP: usize = 12;
/// The running window's readings are kept at least a sixtieth of the window apart, so a window holds about sixty.
const POINTS: i64 = 60;

/// A reading counts for a window's end only if taken this close to the reset: a tenth of the window, an hour at
/// most.
fn close_enough(span: i64) -> i64 {
    (span / 10).min(3_600_000)
}

/// A past window: when it reset, and the points used by then.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PastWindow {
    pub resets_at: String,
    pub used: u8,
}

/// The last reading of the window that is running.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Current {
    pub resets_at: String,
    pub used: u8,
    /// When it was read, in milliseconds
    pub at: i64,
    /// How long the window runs, in milliseconds
    pub span: i64,
}

/// One reading of the running window.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
pub struct Point {
    pub at: i64,
    pub used: u8,
}

/// What is kept of one window of one plan.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct Window {
    pub past: Vec<PastWindow>,
    pub current: Option<Current>,
    pub readings: Vec<Point>,
    #[serde(skip_serializing_if = "Told::nothing")]
    pub told: Told,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(default)]
struct Record {
    windows: BTreeMap<String, Window>,
}

fn points_used(utilization: f64) -> u8 {
    utilization.round().clamp(0.0, 100.0) as u8
}

impl Window {
    /// Takes a reading of this window in. A window whose reset has come is closed with its last reading, if that
    /// reading was close enough to the reset. False when the reading says nothing new.
    fn take(&mut self, reading: Current, now: i64) -> bool {
        let mut changed = false;
        if let Some(last) = self
            .current
            .as_ref()
            .filter(|last| last.resets_at != reading.resets_at)
        {
            // a reset time that only moved before it came is the same window still
            let ended = rule::reset_ms(Some(&last.resets_at)).filter(|end| *end <= now);
            if let Some(end) = ended {
                let known = self.past.iter().any(|w| w.resets_at == last.resets_at);
                if end - last.at <= close_enough(last.span) && !known {
                    self.past.push(PastWindow {
                        resets_at: last.resets_at.clone(),
                        used: last.used,
                    });
                    let extra = self.past.len().saturating_sub(KEEP);
                    self.past.drain(..extra);
                }
                self.readings.clear();
                changed = true;
            }
        }
        let same = self.current.as_ref().is_some_and(|last| {
            last.resets_at == reading.resets_at
                && last.used == reading.used
                && last.at >= reading.at
        });
        if same && !changed {
            return false;
        }
        let point = Point {
            at: reading.at,
            used: reading.used,
        };
        let gap = reading.span / POINTS;
        self.current = Some(reading);
        self.note(point, gap);
        true
    }

    /// Adds a reading to the running window's, thinned: the newest is always kept, the ones before it `gap`
    /// apart. A reading older than the newest (a client's own record, read late) is not put after it.
    fn note(&mut self, point: Point, gap: i64) {
        let n = self.readings.len();
        if n > 0 && point.at <= self.readings[n - 1].at {
            return;
        }
        if n >= 2 && self.readings[n - 1].at - self.readings[n - 2].at < gap {
            self.readings[n - 1] = point;
        } else {
            self.readings.push(point);
        }
    }
}

impl Record {
    fn record(&mut self, quota: &SubscriptionQuota, now: i64) -> bool {
        if !quota.success {
            return false;
        }
        let mut changed = false;
        for tier in &quota.tiers {
            // only a window with a known length and a reset time has an end to speak of
            let (Some(span), Some(resets_at)) = (rule::span_ms(&tier.name), &tier.resets_at) else {
                continue;
            };
            let reading = Current {
                resets_at: resets_at.clone(),
                used: points_used(tier.utilization),
                at: quota.queried_at.unwrap_or(now),
                span,
            };
            let key = format!("{}:{}", quota.tool, tier.name);
            changed |= self.windows.entry(key).or_default().take(reading, now);
        }
        changed
    }

    /// Takes in the record the page kept in its own storage before this file existed: its past windows join the
    /// ones here (the newest twelve stay), and its running window is taken where none is known here.
    fn take_in(&mut self, tide: &serde_json::Value) -> bool {
        let Some(entries) = tide.as_object() else {
            return false;
        };
        let mut changed = false;
        for (key, entry) in entries {
            let past: Vec<PastWindow> = entry
                .get("past")
                .and_then(serde_json::Value::as_array)
                .into_iter()
                .flatten()
                .filter_map(|window| {
                    let resets_at = window.get("resetsAt")?.as_str()?;
                    rule::reset_ms(Some(resets_at))?;
                    Some(PastWindow {
                        resets_at: resets_at.to_string(),
                        used: points_used(window.get("used")?.as_f64()?),
                    })
                })
                .collect();
            let current = entry.get("current").and_then(|current| {
                Some(Current {
                    resets_at: current.get("resetsAt")?.as_str()?.to_string(),
                    used: points_used(current.get("used")?.as_f64()?),
                    at: current.get("at")?.as_f64()? as i64,
                    span: current.get("span")?.as_f64()? as i64,
                })
            });
            if past.is_empty() && current.is_none() {
                continue;
            }
            let window = self.windows.entry(key.clone()).or_default();
            for old in past {
                let at = rule::reset_ms(Some(&old.resets_at));
                if !window
                    .past
                    .iter()
                    .any(|w| rule::reset_ms(Some(&w.resets_at)) == at)
                {
                    window.past.push(old);
                    changed = true;
                }
            }
            window
                .past
                .sort_by_key(|w| rule::reset_ms(Some(&w.resets_at)));
            let extra = window.past.len().saturating_sub(KEEP);
            window.past.drain(..extra);
            if window.current.is_none() && current.is_some() {
                window.current = current;
                changed = true;
            }
        }
        changed
    }
}

/// The history, in memory and in its file. Every change is written at once, whole or not at all, readable by
/// the person alone.
pub struct History {
    path: Option<PathBuf>,
    record: Mutex<Record>,
}

impl History {
    /// The history kept in `path`. A file that is missing or damaged starts an empty one.
    pub fn open(path: PathBuf) -> Self {
        let record = std::fs::read_to_string(&path)
            .ok()
            .and_then(|text| serde_json::from_str(&text).ok())
            .unwrap_or_default();
        Self {
            path: Some(path),
            record: Mutex::new(record),
        }
    }

    /// The history of this computer: `quota-history.json` in the app's data folder.
    pub fn of_this_computer() -> Self {
        Self::open(shoal_base::config::get_app_config_dir().join("quota-history.json"))
    }

    fn change<R>(&self, change: impl FnOnce(&mut Record) -> (bool, R)) -> R {
        let mut record = self.record.lock().unwrap_or_else(|e| e.into_inner());
        let (changed, out) = change(&mut record);
        if let (true, Some(path)) = (changed, &self.path) {
            if let Err(e) = shoal_base::config::write_json_file_private(path, &*record) {
                log::warn!("could not write the quota history: {e}");
            }
        }
        out
    }

    /// Writes a reading down. True when it said something new.
    pub fn record(&self, quota: &SubscriptionQuota, now: i64) -> bool {
        self.change(|record| {
            let changed = record.record(quota, now);
            (changed, changed)
        })
    }

    /// The notices this reading calls for, each once per window: what was told is remembered here. When several
    /// windows of one plan call for the same notice at once, the person hears it once, of the most pressing.
    pub fn notices(&self, quota: &SubscriptionQuota, wants: &Wants, now: i64) -> Vec<Notice> {
        self.change(|record| {
            let mut notices = Vec::new();
            let mut changed = false;
            for tier in quota.tiers.iter().filter(|_| quota.success) {
                let key = format!("{}:{}", quota.tool, tier.name);
                let before = record.windows.get(&key).map(|w| w.told).unwrap_or_default();
                let mut told = before;
                notices.extend(crate::notices::due(
                    &mut told,
                    &quota.tool,
                    tier,
                    wants,
                    now,
                ));
                if told != before {
                    record.windows.entry(key).or_default().told = told;
                    changed = true;
                }
            }
            (changed, crate::notices::most_pressing(notices))
        })
    }

    /// Takes in what the page kept in its own storage (see [`Record::take_in`]). True when something was new.
    pub fn take_in(&self, tide: &serde_json::Value) -> bool {
        self.change(|record| {
            let changed = record.take_in(tide);
            (changed, changed)
        })
    }

    /// Every window's history, by `<client>:<window>`, as the page draws it.
    pub fn windows(&self) -> BTreeMap<String, Window> {
        self.record
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .windows
            .clone()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::subscription::{CredentialStatus, QuotaTier};

    const HOUR: i64 = 3_600_000;
    /// 2026-11-02T08:00:00Z
    const T0: i64 = 1_793_606_400_000;

    fn iso(ms: i64) -> String {
        chrono::DateTime::from_timestamp_millis(ms)
            .unwrap()
            .to_rfc3339()
    }

    fn reading(used: f64, resets_at: i64, at: i64) -> SubscriptionQuota {
        quota(&[("five_hour", used, Some(resets_at))], at)
    }

    fn quota(tiers: &[(&str, f64, Option<i64>)], at: i64) -> SubscriptionQuota {
        SubscriptionQuota {
            tool: "claude".to_string(),
            credential_status: CredentialStatus::Valid,
            credential_message: None,
            success: true,
            tiers: tiers
                .iter()
                .map(|(name, used, resets_at)| QuotaTier {
                    name: name.to_string(),
                    utilization: *used,
                    resets_at: resets_at.map(iso),
                    used_value_usd: None,
                    max_value_usd: None,
                })
                .collect(),
            extra_usage: None,
            reset_credits: None,
            credits_balance: None,
            source: None,
            error: None,
            queried_at: Some(at),
        }
    }

    fn five_hour(record: &Record) -> &Window {
        &record.windows["claude:five_hour"]
    }

    #[test]
    fn closes_a_window_with_its_last_reading_once_the_next_window_shows_up() {
        let mut record = Record::default();
        assert!(record.record(&reading(30.0, T0 + HOUR, T0), T0));
        let late = T0 + HOUR * 9 / 10;
        assert!(record.record(&reading(64.0, T0 + HOUR, late), late));
        let next = T0 + HOUR * 12 / 10;
        assert!(record.record(&reading(2.0, T0 + 6 * HOUR, next), next));
        assert_eq!(
            five_hour(&record).past,
            vec![PastWindow {
                resets_at: iso(T0 + HOUR),
                used: 64
            }]
        );
        assert_eq!(five_hour(&record).current.as_ref().unwrap().used, 2);
        // the new window's readings start over
        assert_eq!(
            five_hour(&record).readings,
            vec![Point { at: next, used: 2 }]
        );
    }

    #[test]
    fn leaves_a_window_unknown_when_the_last_reading_was_long_before_its_reset() {
        let mut record = Record::default();
        record.record(&reading(30.0, T0 + 4 * HOUR, T0), T0);
        record.record(&reading(5.0, T0 + 9 * HOUR, T0 + 5 * HOUR), T0 + 5 * HOUR);
        assert!(five_hour(&record).past.is_empty());
    }

    #[test]
    fn does_not_close_a_window_whose_reset_time_only_moved_before_it_came() {
        let mut record = Record::default();
        record.record(&reading(30.0, T0 + 2 * HOUR, T0), T0);
        record.record(
            &reading(31.0, T0 + 2 * HOUR + 1000, T0 + 60_000),
            T0 + 60_000,
        );
        assert!(five_hour(&record).past.is_empty());
        assert_eq!(five_hour(&record).readings.len(), 2);
    }

    #[test]
    fn a_reading_that_repeats_changes_nothing() {
        let mut record = Record::default();
        assert!(record.record(&reading(30.0, T0 + HOUR, T0), T0));
        let before = record.clone();
        assert!(!record.record(&reading(30.0, T0 + HOUR, T0), T0));
        assert_eq!(record, before);
    }

    #[test]
    fn keeps_the_newest_twelve_past_windows() {
        let mut record = Record::default();
        for n in 0..15 {
            let end = T0 + (n + 1) * 5 * HOUR;
            // read five minutes before each reset
            record.record(&reading(n as f64, end, end - 5 * 60_000), end - 5 * 60_000);
        }
        let past = &five_hour(&record).past;
        assert_eq!(past.len(), 12);
        assert_eq!(past[0].used, 2);
        assert_eq!(past[11].used, 13);
    }

    #[test]
    fn the_running_windows_readings_are_thinned_and_the_newest_always_kept() {
        let mut record = Record::default();
        let end = T0 + 5 * HOUR;
        // a reading a minute for three hours: a five-hour window keeps them five minutes apart
        for minute in 0..=180 {
            let at = T0 + minute * 60_000;
            record.record(&reading(minute as f64 / 2.0, end, at), at);
        }
        let readings = &five_hour(&record).readings;
        assert_eq!(readings.first().unwrap().at, T0);
        assert_eq!(readings.last().unwrap().at, T0 + 180 * 60_000);
        assert!(readings.len() <= 38, "{}", readings.len());
        assert!(readings
            .windows(2)
            .rev()
            .skip(1)
            .all(|pair| pair[1].at - pair[0].at >= 5 * 60_000));
        // an older reading that arrives late is not put after a newer one
        record.record(&reading(99.0, end, T0 + 60_000), T0 + 181 * 60_000);
        assert_eq!(
            five_hour(&record).readings.last().unwrap().at,
            T0 + 180 * 60_000
        );
    }

    #[test]
    fn only_windows_with_a_length_and_a_reset_are_written_down() {
        let mut record = Record::default();
        let tiers = [
            ("five_hour", 10.0, None),
            ("credits", 50.0, Some(T0 + HOUR)),
            ("3_day", 20.0, Some(T0 + HOUR)),
        ];
        assert!(record.record(&quota(&tiers, T0), T0));
        assert_eq!(
            record.windows.keys().collect::<Vec<_>>(),
            vec!["claude:3_day"]
        );
        assert_eq!(
            record.windows["claude:3_day"]
                .current
                .as_ref()
                .unwrap()
                .span,
            72 * HOUR
        );
        let mut failed = reading(10.0, T0 + HOUR, T0);
        failed.success = false;
        assert!(!record.record(&failed, T0));
    }

    #[test]
    fn the_file_is_private_whole_and_read_again_at_the_next_start() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("data").join("quota-history.json");
        let history = History::open(path.clone());
        assert!(history.windows().is_empty());
        assert!(history.record(&reading(30.0, T0 + HOUR, T0), T0));
        assert!(!history.record(&reading(30.0, T0 + HOUR, T0), T0));

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(&path).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode, 0o600);
        }
        // nothing half written is left beside it
        let beside: Vec<_> = std::fs::read_dir(path.parent().unwrap())
            .unwrap()
            .map(|entry| entry.unwrap().file_name())
            .collect();
        assert_eq!(beside, vec!["quota-history.json"]);

        let again = History::open(path.clone());
        assert_eq!(again.windows(), history.windows());
        assert_eq!(again.windows()["claude:five_hour"].readings.len(), 1);

        // a damaged file starts over, and the next reading writes a whole one
        std::fs::write(&path, "{ not json").unwrap();
        let fresh = History::open(path.clone());
        assert!(fresh.windows().is_empty());
        assert!(fresh.record(&reading(40.0, T0 + HOUR, T0), T0));
        assert_eq!(History::open(path).windows().len(), 1);
    }

    #[test]
    fn what_the_page_kept_is_taken_in_once_and_nothing_is_lost() {
        let dir = tempfile::tempdir().unwrap();
        let history = History::open(dir.path().join("quota-history.json"));
        // the background reader has already closed one window here
        history.record(&reading(50.0, T0 + HOUR, T0 + HOUR - 60_000), T0 + HOUR);
        history.record(
            &reading(1.0, T0 + 6 * HOUR, T0 + HOUR + 60_000),
            T0 + HOUR + 60_000,
        );

        let tide = serde_json::json!({
            "claude:five_hour": {
                "past": [
                    { "resetsAt": iso(T0 - 9 * HOUR), "used": 80 },
                    { "resetsAt": iso(T0 - 4 * HOUR), "used": 12.4 },
                    { "resetsAt": iso(T0 + HOUR), "used": 99 },
                    { "resetsAt": "not a time", "used": 5 },
                    { "used": 5 }
                ],
                "current": { "key": "claude:five_hour", "resetsAt": iso(T0 + HOUR), "used": 3, "at": T0, "span": 5 * HOUR }
            },
            "codex:seven_day": {
                "past": [],
                "current": { "key": "codex:seven_day", "resetsAt": iso(T0 + 24 * HOUR), "used": 41, "at": T0, "span": 168 * HOUR }
            },
            "gemini:gemini_pro": { "past": [], "current": null },
            "broken": 7
        });
        assert!(history.take_in(&tide));
        let windows = history.windows();
        let claude = &windows["claude:five_hour"];
        assert_eq!(
            claude
                .past
                .iter()
                .map(|w| (w.resets_at.clone(), w.used))
                .collect::<Vec<_>>(),
            vec![
                (iso(T0 - 9 * HOUR), 80),
                (iso(T0 - 4 * HOUR), 12),
                // the window both knew keeps what was read here
                (iso(T0 + HOUR), 50),
            ]
        );
        assert_eq!(claude.current.as_ref().unwrap().used, 1);
        assert_eq!(
            windows["codex:seven_day"].current.as_ref().unwrap().used,
            41
        );
        assert!(!windows.contains_key("gemini:gemini_pro"));
        assert!(!windows.contains_key("broken"));

        // taken in again, it changes nothing
        assert!(!history.take_in(&tide));
        assert!(!history.take_in(&serde_json::json!("nonsense")));
        assert_eq!(history.windows(), windows);
    }
}

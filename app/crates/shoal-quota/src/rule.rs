//! The one rule about a plan's windows: what each is called and how long it runs, when it is low, and how much of
//! it will go unused at this pace.
//!
//! The figures and the names are a table (`rule.json`) that the page reads too (`src/components/quota/rule.ts`);
//! the arithmetic is written here and there, and both are held to the same cases
//! (`tests/fixtures/rule_cases.json`). "Low" is the site's last band (`band` in its `shifts.ts`: 85% used or
//! more), so the app and the site say the same of the same window. The tray's lines and the notices read this
//! module; nothing else in the app has a threshold of its own.

use std::str::FromStr;
use std::sync::LazyLock;

use serde::{Deserialize, Serialize};
use shoal_base::app_config::AppType;

use crate::subscription::{window_seconds_to_tier_name, SubscriptionQuota};
use crate::usage_cache::UsageCache;

const HOUR_MS: i64 = 3_600_000;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Table {
    low_used: f64,
    keep: Keep,
    forecast: ForecastRule,
    spare: SpareRule,
    windows: Vec<Row>,
    by_length: ByLength,
}

#[derive(Deserialize)]
struct Keep {
    default: f64,
    max: f64,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ForecastRule {
    /// A pace says little in the first part of a window: nothing is forecast in its first 1/`quiet_part`
    quiet_part: i64,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SpareRule {
    /// Spare time is about now: only a window that resets within this many hours has any
    within_hours: i64,
    /// Fewer usable points than this are not worth saying
    min: f64,
    /// A window is about to reset in its last 1/`last_part` (and never earlier than `within_hours` before)
    last_part: i64,
}

#[derive(Deserialize)]
struct Row {
    name: String,
    hours: Option<i64>,
    /// What the `shoal` command and the site call this window
    command: Option<String>,
    en: String,
    zh: String,
}

#[derive(Deserialize)]
struct ByLength {
    hour: Words,
    day: Words,
}

#[derive(Deserialize)]
struct Words {
    en: String,
    zh: String,
}

static TABLE: LazyLock<Table> = LazyLock::new(|| {
    serde_json::from_str(include_str!("rule.json"))
        .expect("rule.json is the table of quota windows")
});

fn row(name: &str) -> Option<&'static Row> {
    TABLE.windows.iter().find(|row| row.name == name)
}

/// A window the table does not list, named by its length (`3_hour`, `14_day`): the count and whether it is days.
fn by_length(name: &str) -> Option<(i64, bool)> {
    let (count, unit) = name.split_once('_')?;
    let count = count.parse::<i64>().ok().filter(|n| *n > 0)?;
    match unit {
        "hour" => Some((count, false)),
        "day" => Some((count, true)),
        _ => None,
    }
}

/// How long a window runs, in milliseconds; none for one that has no length (credits, a month's requests).
pub fn span_ms(name: &str) -> Option<i64> {
    match row(name) {
        Some(row) => row.hours.map(|hours| hours * HOUR_MS),
        None => by_length(name).map(|(n, days)| n * if days { 24 } else { 1 } * HOUR_MS),
    }
}

/// What a window is called, in English or Chinese; none for a name nobody knows.
pub fn label(name: &str, zh: bool) -> Option<String> {
    let pick = |words: &Words| {
        if zh {
            words.zh.clone()
        } else {
            words.en.clone()
        }
    };
    match row(name) {
        Some(row) => Some(if zh { row.zh.clone() } else { row.en.clone() }),
        None => by_length(name).map(|(n, days)| {
            let by = &TABLE.by_length;
            pick(if days { &by.day } else { &by.hour }).replace("{n}", &n.to_string())
        }),
    }
}

/// The name the `shoal` command gives a window (`shoal usage`, the site's meters): `5h`, `week`, `week Fable`, or
/// its length in hours. None for a window the command never reports.
pub fn command_name(name: &str) -> Option<String> {
    match row(name) {
        Some(row) => row.command.clone(),
        None => by_length(name).map(|_| format!("{}h", span_ms(name).unwrap_or(0) / HOUR_MS)),
    }
}

/// The app's name of a window as the command names it; a length in hours or minutes is named as the app names a
/// Codex window of that length.
pub fn app_name(command: &str) -> Option<String> {
    let command = command.trim();
    if let Some(row) = TABLE.windows.iter().find(|row| {
        row.command
            .as_deref()
            .is_some_and(|c| c.eq_ignore_ascii_case(command))
    }) {
        return Some(row.name.clone());
    }
    let minutes = match command.split_at_checked(command.len().checked_sub(1)?)? {
        (n, "h") => n.parse::<i64>().ok()? * 60,
        (n, "m") => n.parse::<i64>().ok()?,
        _ => return None,
    };
    (minutes > 0).then(|| window_seconds_to_tier_name(minutes * 60))
}

/// What is left of a window as every line writes it: whole points, never below none.
pub fn left(used: f64) -> f64 {
    (100.0 - used).round().max(0.0)
}

/// The share used from which a window is low.
pub fn low_used() -> f64 {
    TABLE.low_used
}

/// Whether a window is low: the figure written is in the site's last band.
pub fn is_low(used: f64) -> bool {
    100.0 - left(used) >= TABLE.low_used
}

/// The share of every window a person keeps for themselves, as Settings has it.
pub fn keep() -> f64 {
    let keep = shoal_base::settings::get_settings().quota_notices.keep;
    f64::from(keep).clamp(0.0, TABLE.keep.max)
}

/// The share kept until a person chooses one.
pub fn default_keep() -> f64 {
    TABLE.keep.default
}

/// When a window resets, in milliseconds.
pub fn reset_ms(resets_at: Option<&str>) -> Option<i64> {
    chrono::DateTime::parse_from_rfc3339(resets_at?)
        .ok()
        .map(|at| at.timestamp_millis())
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub enum Forecast {
    /// It runs out before the reset, at this time.
    RunsOut { at: i64 },
    /// This many points will be left when it resets.
    Unused { percent: f64 },
}

/// At the pace of the window so far: when it runs out, or how much will be left at the reset. Nothing in the
/// first part of a window, where a pace says little, and nothing for a window whose length or reset is not known.
pub fn forecast(name: &str, used: f64, resets_at: Option<i64>, now: i64) -> Option<Forecast> {
    let span = span_ms(name)?;
    let remaining = resets_at.map(|at| at - now).filter(|ms| *ms > 0)?;
    let left = left(used);
    if remaining > span || left <= 0.0 {
        return None;
    }
    let elapsed = span - remaining;
    if elapsed < span / TABLE.forecast.quiet_part {
        return None;
    }
    let pace = (100.0 - left) / elapsed as f64;
    if pace > 0.0 && left / pace < remaining as f64 {
        return Some(Forecast::RunsOut {
            at: now + (left / pace) as i64,
        });
    }
    Some(Forecast::Unused {
        percent: (left - pace * remaining as f64).round().max(0.0),
    })
}

/// The points of a window Shoal may use: what goes unused at this pace, less the last `keep` points, which stay
/// the person's.
pub fn usable_spare(name: &str, used: f64, resets_at: Option<i64>, keep: f64, now: i64) -> f64 {
    match forecast(name, used, resets_at, now) {
        Some(Forecast::Unused { percent }) => (percent - keep).max(0.0),
        _ => 0.0,
    }
}

/// The usable spare of a window that resets within a day and has enough of it to be worth saying; else none.
pub fn spare_soon(name: &str, used: f64, resets_at: Option<i64>, keep: f64, now: i64) -> f64 {
    let soon = resets_at
        .map(|at| at - now)
        .is_some_and(|ms| ms > 0 && ms <= TABLE.spare.within_hours * HOUR_MS);
    let spare = usable_spare(name, used, resets_at, keep, now);
    if soon && spare >= TABLE.spare.min {
        spare
    } else {
        0.0
    }
}

/// Whether a window is in its last part: about to reset.
pub fn about_to_reset(name: &str, resets_at: Option<i64>, now: i64) -> bool {
    let (Some(span), Some(at)) = (span_ms(name), resets_at) else {
        return false;
    };
    let last = (span / TABLE.spare.last_part).min(TABLE.spare.within_hours * HOUR_MS);
    at > now && at - now <= last
}

/// Spare time worth saying: a client's window that resets within a day with quota that will go unused.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Spare {
    /// The client's id
    pub app: String,
    /// The window's name
    pub window: String,
    /// Points left now
    pub left: f64,
    /// Points this pace leaves unused at the reset
    pub unused: f64,
    /// Of those, the points Shoal may use: the unused ones less what the person keeps
    pub spare: f64,
    pub resets_at: String,
    pub resets_in_ms: i64,
}

/// Of these readings' windows, the one with the most usable spare; none when no window has any worth saying.
pub fn spare_window<'a>(
    quotas: impl IntoIterator<Item = &'a SubscriptionQuota>,
    keep: f64,
    now: i64,
) -> Option<Spare> {
    let mut best: Option<Spare> = None;
    for quota in quotas.into_iter().filter(|quota| quota.success) {
        let mut tiers: Vec<_> = quota.tiers.iter().collect();
        tiers.sort_by_key(|tier| span_ms(&tier.name).unwrap_or(i64::MAX));
        for tier in tiers {
            let Some(resets) = reset_ms(tier.resets_at.as_deref()) else {
                continue;
            };
            let spare = spare_soon(&tier.name, tier.utilization, Some(resets), keep, now);
            if spare == 0.0 || best.as_ref().is_some_and(|best| spare <= best.spare) {
                continue;
            }
            best = Some(Spare {
                app: quota.tool.clone(),
                window: tier.name.clone(),
                left: left(tier.utilization),
                unused: spare + keep,
                spare,
                resets_at: tier.resets_at.clone().unwrap_or_default(),
                resets_in_ms: resets - now,
            });
        }
    }
    best
}

/// Spare time now, from the last reading of each of these clients, with the share the person keeps. The tray's
/// spare line and the page's say the same by reading this.
pub fn spare_now(cache: &UsageCache, apps: &[AppType], now: i64) -> Option<Spare> {
    let readings: Vec<SubscriptionQuota> = apps
        .iter()
        .filter_map(|app| cache.with_subscription(app, Clone::clone))
        .collect();
    spare_window(&readings, keep(), now)
}

/// A client's name as the pages write it; its id when it is not a client this app knows.
pub fn client_name(app: &str) -> &str {
    AppType::from_str(app).map_or(app, |app| app.display_name())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::subscription::{CredentialStatus, QuotaTier};

    const HOUR: i64 = HOUR_MS;
    /// 2026-12-01T00:00:00Z
    const NOW: i64 = 1_796_083_200_000;

    fn iso(ms: i64) -> String {
        chrono::DateTime::from_timestamp_millis(ms)
            .unwrap()
            .to_rfc3339()
    }

    fn reading(tool: &str, tiers: &[(&str, f64, i64)]) -> SubscriptionQuota {
        SubscriptionQuota {
            tool: tool.to_string(),
            credential_status: CredentialStatus::Valid,
            credential_message: None,
            success: true,
            tiers: tiers
                .iter()
                .map(|(name, used, resets_in)| QuotaTier {
                    name: name.to_string(),
                    utilization: *used,
                    resets_at: Some(iso(NOW + resets_in)),
                    used_value_usd: None,
                    max_value_usd: None,
                })
                .collect(),
            extra_usage: None,
            reset_credits: None,
            credits_balance: None,
            source: None,
            error: None,
            queried_at: Some(NOW),
        }
    }

    /// The cases the page's rule is held to as well (`tests/components/quotaRule.test.ts`).
    #[test]
    fn the_cases_the_page_and_the_shell_share() {
        let cases: serde_json::Value =
            serde_json::from_str(include_str!("../tests/fixtures/rule_cases.json")).unwrap();
        for case in cases["windows"].as_array().unwrap() {
            let name = case["name"].as_str().unwrap();
            let used = case["used"].as_f64().unwrap();
            let resets = case["resetsInMinutes"].as_i64().map(|m| NOW + m * 60_000);
            let keep = case["keep"].as_f64().unwrap();
            let said = format!("{case}");
            assert_eq!(is_low(used), case["low"].as_bool().unwrap(), "low: {said}");
            assert_eq!(left(used), case["left"].as_f64().unwrap(), "left: {said}");
            let ahead = forecast(name, used, resets, NOW);
            match (&case["runsOutInMinutes"], &case["unused"]) {
                (serde_json::Value::Null, serde_json::Value::Null) => {
                    assert_eq!(ahead, None, "forecast: {said}")
                }
                (minutes, serde_json::Value::Null) => {
                    let Some(Forecast::RunsOut { at }) = ahead else {
                        panic!("runs out: {said}");
                    };
                    assert_eq!((at - NOW) / 60_000, minutes.as_i64().unwrap(), "{said}");
                }
                (_, unused) => assert_eq!(
                    ahead,
                    Some(Forecast::Unused {
                        percent: unused.as_f64().unwrap()
                    }),
                    "unused: {said}"
                ),
            }
            assert_eq!(
                spare_soon(name, used, resets, keep, NOW),
                case["spare"].as_f64().unwrap(),
                "spare: {said}"
            );
            assert_eq!(
                about_to_reset(name, resets, NOW),
                case["aboutToReset"].as_bool().unwrap(),
                "about to reset: {said}"
            );
        }
        for case in cases["names"].as_array().unwrap() {
            let name = case["name"].as_str().unwrap();
            let text = |key: &str| case[key].as_str().map(str::to_string);
            assert_eq!(command_name(name), text("command"), "{case}");
            if let Some(command) = text("command") {
                assert_eq!(app_name(&command).as_deref(), Some(name), "{case}");
            }
            assert_eq!(label(name, false), text("en"), "{case}");
            assert_eq!(label(name, true), text("zh"), "{case}");
            assert_eq!(
                span_ms(name).map(|ms| ms / HOUR),
                case["hours"].as_i64(),
                "{case}"
            );
        }
    }

    #[test]
    fn the_commands_names_are_read_as_it_writes_them() {
        // `shoal usage` (cli/src/tools.js): Claude Code's rows by kind, a model's week by its display name;
        // Codex's by length, whole hours as hours and anything else as minutes
        let codex = |minutes: i64| match minutes {
            300 => "5h".to_string(),
            10080 => "week".to_string(),
            m if m % 60 == 0 => format!("{}h", m / 60),
            m => format!("{m}m"),
        };
        for (minutes, name) in [
            (300, "five_hour"),
            (10080, "seven_day"),
            (43200, "30_day"),
            (180, "3_hour"),
            (20160, "14_day"),
            (90, "1_hour"),
        ] {
            assert_eq!(app_name(&codex(minutes)).as_deref(), Some(name));
            // the app names the same window from Codex's own record
            assert_eq!(window_seconds_to_tier_name(minutes * 60), name);
        }
        assert_eq!(app_name("week fable").as_deref(), Some("seven_day_fable"));
        assert_eq!(app_name(" week Opus ").as_deref(), Some("seven_day_opus"));
        for unknown in ["", "h", "week Haiku", "points", "0h", "-5h"] {
            assert_eq!(app_name(unknown), None, "{unknown}");
        }
        // a window the command never reports has no name of its
        assert_eq!(command_name("gemini_pro"), None);
        assert_eq!(command_name("credits"), None);
        assert_eq!(command_name("nonsense"), None);
    }

    #[test]
    fn low_is_the_sites_last_band() {
        // shifts.ts: used < 50 plenty, < 85 some, else little
        assert!(!is_low(84.0));
        assert!(is_low(85.0));
        assert!(is_low(100.0));
        // on the figure written: 84.6% used reads "15% left", as 85% does
        assert_eq!(left(84.6), 15.0);
        assert!(is_low(84.6));
        assert!(!is_low(84.4));
    }

    #[test]
    fn spare_time_is_the_window_with_the_most_the_person_does_not_keep() {
        // Claude Code: an hour left of five, 30% used: at this pace about 63% goes unused, 43 of them usable.
        // Codex: its week resets in 20 hours with half unused, 30 usable once the keep is taken.
        let claude = reading("claude", &[("five_hour", 30.0, HOUR)]);
        let codex = reading("codex", &[("seven_day", 44.0, 20 * HOUR)]);
        let spare = spare_window([&codex, &claude], 20.0, NOW).unwrap();
        assert_eq!(
            (spare.app.as_str(), spare.window.as_str()),
            ("claude", "five_hour")
        );
        assert_eq!((spare.left, spare.unused, spare.spare), (70.0, 63.0, 43.0));
        assert_eq!(spare.resets_in_ms, HOUR);

        // keeping more leaves less to use, and too little is not said at all
        assert_eq!(spare_window([&claude], 50.0, NOW).unwrap().spare, 13.0);
        assert_eq!(spare_window([&claude], 55.0, NOW), None);
        // a week that resets in four days is not spare yet, however much is left
        let far = reading("codex", &[("seven_day", 5.0, 96 * HOUR)]);
        assert_eq!(spare_window([&far], 20.0, NOW), None);
        // a reading that failed has no windows to speak of
        let mut failed = claude.clone();
        failed.success = false;
        assert_eq!(spare_window([&failed], 20.0, NOW), None);
    }

    #[test]
    #[serial_test::serial]
    fn spare_now_reads_the_cache_of_the_clients_asked_for_with_settings_keep() {
        let home = tempfile::tempdir().unwrap();
        let saved = std::env::var_os("SHOAL_WORKBENCH_TEST_HOME");
        std::env::set_var("SHOAL_WORKBENCH_TEST_HOME", home.path());
        let cache = UsageCache::new();
        cache.put_subscription(
            AppType::Claude,
            reading("claude", &[("five_hour", 30.0, HOUR)]),
        );
        let spare = spare_now(&cache, &[AppType::Codex, AppType::Claude], NOW);
        let none = spare_now(&cache, &[AppType::Codex], NOW);
        let kept = keep();
        match saved {
            Some(value) => std::env::set_var("SHOAL_WORKBENCH_TEST_HOME", value),
            None => std::env::remove_var("SHOAL_WORKBENCH_TEST_HOME"),
        }

        let spare = spare.unwrap();
        assert_eq!((spare.app.as_str(), spare.unused), ("claude", 63.0));
        assert_eq!(spare.spare, 63.0 - kept);
        assert_eq!(none, None);
        assert_eq!(default_keep(), 20.0);
        assert_eq!(client_name("claude"), "Claude Code");
        assert_eq!(client_name("somebody"), "somebody");
    }
}

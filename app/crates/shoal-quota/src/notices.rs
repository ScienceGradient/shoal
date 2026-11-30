//! What a person is told about a plan without looking: a window that runs low, and a window about to reset with
//! quota that will go unused. Each is said once per window, by the rule every other line follows (`rule`).

use chrono::{DateTime, Datelike, TimeZone};
use serde::{Deserialize, Serialize};

use crate::rule;
use crate::subscription::QuotaTier;

/// A reset time that moved by less than this is the same window still.
const SAME_WINDOW_MS: i64 = 10 * 60_000;
/// A window with no reset time is told of again once this many points under the low mark.
const CLEARLY_NOT_LOW: f64 = 10.0;

/// The notices a window has had: the reset time (milliseconds) of the window each was said for, 0 when that
/// window had none.
#[derive(Debug, Clone, Copy, Default, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct Told {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub low: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub spare: Option<i64>,
}

impl Told {
    pub fn nothing(&self) -> bool {
        *self == Self::default()
    }
}

/// Which notices the person wants, and the share of every window they keep for themselves.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Wants {
    pub low: bool,
    pub spare: bool,
    pub keep: f64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Kind {
    /// A window runs low
    Low,
    /// A window is about to reset with quota that will go unused
    Spare,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Notice {
    pub kind: Kind,
    /// The client's id
    pub app: String,
    /// The window's name
    pub window: String,
    /// Points left
    pub left: f64,
    /// Points this pace leaves unused at the reset (the spare notice)
    pub unused: f64,
    pub resets_at: Option<String>,
}

/// Whether a window with this reset is another one than the window a notice was last said for.
fn not_told(told: Option<i64>, resets: Option<i64>) -> bool {
    match (told, resets) {
        (None, _) => true,
        (Some(told), Some(at)) => at > told + SAME_WINDOW_MS,
        (Some(_), None) => false,
    }
}

/// The notices this reading of a window calls for, marking in `told` what is said. A window whose reset has
/// passed says nothing of now.
pub fn due(told: &mut Told, app: &str, tier: &QuotaTier, wants: &Wants, now: i64) -> Vec<Notice> {
    let resets = rule::reset_ms(tier.resets_at.as_deref());
    if resets.is_some_and(|at| at <= now) || !tier.utilization.is_finite() {
        return Vec::new();
    }
    let notice = |kind, unused| Notice {
        kind,
        app: app.to_string(),
        window: tier.name.clone(),
        left: rule::left(tier.utilization),
        unused,
        resets_at: tier.resets_at.clone(),
    };
    let mut notices = Vec::new();
    if rule::is_low(tier.utilization) {
        if wants.low && not_told(told.low, resets) {
            told.low = Some(resets.unwrap_or(0));
            notices.push(notice(Kind::Low, 0.0));
        }
    } else if told.low == Some(0) && tier.utilization < rule::low_used() - CLEARLY_NOT_LOW {
        told.low = None;
    }
    if wants.spare && rule::about_to_reset(&tier.name, resets, now) {
        let spare = rule::spare_soon(&tier.name, tier.utilization, resets, wants.keep, now);
        if spare > 0.0 && not_told(told.spare, resets) {
            told.spare = resets;
            notices.push(notice(Kind::Spare, spare + wants.keep));
        }
    }
    notices
}

/// One notice of each kind: of the windows that run low the one with the least left, of those with quota to
/// spare the one with the most.
pub fn most_pressing(notices: Vec<Notice>) -> Vec<Notice> {
    let by = |a: &f64, b: &f64| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal);
    let low = notices
        .iter()
        .filter(|notice| notice.kind == Kind::Low)
        .min_by(|a, b| by(&a.left, &b.left));
    let spare = notices
        .iter()
        .filter(|notice| notice.kind == Kind::Spare)
        .max_by(|a, b| by(&a.unused, &b.unused));
    low.into_iter().chain(spare).cloned().collect()
}

/// 42m under an hour, 3h 12m under a day, 2d 4h above (the page's `countdown`).
fn countdown(ms: i64) -> String {
    let minutes = ((ms as f64) / 60_000.0).round().max(1.0) as i64;
    if minutes < 60 {
        return format!("{minutes}m");
    }
    let hours = minutes / 60;
    if hours < 24 {
        return format!("{hours}h {}m", minutes % 60);
    }
    format!("{}d {}h", hours / 24, hours % 24)
}

/// When a window resets, as the page says it: "resets in 16m" under an hour, "resets 13:00" within a day,
/// "resets Thu 09:00" further out.
fn reset_words<Tz: TimeZone>(resets: &DateTime<Tz>, now: &DateTime<Tz>, zh: bool) -> String
where
    Tz::Offset: std::fmt::Display,
{
    let ms = resets.timestamp_millis() - now.timestamp_millis();
    let (time, soon) = if ms < 3_600_000 {
        (countdown(ms), true)
    } else if ms < 24 * 3_600_000 {
        (resets.format("%H:%M").to_string(), false)
    } else if zh {
        const DAYS: [&str; 7] = ["周一", "周二", "周三", "周四", "周五", "周六", "周日"];
        let day = DAYS[resets.weekday().num_days_from_monday() as usize];
        (format!("{day} {}", resets.format("%H:%M")), false)
    } else {
        (resets.format("%a %H:%M").to_string(), false)
    };
    match (zh, soon) {
        (true, true) => format!("{time} 后重置"),
        (true, false) => format!("{time} 重置"),
        (false, true) => format!("resets in {time}"),
        (false, false) => format!("resets {time}"),
    }
}

/// The notification's title and body, in English or Chinese, with times in `now`'s time zone.
pub fn words<Tz: TimeZone>(notice: &Notice, zh: bool, now: &DateTime<Tz>) -> (String, String)
where
    Tz::Offset: std::fmt::Display,
{
    let app = rule::client_name(&notice.app);
    let label = rule::label(&notice.window, zh).unwrap_or_else(|| notice.window.clone());
    // in Chinese a name that ends in a letter or a digit keeps a space before the word that follows
    let label_sp = if label.ends_with(|c: char| c.is_ascii_alphanumeric()) {
        format!("{label} ")
    } else {
        label.clone()
    };
    let reset = notice
        .resets_at
        .as_deref()
        .and_then(|at| DateTime::parse_from_rfc3339(at).ok())
        .map(|at| reset_words(&at.with_timezone(&now.timezone()), now, zh));
    let left = notice.left;
    let with_reset = |said: String, join: &str| match &reset {
        Some(reset) => format!("{said}{join}{reset}"),
        None => said,
    };
    match (notice.kind, zh) {
        (Kind::Low, false) if left <= 0.0 => (
            format!("{app} is used up"),
            with_reset(format!("{label} used up"), " · "),
        ),
        (Kind::Low, false) => (
            format!("{app} is almost out"),
            with_reset(format!("{label} {left}% left"), " · "),
        ),
        (Kind::Low, true) if left <= 0.0 => (
            format!("{app} 用完了"),
            with_reset(format!("{label_sp}已用完"), " · "),
        ),
        (Kind::Low, true) => (
            format!("{app} 快用完了"),
            with_reset(format!("{label_sp}剩余 {left}%"), " · "),
        ),
        (Kind::Spare, false) => (
            format!("Spare time · {app}"),
            format!(
                "{}. At this pace about {}% will go unused.",
                with_reset(format!("{label} has {left}% left"), ", "),
                notice.unused
            ),
        ),
        (Kind::Spare, true) => (
            format!("闲时 · {app}"),
            format!(
                "{}。照现在的速度，约 {}% 用不上。",
                with_reset(format!("{label_sp}还剩 {left}%"), "，"),
                notice.unused
            ),
        ),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::Utc;

    const MINUTE: i64 = 60_000;
    const HOUR: i64 = 60 * MINUTE;
    /// 2026-12-01T00:00:00Z, a Tuesday
    const NOW: i64 = 1_796_083_200_000;
    const WANTS: Wants = Wants {
        low: true,
        spare: true,
        keep: 20.0,
    };

    fn iso(ms: i64) -> String {
        DateTime::from_timestamp_millis(ms).unwrap().to_rfc3339()
    }

    fn tier(name: &str, used: f64, resets_at: Option<i64>) -> QuotaTier {
        QuotaTier {
            name: name.to_string(),
            utilization: used,
            resets_at: resets_at.map(iso),
            used_value_usd: None,
            max_value_usd: None,
        }
    }

    fn kinds(notices: &[Notice]) -> Vec<Kind> {
        notices.iter().map(|notice| notice.kind).collect()
    }

    #[test]
    fn a_window_that_runs_low_is_said_once_and_again_only_for_the_next_window() {
        let mut told = Told::default();
        let end = NOW + 2 * HOUR;
        // readings come every five minutes as the window is used
        let say = |told: &mut Told, used: f64, end: i64, at: i64| {
            kinds(&due(
                told,
                "claude",
                &tier("five_hour", used, Some(end)),
                &WANTS,
                at,
            ))
        };
        assert_eq!(say(&mut told, 80.0, end, NOW), vec![]);
        assert_eq!(say(&mut told, 86.0, end, NOW + 5 * MINUTE), vec![Kind::Low]);
        assert_eq!(told.low, Some(end));
        // still low, lower, used up; a figure that wobbles under the mark; a reset time that moved by a second
        assert_eq!(say(&mut told, 91.0, end, NOW + 10 * MINUTE), vec![]);
        assert_eq!(say(&mut told, 84.0, end, NOW + 15 * MINUTE), vec![]);
        assert_eq!(say(&mut told, 100.0, end + 1000, NOW + 20 * MINUTE), vec![]);
        // the next window starts fresh and is said once it runs low in its turn
        let next = end + 5 * HOUR;
        assert_eq!(say(&mut told, 3.0, next, end + MINUTE), vec![]);
        assert_eq!(say(&mut told, 97.0, next, end + 3 * HOUR), vec![Kind::Low]);
        assert_eq!(say(&mut told, 98.0, next, end + 3 * HOUR + MINUTE), vec![]);
    }

    #[test]
    fn a_low_window_with_no_reset_time_is_said_again_only_after_it_was_clearly_not_low() {
        let mut told = Told::default();
        let say = |told: &mut Told, used: f64| {
            kinds(&due(
                told,
                "copilot",
                &tier("premium", used, None),
                &WANTS,
                NOW,
            ))
        };
        assert_eq!(say(&mut told, 90.0), vec![Kind::Low]);
        assert_eq!(say(&mut told, 95.0), vec![]);
        assert_eq!(say(&mut told, 80.0), vec![]);
        assert_eq!(say(&mut told, 90.0), vec![]);
        assert_eq!(say(&mut told, 10.0), vec![]);
        assert_eq!(say(&mut told, 90.0), vec![Kind::Low]);
    }

    #[test]
    fn a_window_about_to_reset_with_quota_to_spare_is_said_once() {
        let mut told = Told::default();
        let end = NOW + 3 * HOUR;
        let say = |told: &mut Told, used: f64, end: i64, at: i64, wants: &Wants| {
            due(
                told,
                "claude",
                &tier("five_hour", used, Some(end)),
                wants,
                at,
            )
        };
        // three hours before the reset is not "about to", however much would go unused
        assert_eq!(say(&mut told, 10.0, end, NOW, &WANTS), vec![]);
        // in its last hour: 30% used with an hour to go leaves about 63% unused, 43 of them not kept
        let said = say(&mut told, 30.0, end, end - HOUR, &WANTS);
        assert_eq!(kinds(&said), vec![Kind::Spare]);
        assert_eq!((said[0].left, said[0].unused), (70.0, 63.0));
        assert_eq!(told.spare, Some(end));
        assert_eq!(say(&mut told, 31.0, end, end - 30 * MINUTE, &WANTS), vec![]);
        // the next window, in its last hour, with too little left over once the keep is taken: nothing
        let next = end + 5 * HOUR;
        assert_eq!(
            say(&mut told, 70.0, next, next - 30 * MINUTE, &WANTS),
            vec![]
        );
        // and with enough: said for that window
        assert_eq!(
            kinds(&say(&mut told, 40.0, next, next - 20 * MINUTE, &WANTS)),
            vec![Kind::Spare]
        );
    }

    #[test]
    fn nothing_is_said_that_the_person_switched_off_and_it_is_not_marked_as_said() {
        let mut told = Told::default();
        let off = Wants {
            low: false,
            spare: false,
            keep: 20.0,
        };
        let end = NOW + HOUR;
        assert_eq!(
            due(
                &mut told,
                "claude",
                &tier("five_hour", 90.0, Some(end)),
                &off,
                NOW
            ),
            vec![]
        );
        assert_eq!(
            due(
                &mut told,
                "codex",
                &tier("five_hour", 20.0, Some(end)),
                &off,
                NOW
            ),
            vec![]
        );
        assert!(told.nothing());
        // switched on while the window still runs: said then
        assert_eq!(
            kinds(&due(
                &mut told,
                "claude",
                &tier("five_hour", 90.0, Some(end)),
                &WANTS,
                NOW
            )),
            vec![Kind::Low]
        );
        // a reading of a window that has already reset says nothing of now
        let mut told = Told::default();
        assert_eq!(
            due(
                &mut told,
                "claude",
                &tier("five_hour", 99.0, Some(NOW - MINUTE)),
                &WANTS,
                NOW
            ),
            vec![]
        );
    }

    #[test]
    fn the_history_remembers_what_was_said_across_a_restart() {
        use crate::history::History;
        use crate::subscription::{CredentialStatus, SubscriptionQuota};
        let reading = |used: f64, at: i64| SubscriptionQuota {
            tool: "claude".to_string(),
            credential_status: CredentialStatus::Valid,
            credential_message: None,
            success: true,
            tiers: vec![
                tier("five_hour", used, Some(NOW + HOUR)),
                tier("seven_day", 20.0, Some(NOW + 100 * HOUR)),
            ],
            extra_usage: None,
            reset_credits: None,
            credits_balance: None,
            source: None,
            error: None,
            queried_at: Some(at),
        };
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("quota-history.json");
        let history = History::open(path.clone());
        let said = history.notices(&reading(88.0, NOW), &WANTS, NOW);
        assert_eq!(kinds(&said), vec![Kind::Low]);
        assert_eq!(
            (said[0].app.as_str(), said[0].window.as_str(), said[0].left),
            ("claude", "five_hour", 12.0)
        );
        assert_eq!(history.notices(&reading(89.0, NOW), &WANTS, NOW), vec![]);

        let restarted = History::open(path);
        assert_eq!(
            restarted.notices(&reading(95.0, NOW + MINUTE), &WANTS, NOW + MINUTE),
            vec![]
        );

        // several windows of one plan low in the same reading: said once, of the one with the least left, and
        // none of them said again
        let mut several = reading(10.0, NOW);
        several.tool = "codex".to_string();
        several.tiers = vec![
            tier("seven_day", 90.0, Some(NOW + 100 * HOUR)),
            tier("seven_day_opus", 97.0, Some(NOW + 100 * HOUR)),
            tier("seven_day_sonnet", 30.0, Some(NOW + 100 * HOUR)),
        ];
        let said = restarted.notices(&several, &WANTS, NOW);
        assert_eq!(kinds(&said), vec![Kind::Low]);
        assert_eq!(
            (said[0].window.as_str(), said[0].left),
            ("seven_day_opus", 3.0)
        );
        assert_eq!(restarted.notices(&several, &WANTS, NOW + MINUTE), vec![]);
        // a reading that failed has nothing to say
        let mut failed = reading(99.0, NOW);
        failed.tool = "codex".to_string();
        failed.success = false;
        assert_eq!(restarted.notices(&failed, &WANTS, NOW), vec![]);
    }

    /// From the file to the notice: what Claude Code cached for itself is read, written into the history, and
    /// said once. This is also the stand-in an acceptance run can use to see a notice without a real plan.
    #[tokio::test]
    #[serial_test::serial]
    async fn a_reading_from_claude_codes_own_cache_is_recorded_and_said_once() {
        use crate::history::History;
        use crate::subscription::{get_subscription_quota, Ask};
        use crate::usage_cache::UsageCache;

        let home = tempfile::tempdir().unwrap();
        let saved = std::env::var_os("SHOAL_WORKBENCH_TEST_HOME");
        std::env::set_var("SHOAL_WORKBENCH_TEST_HOME", home.path());
        let now = chrono::Utc::now().timestamp_millis();
        let file = serde_json::json!({
            "oauthAccount": { "planDisplayName": "Max" },
            "cachedUsageUtilization": { "fetchedAtMs": now, "utilization": { "limits": [
                { "kind": "session", "group": "session", "percent": 90, "resets_at": iso(now + 2 * HOUR), "scope": null },
                { "kind": "weekly_all", "group": "weekly", "percent": 30, "resets_at": iso(now + 20 * HOUR), "scope": null }
            ] } }
        });
        std::fs::write(shoal_base::config::get_claude_mcp_path(), file.to_string()).unwrap();
        let cache = UsageCache::new();
        let emit: shoal_base::Emit = std::sync::Arc::new(|_, _| {});
        let ask = Ask {
            refresh: true,
            ..Ask::default()
        };
        let quota = get_subscription_quota(&cache, &emit, "claude", ask).await;
        match saved {
            Some(value) => std::env::set_var("SHOAL_WORKBENCH_TEST_HOME", value),
            None => std::env::remove_var("SHOAL_WORKBENCH_TEST_HOME"),
        }

        let quota = quota.unwrap();
        let history = History::open(home.path().join("quota-history.json"));
        assert!(history.record(&quota, now));
        let said = history.notices(&quota, &WANTS, now);
        // the five hours run low; the week, a day from its reset with most of it unused, has quota to spare
        assert_eq!(kinds(&said), vec![Kind::Low, Kind::Spare]);
        assert_eq!((said[0].window.as_str(), said[0].left), ("five_hour", 10.0));
        assert_eq!(said[1].window, "seven_day");
        assert!(said[1].unused > 60.0);
        assert_eq!(
            words(&said[0], false, &chrono::Utc::now()).0,
            "Claude Code is almost out"
        );
        assert_eq!(history.notices(&quota, &WANTS, now + MINUTE), vec![]);
        let windows = history.windows();
        assert_eq!(
            windows["claude:five_hour"].current.as_ref().unwrap().used,
            90
        );
        assert_eq!(windows["claude:seven_day"].readings.len(), 1);
    }

    #[test]
    fn the_words_say_the_client_the_window_what_is_left_and_when_it_resets() {
        let now = Utc.timestamp_millis_opt(NOW).unwrap();
        let notice = |kind, window: &str, left, unused, resets_in: Option<i64>| Notice {
            kind,
            app: "claude".to_string(),
            window: window.to_string(),
            left,
            unused,
            resets_at: resets_in.map(|ms| iso(NOW + ms)),
        };
        let low = notice(Kind::Low, "five_hour", 12.0, 0.0, Some(42 * MINUTE));
        assert_eq!(
            words(&low, false, &now),
            (
                "Claude Code is almost out".to_string(),
                "5-hour 12% left · resets in 42m".to_string()
            )
        );
        assert_eq!(
            words(&low, true, &now),
            (
                "Claude Code 快用完了".to_string(),
                "5 小时剩余 12% · 42m 后重置".to_string()
            )
        );
        let out = notice(
            Kind::Low,
            "seven_day_fable",
            0.0,
            0.0,
            Some(18 * HOUR + 30 * MINUTE),
        );
        assert_eq!(
            words(&out, false, &now),
            (
                "Claude Code is used up".to_string(),
                "Weekly Fable used up · resets 18:30".to_string()
            )
        );
        assert_eq!(
            words(&out, true, &now),
            (
                "Claude Code 用完了".to_string(),
                "每周 Fable 已用完 · 18:30 重置".to_string()
            )
        );
        // further out, the day is said; with no reset time, nothing is said of it
        let far = notice(Kind::Low, "seven_day", 9.0, 0.0, Some(57 * HOUR));
        assert_eq!(
            words(&far, false, &now).1,
            "Weekly 9% left · resets Thu 09:00"
        );
        assert_eq!(words(&far, true, &now).1, "每周剩余 9% · 周四 09:00 重置");
        let bare = notice(Kind::Low, "premium", 5.0, 0.0, None);
        assert_eq!(words(&bare, false, &now).1, "Premium 5% left");
        // a window nobody named is called by its own name
        let odd = notice(Kind::Low, "odd_window", 5.0, 0.0, None);
        assert_eq!(words(&odd, false, &now).1, "odd_window 5% left");

        let spare = notice(Kind::Spare, "five_hour", 70.0, 63.0, Some(HOUR - MINUTE));
        assert_eq!(
            words(&spare, false, &now),
            (
                "Spare time · Claude Code".to_string(),
                "5-hour has 70% left, resets in 59m. At this pace about 63% will go unused."
                    .to_string()
            )
        );
        assert_eq!(
            words(&spare, true, &now),
            (
                "闲时 · Claude Code".to_string(),
                "5 小时还剩 70%，59m 后重置。照现在的速度，约 63% 用不上。".to_string()
            )
        );
    }
}

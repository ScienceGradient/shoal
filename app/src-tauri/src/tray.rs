//! The tray: the icon in the menu bar, dotted while a session in the app waits for the person, and what a click on
//! it opens. That is the panel (`tray_panel`), or, when Settings choose the native menu (and always on Linux), a menu
//! with the same rows: who waits for the person and who works, the spare time worth using, each client's plan, the
//! pages the tray opens, and Quit. A row's id is a navigation the main window understands (`nav:…`); under a session
//! whose question is held, Allow and Deny answer it (`answer:…`).
//!
//! The menu is made in two steps: `menu_model` turns what is read (the agents' marks, the sessions in the app, the
//! quota cache) into plain entries, which the tests check, and `create_tray_menu` attaches them as Tauri's menu.
//!
//! When a window is almost out, what spare time is worth saying, and what a window the tray has no word of its own
//! for is called are not the tray's to decide: they are the one rule the page and the notices share
//! (`shoal_quota::rule`).

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

use serde::Serialize;
use shoal_base::app_config::AppType;
use shoal_base::settings::VisibleApps;
use shoal_core::terminal::{LaunchSource, TerminalInfo, Terminals};
use shoal_core::terminal_state::{Activity, Asking};
use shoal_link::workspace::AgentNow;
use shoal_quota::rule::{self, Spare};
use shoal_quota::{CredentialStatus, SubscriptionQuota, UsageCache};
use tauri::image::Image;
use tauri::menu::{Menu, MenuBuilder, MenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIcon, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Emitter, Listener, Manager, Wry};

pub const TRAY_ID: &str = "shoal-workbench";

/// The clients whose plan the tray shows, in the sidebar's order.
const TRAY_APPS: [AppType; 4] = [
    AppType::Claude,
    AppType::Codex,
    AppType::Gemini,
    AppType::GrokBuild,
];

/// A native menu does not cut a long name short: it widens the whole menu.
const MAX_NAME_CHARS: usize = 32;
/// The most of a question a row shows; the whole of it is in the session.
const MAX_ASK_CHARS: usize = 48;

/// The tray's words. They are not the page's i18n files; a word the page also has is written as the page writes it.
///
/// Placeholders: `{app}` `{left}` `{value}` `{when}`; a window's name is `{label}`, and in Chinese `{labelSp}` (with
/// a space after a name that ends in a letter or a digit).
#[derive(Clone, Copy)]
pub struct TrayTexts {
    pub show_main: &'static str,
    pub quit: &'static str,
    pub page_agents: &'static str,
    pub page_idle: &'static str,
    pub waiting: &'static str,
    pub waiting_permission: &'static str,
    pub waiting_input: &'static str,
    pub working: &'static str,
    pub idle: &'static str,
    pub allow: &'static str,
    pub deny: &'static str,
    /// The spare line: `{app}` `{left}`
    pub spare: &'static str,
    pub almost_out: &'static str,
    pub tier_five_hour: &'static str,
    pub tier_weekly: &'static str,
    pub tier_fable: &'static str,
    pub tier_monthly: &'static str,
    pub tier_thirty_day: &'static str,
    pub tier_credits: &'static str,
    pub tier_gemini_pro: &'static str,
    pub tier_gemini_flash: &'static str,
    pub tier_gemini_flash_lite: &'static str,
    pub tier_premium: &'static str,
    pub tier_left: &'static str,
    pub tier_used: &'static str,
    pub tier_used_up: &'static str,
    pub quota_failed: &'static str,
    pub quota_failed_login_expired: &'static str,
    pub quota_failed_token_refresh_pending: &'static str,
    pub reset_on_date: &'static str,
    pub reset_at_time: &'static str,
    /// A chrono format: the reset's date
    pub date_format: &'static str,
    /// Windows are written as what is used (Settings' quota display); not a word, it goes along with the words
    pub quota_used: bool,
    /// The words are Chinese: a window the tray has no word for is named in the same language (`rule::label`)
    pub zh: bool,
}

impl TrayTexts {
    pub fn from_language(language: &str) -> Self {
        match language {
            "en" => Self {
                show_main: "Open Shoal Workbench",
                quit: "Quit Shoal Workbench",
                page_agents: "Your agents",
                page_idle: "Spare time",
                waiting: "Waiting for you",
                waiting_permission: "Waiting for your approval",
                waiting_input: "Waiting for your answer",
                working: "Working",
                idle: "Idle",
                allow: "Allow",
                deny: "Deny",
                spare: "Spare time · {app} has {left}% left",
                almost_out: "almost out",
                tier_five_hour: "5-hour",
                tier_weekly: "Weekly",
                tier_fable: "Fable",
                tier_monthly: "Monthly",
                tier_thirty_day: "30-day",
                tier_credits: "Credits",
                tier_gemini_pro: "Pro",
                tier_gemini_flash: "Flash",
                tier_gemini_flash_lite: "Flash Lite",
                tier_premium: "Premium",
                tier_left: "{label} {value}% left",
                tier_used: "{label} {value}% used",
                tier_used_up: "{label} used up",
                quota_failed: "Quota unavailable",
                quota_failed_login_expired: "Quota unavailable: sign-in expired",
                quota_failed_token_refresh_pending: "Quota unavailable: token refresh pending",
                reset_on_date: "{label} quota resets {when}",
                reset_at_time: "{label} quota resets at {when}",
                date_format: "%b %-d",
                quota_used: false,
                zh: false,
            },
            _ => Self {
                show_main: "打开 Shoal 工作台",
                quit: "退出 Shoal 工作台",
                page_agents: "你的 agent",
                page_idle: "闲时",
                waiting: "在等你",
                waiting_permission: "在等你批准",
                waiting_input: "在等你回答",
                working: "在做",
                idle: "闲着",
                allow: "允许",
                deny: "拒绝",
                spare: "闲时 · {app} 还剩 {left}%",
                almost_out: "快用完",
                tier_five_hour: "5 小时",
                tier_weekly: "每周",
                tier_fable: "Fable",
                tier_monthly: "每月",
                tier_thirty_day: "30 天",
                tier_credits: "额度",
                tier_gemini_pro: "Pro",
                tier_gemini_flash: "Flash",
                tier_gemini_flash_lite: "Flash Lite",
                tier_premium: "高级请求",
                tier_left: "{labelSp}剩余 {value}%",
                tier_used: "{labelSp}已用 {value}%",
                tier_used_up: "{labelSp}已用完",
                quota_failed: "额度查询失败",
                quota_failed_login_expired: "额度查询失败：登录已过期",
                quota_failed_token_refresh_pending: "额度查询失败：令牌待刷新",
                reset_on_date: "{labelSp}额度 {when}重置",
                reset_at_time: "{labelSp}额度 {when} 重置",
                date_format: "%-m 月 %-d 日",
                quota_used: false,
                zh: true,
            },
        }
    }

    /// In Settings' language (the system's until one is chosen), with Settings' choice of left or used.
    fn current() -> Self {
        Self {
            quota_used: shoal_base::settings::get_settings().quota_shows_used(),
            ..Self::from_language(tray_language())
        }
    }
}

/// The tray's language, which the panel's words follow too.
pub(crate) fn tray_language() -> &'static str {
    if shoal_base::settings::in_chinese() {
        "zh"
    } else {
        "en"
    }
}

fn visible_apps() -> VisibleApps {
    shoal_base::settings::get_settings()
        .visible_apps
        .unwrap_or_default()
}

/// Fills a template's placeholders.
fn fill(template: &str, values: &[(&str, &str)]) -> String {
    let mut text = template.to_string();
    for (key, value) in values {
        text = text.replace(&format!("{{{key}}}"), value);
    }
    text
}

/// In Chinese a window's name that ends in a letter or a digit ("Pro") keeps a space before the word that follows.
fn fill_label(template: &str, label: &str, extra: &[(&str, &str)]) -> String {
    let label_sp = if label.ends_with(|c: char| c.is_ascii_alphanumeric()) {
        format!("{label} ")
    } else {
        label.to_string()
    };
    let mut values = vec![("labelSp", label_sp.as_str()), ("label", label)];
    values.extend_from_slice(extra);
    fill(template, &values)
}

fn truncate_chars(text: &str, max: usize) -> String {
    let text = text.trim();
    if text.chars().count() <= max {
        return text.to_string();
    }
    let mut out: String = text.chars().take(max.saturating_sub(1)).collect();
    out.push('…');
    out
}

/// The windows the tray groups: the weekly window's aliases count as one, at the highest use, and Fable's week stays
/// apart; Codex's free plan's 30-day window is a monthly one (#3651).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum TierGroup {
    FiveHour,
    Weekly,
    Fable,
    Monthly,
    Credits,
    GeminiPro,
    GeminiFlash,
    GeminiFlashLite,
    Premium,
}

const TIER_GROUPS: &[(TierGroup, &[&str])] = {
    use shoal_quota::subscription as s;
    &[
        (TierGroup::FiveHour, &[s::TIER_FIVE_HOUR]),
        (
            TierGroup::Weekly,
            &[
                s::TIER_WEEKLY_LIMIT,
                s::TIER_SEVEN_DAY,
                s::TIER_SEVEN_DAY_OPUS,
                s::TIER_SEVEN_DAY_SONNET,
            ],
        ),
        (TierGroup::Fable, &[s::TIER_SEVEN_DAY_FABLE]),
        (TierGroup::Monthly, &[s::TIER_MONTHLY, s::TIER_THIRTY_DAY]),
        (TierGroup::Credits, &[s::TIER_CREDITS]),
        (TierGroup::GeminiPro, &[s::TIER_GEMINI_PRO]),
        (TierGroup::GeminiFlash, &[s::TIER_GEMINI_FLASH]),
        (TierGroup::GeminiFlashLite, &[s::TIER_GEMINI_FLASH_LITE]),
        (TierGroup::Premium, &["premium"]),
    ]
};

fn tier_label(texts: &TrayTexts, group: TierGroup, tier_name: &str) -> &'static str {
    match group {
        TierGroup::FiveHour => texts.tier_five_hour,
        TierGroup::Weekly => texts.tier_weekly,
        TierGroup::Fable => texts.tier_fable,
        TierGroup::Monthly if tier_name == shoal_quota::subscription::TIER_THIRTY_DAY => {
            texts.tier_thirty_day
        }
        TierGroup::Monthly => texts.tier_monthly,
        TierGroup::Credits => texts.tier_credits,
        TierGroup::GeminiPro => texts.tier_gemini_pro,
        TierGroup::GeminiFlash => texts.tier_gemini_flash,
        TierGroup::GeminiFlashLite => texts.tier_gemini_flash_lite,
        TierGroup::Premium => texts.tier_premium,
    }
}

/// One window of a plan, as the tray writes it.
#[derive(Debug, Clone, PartialEq)]
struct QuotaLine {
    text: String,
    /// What is left, in percent.
    left: f64,
    /// The window's name, for the reset note.
    label: String,
    resets_at: Option<String>,
}

/// Whether a window with this much left (in percent) is almost out, by the shared rule (the site's last band).
fn almost_out(left: f64) -> bool {
    rule::is_low(100.0 - left)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum QuotaFailure {
    /// No reason more precise than that.
    Other,
    LoginExpired,
    /// The access token expired and the refresh token still works: the client gets a new one the next time it runs.
    TokenRefreshPending,
}

#[derive(Debug, Clone, PartialEq)]
enum QuotaView {
    Lines(Vec<QuotaLine>),
    Failed(QuotaFailure),
}

fn tier_line(
    texts: &TrayTexts,
    label: &str,
    utilization: f64,
    resets_at: Option<String>,
) -> QuotaLine {
    let left = rule::left(utilization);
    let text = if left <= 0.0 {
        fill_label(texts.tier_used_up, label, &[])
    } else if texts.quota_used {
        let value = format!("{}", (100.0 - left) as i64);
        fill_label(texts.tier_used, label, &[("value", value.as_str())])
    } else {
        let value = format!("{}", left as i64);
        fill_label(texts.tier_left, label, &[("value", value.as_str())])
    };
    QuotaLine {
        text,
        left,
        label: label.to_string(),
        resets_at,
    }
}

/// The windows of a reading: one line per group (each group at its most used window), then each window the tray
/// groups under no word of its own (Codex's by their length, say), named as the shared rule names it. A window
/// nobody has a name for is left out.
fn format_subscription_quota(texts: &TrayTexts, quota: &SubscriptionQuota) -> Option<QuotaView> {
    if !quota.success {
        // no sign-in, or one that cannot be read: nothing is said (as on the cards)
        return match quota.credential_status {
            CredentialStatus::NotFound | CredentialStatus::ParseError => None,
            CredentialStatus::Expired => Some(QuotaView::Failed(QuotaFailure::LoginExpired)),
            CredentialStatus::RefreshPending => {
                Some(QuotaView::Failed(QuotaFailure::TokenRefreshPending))
            }
            CredentialStatus::Valid => Some(QuotaView::Failed(QuotaFailure::Other)),
        };
    }
    let mut lines = Vec::new();
    for &(group, names) in TIER_GROUPS {
        let worst = quota
            .tiers
            .iter()
            .filter(|tier| names.contains(&tier.name.as_str()) && tier.utilization.is_finite())
            .max_by(|a, b| {
                a.utilization
                    .partial_cmp(&b.utilization)
                    .unwrap_or(std::cmp::Ordering::Equal)
            });
        if let Some(tier) = worst {
            lines.push(tier_line(
                texts,
                tier_label(texts, group, &tier.name),
                tier.utilization,
                tier.resets_at.clone(),
            ));
        }
    }
    let grouped = |name: &str| TIER_GROUPS.iter().any(|(_, names)| names.contains(&name));
    for tier in &quota.tiers {
        if grouped(&tier.name) || !tier.utilization.is_finite() {
            continue;
        }
        if let Some(label) = rule::label(&tier.name, texts.zh) {
            lines.push(tier_line(
                texts,
                &label,
                tier.utilization,
                tier.resets_at.clone(),
            ));
        }
    }
    (!lines.is_empty()).then_some(QuotaView::Lines(lines))
}

fn worst_left(lines: &[QuotaLine]) -> f64 {
    lines
        .iter()
        .map(|line| line.left)
        .fold(f64::INFINITY, f64::min)
}

/// A plan's windows on one line, and whether it is almost out. Every window is written (#8011: with only the two
/// least left, the roomy 5-hour one was nearly always pushed out). A plan that could not be read has none: its
/// reason is its note.
fn quota_title(view: &QuotaView) -> Option<(String, bool)> {
    let QuotaView::Lines(lines) = view else {
        return None;
    };
    let text = lines
        .iter()
        .map(|line| line.text.as_str())
        .collect::<Vec<_>>()
        .join(" · ");
    let worst = worst_left(lines);
    // used up already says so: not almost out as well
    Some((text, worst > 0.0 && almost_out(worst)))
}

/// A plan's note: why it could not be read; or, when a window is almost out or used up and its reset is known, when
/// it resets.
fn quota_note(
    texts: &TrayTexts,
    view: &QuotaView,
    now: chrono::DateTime<chrono::Local>,
) -> Option<String> {
    let lines = match view {
        QuotaView::Failed(reason) => {
            return Some(
                match reason {
                    QuotaFailure::LoginExpired => texts.quota_failed_login_expired,
                    QuotaFailure::TokenRefreshPending => texts.quota_failed_token_refresh_pending,
                    QuotaFailure::Other => texts.quota_failed,
                }
                .to_string(),
            )
        }
        QuotaView::Lines(lines) => lines,
    };
    let worst = lines
        .iter()
        .filter(|line| almost_out(line.left))
        .min_by(|a, b| {
            a.left
                .partial_cmp(&b.left)
                .unwrap_or(std::cmp::Ordering::Equal)
        })?;
    let resets = chrono::DateTime::parse_from_rfc3339(worst.resets_at.as_deref()?)
        .ok()?
        .with_timezone(&chrono::Local);
    if resets <= now {
        return None;
    }
    if resets.date_naive() == now.date_naive() {
        let when = resets.format("%H:%M").to_string();
        Some(fill_label(
            texts.reset_at_time,
            &worst.label,
            &[("when", &when)],
        ))
    } else {
        let when = resets.format(texts.date_format).to_string();
        Some(fill_label(
            texts.reset_on_date,
            &worst.label,
            &[("when", &when)],
        ))
    }
}

/// A client's plan as the last reading in the cache has it; nothing when there is none, or nothing worth saying.
fn cached_view(cache: &UsageCache, texts: &TrayTexts, app: &AppType) -> Option<QuotaView> {
    cache
        .with_subscription(app, |quota| format_subscription_quota(texts, quota))
        .flatten()
}

/// The shown clients' plans that have something to say, in the sidebar's order.
fn cached_quotas(
    cache: &UsageCache,
    texts: &TrayTexts,
    visible: &VisibleApps,
) -> Vec<(AppType, QuotaView)> {
    TRAY_APPS
        .iter()
        .filter(|app| visible.is_visible(app))
        .filter_map(|app| Some((app.clone(), cached_view(cache, texts, app)?)))
        .collect()
}

/// What the panel (`tray_panel`) reads of the tray: each shown client and its plan, worded in the tray's language,
/// and the spare time worth saying now.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PanelModel {
    pub apps: Vec<PanelApp>,
    pub spare: Option<Spare>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PanelApp {
    pub app: &'static str,
    pub name: &'static str,
    pub quota: Option<PanelQuota>,
}

/// A plan's windows, one line each (worded as in the menu).
#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PanelQuota {
    pub lines: Vec<PanelQuotaLine>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PanelQuotaLine {
    pub text: String,
    /// What is left, in percent (0–100)
    pub left: Option<f64>,
    pub warn: bool,
    /// When this window resets (ISO 8601); the page writes it in local time
    pub resets_at: Option<String>,
}

fn panel_quota(view: &QuotaView) -> PanelQuota {
    match view {
        QuotaView::Lines(lines) => PanelQuota {
            lines: lines
                .iter()
                .map(|line| PanelQuotaLine {
                    text: line.text.clone(),
                    left: line.left.is_finite().then(|| line.left.clamp(0.0, 100.0)),
                    warn: almost_out(line.left),
                    resets_at: line.resets_at.clone(),
                })
                .collect(),
        },
        QuotaView::Failed(_) => PanelQuota::default(),
    }
}

fn panel_model(
    cache: Option<&UsageCache>,
    texts: &TrayTexts,
    visible: &VisibleApps,
    spare: Option<Spare>,
) -> PanelModel {
    PanelModel {
        spare,
        apps: TRAY_APPS
            .iter()
            .filter(|app| visible.is_visible(app))
            .map(|app| PanelApp {
                app: app.as_str(),
                name: app.display_name(),
                quota: cache
                    .and_then(|cache| cached_view(cache, texts, app))
                    .map(|view| panel_quota(&view)),
            })
            .collect(),
    }
}

pub(crate) fn collect_panel_model(cache: Option<&UsageCache>) -> PanelModel {
    let visible = visible_apps();
    let spare = cache.and_then(|cache| spare_among(cache, &visible));
    panel_model(cache, &TrayTexts::current(), &visible, spare)
}

/// Spare time now among the shown clients' plans, as the page and the notices have it: the window that resets
/// within a day with the most the person does not keep, when that is worth saying (`rule::spare_now`).
fn spare_among(cache: &UsageCache, visible: &VisibleApps) -> Option<Spare> {
    let shown: Vec<AppType> = TRAY_APPS
        .iter()
        .filter(|app| visible.is_visible(app))
        .cloned()
        .collect();
    rule::spare_now(cache, &shown, chrono::Utc::now().timestamp_millis())
}

/// What a row of Now is doing, in the three words lists of agents use: waiting for the person first, then at work,
/// then idle.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
enum RowState {
    Waiting,
    Working,
    Idle,
}

/// One row of Now: a paired agent, or a session of the person's own running in the app.
#[derive(Debug, Clone, PartialEq)]
struct NowRow {
    /// Where a click goes: `nav:session:<id>` or `nav:agent:<login>`
    id: String,
    label: String,
    state: RowState,
    /// For an agent: what it waits for (`permission`, `input`) and since when (ms), as its kit's marks say
    reason: Option<String>,
    since: Option<i64>,
    /// What its session in the app asks leave for, held for an answer: the session, and the question
    asking: Option<(String, Asking)>,
}

/// A session's held question, with the session it is answered through.
fn asking_of(s: &TerminalInfo) -> Option<(String, Asking)> {
    Some((s.id.clone(), s.asking.clone()?))
}

/// Clients that say what they are doing; the others only run or end.
const REPORTS: [&str; 2] = ["claude", "codex"];

/// A running session in the order every list puts them: waiting, at work, idle, failed.
fn session_rank(s: &TerminalInfo) -> u8 {
    match s.activity {
        Some(Activity::Waiting) => 0,
        Some(Activity::Working) => 1,
        Some(Activity::Done) => 2,
        Some(Activity::Failed) => 3,
        // nothing said yet: a client that reports sits at its prompt; one that never reports runs, for all we know
        None if REPORTS.contains(&s.app.as_str()) => 2,
        None => 1,
    }
}

/// The same in the three words: a turn that failed has stopped, so it is idle.
fn session_word(s: &TerminalInfo) -> RowState {
    match session_rank(s) {
        0 => RowState::Waiting,
        1 => RowState::Working,
        _ => RowState::Idle,
    }
}

fn separator(c: char) -> bool {
    c == '/' || c == '\\'
}

/// The workbench's blank workspace (`…/Shoal/scratch`): a session started without choosing a folder.
fn is_scratch(cwd: &str) -> bool {
    let cwd = cwd.strip_suffix(separator).unwrap_or(cwd);
    let mut parts = cwd.rsplit(separator);
    parts.next() == Some("scratch") && parts.next() == Some("Shoal") && parts.next().is_some()
}

fn folder_name(cwd: &str) -> String {
    let trimmed = cwd.trim_end_matches(separator);
    match trimmed.rfind(separator) {
        Some(at) => trimmed[at + 1..].to_string(),
        None => trimmed.to_string(),
    }
}

/// What a session of the person's own is called: the client's own title, else its folder, and only then what it was
/// started from.
fn session_title(s: &TerminalInfo) -> String {
    if let Some(name) = s.name.as_deref().map(str::trim).filter(|n| !n.is_empty()) {
        return name.to_string();
    }
    match s.cwd.as_deref() {
        Some(cwd) if !cwd.is_empty() && !is_scratch(cwd) => folder_name(cwd),
        _ => s.title.clone(),
    }
}

/// Now's rows: each paired agent as its kit's marks and its session in the app say, then the person's own sessions
/// while they wait or work; waiting first. An agent's row opens its session in the app when it has one, else its
/// page. (The 15 minutes after an agent's last session on disk are not read here: its marks say when it works.)
fn now_rows(marks: &[AgentNow], list: &[TerminalInfo]) -> Vec<NowRow> {
    let running = || list.iter().filter(|s| s.ended_at.is_none());
    let mut rows: Vec<NowRow> = marks
        .iter()
        .map(|mark| {
            // its most pressing session in the app
            let in_app = running()
                .filter(|s| {
                    matches!(&s.source, Some(LaunchSource::Agent { login, .. }) if *login == mark.login)
                })
                .min_by_key(|s| (session_rank(s), std::cmp::Reverse(s.started_at)));
            let word = in_app.map(session_word);
            let state = if mark.state == "waiting" || word == Some(RowState::Waiting) {
                RowState::Waiting
            } else if mark.state == "working" || word == Some(RowState::Working) {
                RowState::Working
            } else {
                RowState::Idle
            };
            NowRow {
                id: match in_app {
                    Some(s) => format!("nav:session:{}", s.id),
                    None => format!("nav:agent:{}", mark.login),
                },
                label: mark.login.clone(),
                state,
                reason: mark.reason.clone(),
                since: mark.since,
                asking: in_app.and_then(asking_of),
            }
        })
        .collect();
    rows.extend(
        running()
            .filter(|s| !matches!(s.source, Some(LaunchSource::Agent { .. })))
            .map(|s| NowRow {
                id: format!("nav:session:{}", s.id),
                label: session_title(s),
                state: session_word(s),
                reason: None,
                since: None,
                asking: asking_of(s),
            })
            .filter(|row| row.state != RowState::Idle),
    );
    rows.sort_by_key(|row| row.state);
    rows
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

fn row_text(texts: &TrayTexts, row: &NowRow, now_ms: i64) -> String {
    let word = match row.state {
        RowState::Waiting => match row.reason.as_deref() {
            Some("permission") => texts.waiting_permission,
            Some("input") => texts.waiting_input,
            _ => texts.waiting,
        },
        RowState::Working => texts.working,
        RowState::Idle => texts.idle,
    };
    let label = truncate_chars(&row.label, MAX_NAME_CHARS);
    // what it asks says that it waits, and for what
    if let Some((_, asking)) = &row.asking {
        return format!(
            "{label} · {}",
            truncate_chars(&asking.line(), MAX_ASK_CHARS)
        );
    }
    match row.since.filter(|_| row.state == RowState::Waiting) {
        Some(since) => format!("{label} · {word} · {}", countdown((now_ms - since).max(0))),
        None => format!("{label} · {word}"),
    }
}

#[derive(Debug, Clone, PartialEq)]
enum TrayEntry {
    Item { id: String, text: String },
    Separator,
}

impl TrayEntry {
    fn item(id: impl Into<String>, text: impl Into<String>) -> Self {
        Self::Item {
            id: id.into(),
            text: text.into(),
        }
    }
}

/// The native menu: Now's rows and the spare line (the client, what its window has left, and how long until it
/// resets), each shown client's plan (its windows, almost out, the reason it could not be read, and when a window
/// running out resets), the pages the tray opens, the window, and Quit.
fn menu_model(
    texts: &TrayTexts,
    rows: &[NowRow],
    quotas: &[(AppType, QuotaView)],
    spare: Option<&Spare>,
    now: chrono::DateTime<chrono::Local>,
) -> Vec<TrayEntry> {
    let now_ms = now.timestamp_millis();
    let mut menu: Vec<TrayEntry> = Vec::new();
    for row in rows {
        menu.push(TrayEntry::item(
            row.id.clone(),
            row_text(texts, row, now_ms),
        ));
        // under a question, its two answers, set in from the row they belong to
        if let Some((session, asking)) = &row.asking {
            for (word, text) in [("allow", texts.allow), ("deny", texts.deny)] {
                menu.push(TrayEntry::item(
                    format!("answer:{word}:{session}:{}", asking.id),
                    format!("    {text}"),
                ));
            }
        }
    }
    if let Some(spare) = spare {
        let line = fill(
            texts.spare,
            &[
                ("app", rule::client_name(&spare.app)),
                ("left", &format!("{}", spare.left)),
            ],
        );
        menu.push(TrayEntry::item(
            "nav:page:idle",
            format!("{line} · {}", countdown(spare.resets_in_ms)),
        ));
    }
    if !menu.is_empty() {
        menu.push(TrayEntry::Separator);
    }

    // a plan's lines open spare time, where each window has its bar
    let plans = menu.len();
    for (app, view) in quotas {
        let name = app.display_name();
        let note = quota_note(texts, view, now);
        match quota_title(view) {
            Some((quota, almost_out)) => {
                let text = if almost_out {
                    format!("{name} · {quota} · {}", texts.almost_out)
                } else {
                    format!("{name} · {quota}")
                };
                menu.push(TrayEntry::item("nav:page:idle", text));
                if let Some(note) = note {
                    menu.push(TrayEntry::item("nav:page:idle", note));
                }
            }
            None => {
                if let Some(reason) = note {
                    menu.push(TrayEntry::item(
                        "nav:page:idle",
                        format!("{name} · {reason}"),
                    ));
                }
            }
        }
    }
    if menu.len() > plans {
        menu.push(TrayEntry::Separator);
    }

    menu.push(TrayEntry::item("nav:page:agents", texts.page_agents));
    menu.push(TrayEntry::item("nav:page:idle", texts.page_idle));
    menu.push(TrayEntry::Separator);
    // when the window cannot be found, the tray is the way back to it
    menu.push(TrayEntry::item("show_main", texts.show_main));
    // not the system's own quit item: that one would leave without the app's exit path (`before_exit`)
    menu.push(TrayEntry::item("quit", texts.quit));
    menu
}

/// Reads what the native menu shows now: the agents' marks (files), the sessions in the app, the quota cache. Off the
/// main thread.
fn collect_model(app: &AppHandle, texts: &TrayTexts) -> Vec<TrayEntry> {
    let marks = shoal_link::commands::shoal_agents_now();
    let list = app
        .try_state::<Terminals>()
        .map(|terminals| terminals.list())
        .unwrap_or_default();
    let visible = visible_apps();
    let cache = app.try_state::<UsageCache>();
    let quotas = cache
        .as_ref()
        .map(|cache| cached_quotas(cache, texts, &visible))
        .unwrap_or_default();
    let spare = cache.and_then(|cache| spare_among(&cache, &visible));
    menu_model(
        texts,
        &now_rows(&marks, &list),
        &quotas,
        spare.as_ref(),
        chrono::Local::now(),
    )
}

/// The native menu attached now: each entry, with the item that shows it, so new words can be put on it in place
/// (`update_tray_usage_labels`). A menu that is open stays the one it opened as: a new menu shows at the next click.
static ATTACHED: Mutex<Vec<(TrayEntry, Option<MenuItem<Wry>>)>> = Mutex::new(Vec::new());

fn lock<T>(mutex: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|e| e.into_inner())
}

fn create_tray_menu(app: &AppHandle, entries: Vec<TrayEntry>) -> tauri::Result<Menu<Wry>> {
    let mut builder = MenuBuilder::new(app);
    // a click on the icon on Linux opens only the native menu: its first row opens the panel
    #[cfg(target_os = "linux")]
    {
        let item = MenuItem::with_id(
            app,
            crate::tray_panel::OPEN_PANEL_ID,
            crate::tray_panel::PanelTexts::current().open_panel,
            true,
            None::<&str>,
        )?;
        builder = builder.item(&item).separator();
    }
    let mut attached = Vec::with_capacity(entries.len());
    for entry in entries {
        let item = match &entry {
            TrayEntry::Separator => {
                builder = builder.separator();
                None
            }
            TrayEntry::Item { id, text } => {
                let item = MenuItem::with_id(app, id.as_str(), text, true, None::<&str>)?;
                builder = builder.item(&item);
                Some(item)
            }
        };
        attached.push((entry, item));
    }
    let menu = builder.build()?;
    *lock(&ATTACHED) = attached;
    Ok(menu)
}

fn set_tray_menu(app: &AppHandle, entries: Vec<TrayEntry>) -> bool {
    let Some(tray) = app.tray_by_id(TRAY_ID) else {
        return false;
    };
    let set = create_tray_menu(app, entries).and_then(|menu| tray.set_menu(Some(menu)));
    if let Err(e) = &set {
        log::error!("[Tray] could not set the tray's menu: {e}");
    }
    set.is_ok()
}

/// Builds the native menu again from what is read now (when the native menu is the tray's style), and has an open
/// panel read its state again. Whether the tray is there and shows it. Off the main thread.
pub fn refresh_tray_menu(app: &AppHandle) -> bool {
    let shown = if crate::tray_panel::uses_native_menu() {
        set_tray_menu(app, collect_model(app, &TrayTexts::current()))
    } else {
        app.tray_by_id(TRAY_ID).is_some()
    };
    crate::tray_panel::notify_changed(app);
    shown
}

/// Settings switched between the native menu and the panel: the icon's click changes now, without a restart. To
/// the menu: it is attached again and the panel hides; to the panel: the menu is taken off.
pub fn apply_tray_style(app: &AppHandle) {
    let native = crate::tray_panel::uses_native_menu();
    if let Some(tray) = app.tray_by_id(TRAY_ID) {
        if native {
            crate::tray_panel::hide_panel(app);
        } else {
            if let Err(e) = tray.set_menu(None::<Menu<Wry>>) {
                log::error!("[Tray] could not take the menu off the tray: {e}");
            }
            // no menu: nothing left to word in place
            lock(&ATTACHED).clear();
        }
        if let Err(e) = tray.set_show_menu_on_left_click(native_menu_on_left_click(native)) {
            log::warn!("[Tray] could not set what a left click opens: {e}");
        }
    }
    let app = app.clone();
    tauri::async_runtime::spawn_blocking(move || refresh_tray_menu(&app));
}

/// A plan's new reading: an open panel reads it, and the native menu's rows take their new words in place, where an
/// open menu shows them at once. When rows came or went, the menu is built anew the next time the pointer comes over
/// the icon.
fn update_tray_usage_labels(app: &AppHandle) {
    crate::tray_panel::notify_changed(app);
    if !crate::tray_panel::uses_native_menu() {
        return;
    }
    // no pointer over the icon to wait for on Linux
    if cfg!(target_os = "linux") {
        refresh_tray_menu(app);
        return;
    }
    let entries = collect_model(app, &TrayTexts::current());
    // the items are copied out first: a new text waits for the main thread, which must not wait for this lock
    let attached = lock(&ATTACHED).clone();
    let same_rows = attached.len() == entries.len()
        && attached
            .iter()
            .zip(&entries)
            .all(|((old, _), new)| match (old, new) {
                (TrayEntry::Item { id: a, .. }, TrayEntry::Item { id: b, .. }) => a == b,
                (TrayEntry::Separator, TrayEntry::Separator) => true,
                _ => false,
            });
    if !same_rows {
        return;
    }
    for ((old, item), new) in attached.iter().zip(&entries) {
        if let (Some(item), TrayEntry::Item { text, .. }) = (item, new) {
            if old != new {
                if let Err(e) = item.set_text(text) {
                    log::debug!("[Tray] could not put new words on a row: {e}");
                }
            }
        }
    }
}

/// Readings come in several at once (each client's, as the panel shows or the page asks): they share one update.
static TRAY_REFRESH_SCHEDULED: AtomicBool = AtomicBool::new(false);

/// A plan was read again (`usage-cache-updated`): the tray takes its words in a moment. The event goes out just
/// before the reading is in the cache, which it is by then.
fn schedule_tray_refresh(app: &AppHandle) {
    if TRAY_REFRESH_SCHEDULED.swap(true, Ordering::AcqRel) {
        return;
    }
    let app = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        std::thread::sleep(Duration::from_millis(50));
        TRAY_REFRESH_SCHEDULED.store(false, Ordering::Release);
        update_tray_usage_labels(&app);
    });
}

/// The pointer came over the icon, before any click: the native menu is built again if what it shows changed (a
/// session waits, an agent started work, a countdown moved on), while it is not open. At most once a second.
fn refresh_tray_if_changed(app: &AppHandle) {
    static LAST_CHECK: Mutex<Option<Instant>> = Mutex::new(None);
    if !crate::tray_panel::uses_native_menu() {
        return;
    }
    {
        let mut last = lock(&LAST_CHECK);
        if last.is_some_and(|at| at.elapsed() < Duration::from_secs(1)) {
            return;
        }
        *last = Some(Instant::now());
    }
    let app = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let entries = collect_model(&app, &TrayTexts::current());
        let unchanged = lock(&ATTACHED)
            .iter()
            .map(|(entry, _)| entry)
            .eq(entries.iter());
        if !unchanged {
            set_tray_menu(&app, entries);
        }
    });
}

/// The dot's colour on a coloured icon (the design board's `--sys-dot`).
const PROBLEM_DOT_RGB: [u8; 3] = [0xF7, 0x63, 0x0C];
/// The dot's radius, and with its clear ring, as parts of the icon's side (a 3.3 and a 5.1 circle on the board's
/// 24 px icon).
const DOT_RADIUS: f32 = 0.15;
const DOT_RING_RADIUS: f32 = 0.21;

/// The tray's icon as it is without the dot, and whether it is a macOS template image: on macOS the one-colour
/// template (it follows the menu bar's light or dark), else, as on the other systems, the app's icon. Read once.
fn base_tray_icon(app: &AppHandle) -> Option<(Image<'static>, bool)> {
    static BASE: OnceLock<Option<(Image<'static>, bool)>> = OnceLock::new();
    BASE.get_or_init(|| {
        #[cfg(target_os = "macos")]
        {
            const ICON_BYTES: &[u8] =
                include_bytes!("../icons/tray/macos/statusbar_template_3x.png");
            match Image::from_bytes(ICON_BYTES) {
                Ok(icon) => return Some((icon, true)),
                Err(e) => log::warn!(
                    "[Tray] could not load the macOS tray icon, the app's icon instead: {e}"
                ),
            }
        }
        match app.default_window_icon() {
            Some(icon) => Some((icon.clone().to_owned(), false)),
            None => {
                log::warn!("[Tray] no window icon for the tray");
                None
            }
        }
    })
    .clone()
}

/// The icon with its dot: a filled circle at the bottom right, cut free of the drawing by a clear ring. A template
/// image is read only for its opacity, so the dot is black and the system colours it with the menu bar (one colour:
/// the shape tells it); a coloured icon gets an orange dot.
fn icon_with_problem_dot(icon: &Image<'_>, template: bool) -> Image<'static> {
    let (width, height) = (icon.width(), icon.height());
    let mut rgba = icon.rgba().to_vec();
    if width == 0 || height == 0 || rgba.len() != (width as usize) * (height as usize) * 4 {
        return Image::new_owned(rgba, width, height);
    }
    let size = width.min(height) as f32;
    let dot_radius = size * DOT_RADIUS;
    let ring_radius = size * DOT_RING_RADIUS;
    let (cx, cy) = (width as f32 - ring_radius, height as f32 - ring_radius);
    let color = if template { [0, 0, 0] } else { PROBLEM_DOT_RGB };
    let x0 = (cx - ring_radius - 1.0).max(0.0) as u32;
    let y0 = (cy - ring_radius - 1.0).max(0.0) as u32;
    for y in y0..height {
        for x in x0..width {
            let (dx, dy) = (x as f32 + 0.5 - cx, y as f32 + 0.5 - cy);
            let distance = (dx * dx + dy * dy).sqrt();
            // half a pixel at each edge, against jagged edges
            let cut = (ring_radius + 0.5 - distance).clamp(0.0, 1.0);
            if cut <= 0.0 {
                continue;
            }
            let i = ((y * width + x) * 4) as usize;
            let fill = (dot_radius + 0.5 - distance).clamp(0.0, 1.0);
            if fill > 0.0 {
                // the dot, edge and all, lies inside the clear ring: what was under it is cut away already
                rgba[i..i + 3].copy_from_slice(&color);
                rgba[i + 3] = (255.0 * fill).round() as u8;
            } else {
                rgba[i + 3] = (f32::from(rgba[i + 3]) * (1.0 - cut)).round() as u8;
            }
        }
    }
    Image::new_owned(rgba, width, height)
}

/// Whether the icon carries its dot now (it is built without).
static DOT: Mutex<bool> = Mutex::new(false);

/// The dot comes when the first session starts to wait and goes when the last one stops: the dot to show when it
/// must change, else nothing.
fn dot_change(dot: &mut bool, waiting: usize) -> Option<bool> {
    let wanted = waiting > 0;
    (std::mem::replace(dot, wanted) != wanted).then_some(wanted)
}

/// Sessions that wait for the person, and the team's messages for them not yet read (`team_attention`): the icon
/// carries its dot while either is more than none.
static WAITING_SESSIONS: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);
static TEAM_UNREAD: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);

/// The number of sessions that wait for the person changed (`commands::terminals::on_waiting_changed`).
fn sessions_waiting(app: &AppHandle, count: usize) {
    WAITING_SESSIONS.store(count, Ordering::SeqCst);
    set_waiting(app, count + TEAM_UNREAD.load(Ordering::SeqCst));
}

/// The team's unread messages for the person changed in number (`team_attention`); the panel says how many.
pub fn set_team_unread(app: &AppHandle, count: usize) {
    TEAM_UNREAD.store(count, Ordering::SeqCst);
    set_waiting(app, count + WAITING_SESSIONS.load(Ordering::SeqCst));
    crate::tray_panel::notify_changed(app);
}

/// The team's unread messages for the person, as the panel says them.
pub fn team_unread() -> usize {
    TEAM_UNREAD.load(Ordering::SeqCst)
}

/// What waits for the person changed: the icon carries its dot while anything does; the panel and the menu say
/// which. (The Dock's badge is the terminals'.)
fn set_waiting(app: &AppHandle, count: usize) {
    // not built yet: the count is read again once it is
    let Some(tray) = app.tray_by_id(TRAY_ID) else {
        return;
    };
    // the lock is let go before the icon is set: setting it waits for the main thread
    let Some(dot) = dot_change(&mut lock(&DOT), count) else {
        return;
    };
    let Some((base, template)) = base_tray_icon(app) else {
        return;
    };
    let icon = if dot {
        icon_with_problem_dot(&base, template)
    } else {
        base
    };
    if let Err(e) = tray.set_icon(Some(icon)) {
        log::warn!("[Tray] could not change the tray icon: {e}");
    }
    // on macOS `set_icon` drops the template mark, without which the icon is black on a dark menu bar
    if template {
        if let Err(e) = tray.set_icon_as_template(true) {
            log::warn!("[Tray] could not mark the tray icon as a template again: {e}");
        }
    }
}

/// The icon's pointer events. A click opens the panel (or the system opens the native menu); on Windows a left click
/// opens the main window. The pointer over the icon, or a click, reads the plans again.
fn handle_tray_icon_event(tray: &TrayIcon, event: TrayIconEvent) {
    if let TrayIconEvent::Click {
        button: button @ (MouseButton::Left | MouseButton::Right),
        button_state: MouseButtonState::Up,
        rect,
        ..
    } = &event
    {
        if cfg!(target_os = "windows") && *button == MouseButton::Left {
            crate::tray_panel::hide_panel(tray.app_handle());
            crate::lifecycle::show_main_window(tray.app_handle());
        } else if !crate::tray_panel::uses_native_menu() {
            crate::tray_panel::toggle(tray.app_handle(), rect);
            return;
        }
    }
    if matches!(
        event,
        TrayIconEvent::Enter { .. } | TrayIconEvent::Click { .. }
    ) {
        let app = tray.app_handle();
        if matches!(event, TrayIconEvent::Enter { .. }) {
            refresh_tray_if_changed(app);
        }
        refresh_all_usage_in_tray(app);
    }
}

/// Whether a left click opens the native menu at once: not with the panel, nor on Windows, where a left click opens
/// the main window and a right click the menu.
fn native_menu_on_left_click(native: bool) -> bool {
    native && cfg!(not(target_os = "windows"))
}

/// Where the tray sends the main window (the `tray-navigate` event, then `take_tray_navigation`).
#[derive(Debug, Clone, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TrayNavigation {
    /// A section of Settings (`general`…)
    #[serde(skip_serializing_if = "Option::is_none")]
    pub section: Option<String>,
    /// A page the tray opens (`TRAY_PAGES`): where the spare line and the page rows go
    #[serde(skip_serializing_if = "Option::is_none")]
    pub page: Option<String>,
    /// A paired agent's page (`nav:agent:<login>`): the tray's agent rows
    #[serde(skip_serializing_if = "Option::is_none")]
    pub agent: Option<String>,
    /// A session running in the app (`nav:session:<id>`): the tray's rows of Now
    #[serde(skip_serializing_if = "Option::is_none")]
    pub session: Option<String>,
    /// A team room (`nav:room`): the room of the newest message in the team for the person
    #[serde(skip_serializing_if = "Option::is_none")]
    pub room: Option<TeamRoom>,
}

/// A room of a team space, as the Team tab opens it.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct TeamRoom {
    pub space: String,
    pub group: u64,
}

/// The pages the tray opens directly.
const TRAY_PAGES: &[&str] = &["agents", "idle", "team"];

impl TrayNavigation {
    fn is_empty(&self) -> bool {
        self.section.is_none()
            && self.page.is_none()
            && self.agent.is_none()
            && self.session.is_none()
            && self.room.is_none()
    }
}

/// A navigation left for the main window to take: a window just created may not listen yet when the event goes out.
static PENDING_NAVIGATION: Mutex<Option<TrayNavigation>> = Mutex::new(None);

/// Reads a `nav:…` id: `nav:main`, `nav:settings:<section>`, `nav:page:<page>`, `nav:agent:<login>`,
/// `nav:session:<id>`, `nav:room` (the room of the newest of the team's messages for the person, else the Team tab).
fn parse_nav_id(id: &str) -> Option<TrayNavigation> {
    let rest = id.strip_prefix("nav:")?;
    let mut parts = rest.splitn(2, ':');
    let kind = parts.next()?;
    let target = parts.next();
    Some(match kind {
        "main" => TrayNavigation::default(),
        "settings" => TrayNavigation {
            section: Some(target?.to_string()),
            ..Default::default()
        },
        "page" => TrayNavigation {
            page: Some(target.filter(|page| TRAY_PAGES.contains(page))?.to_string()),
            ..Default::default()
        },
        "agent" => TrayNavigation {
            agent: Some(target.filter(|login| !login.is_empty())?.to_string()),
            ..Default::default()
        },
        "session" => TrayNavigation {
            session: Some(target.filter(|id| !id.is_empty())?.to_string()),
            ..Default::default()
        },
        "room" => newest_room(&crate::team_attention::unread()),
        _ => return None,
    })
}

/// Where a click on the tray's line of the team's messages goes: the room of the newest, else the Team tab.
fn newest_room(unread: &[crate::team_attention::Item]) -> TrayNavigation {
    match unread.iter().max_by_key(|item| item.id) {
        Some(item) => TrayNavigation {
            room: Some(TeamRoom { space: item.space.clone(), group: item.group }),
            ..Default::default()
        },
        None => TrayNavigation { page: Some("team".to_string()), ..Default::default() },
    }
}

/// The main window takes the navigation the tray left (once: it is gone after).
pub fn take_tray_navigation() -> Option<TrayNavigation> {
    lock(&PENDING_NAVIGATION).take()
}

fn navigate(app: &AppHandle, navigation: TrayNavigation) {
    let pending = !navigation.is_empty();
    if pending {
        *lock(&PENDING_NAVIGATION) = Some(navigation);
    }
    crate::lifecycle::show_main_window(app);
    if pending {
        if let Err(e) = app.emit("tray-navigate", ()) {
            log::error!("[Tray] could not send tray-navigate: {e}");
        }
    }
}

/// Reads an answer row's id, `answer:<allow|deny>:<session>:<question>`: whether it allows, the session and the
/// question.
fn parse_answer_id(id: &str) -> Option<(bool, &str, &str)> {
    let mut parts = id.strip_prefix("answer:")?.splitn(3, ':');
    let allow = match parts.next()? {
        "allow" => true,
        "deny" => false,
        _ => return None,
    };
    Some((
        allow,
        parts.next()?,
        parts.next().filter(|q| !q.is_empty())?,
    ))
}

/// A row of the menu or the panel was clicked.
pub fn handle_tray_menu_event(app: &AppHandle, id: &str) {
    log::info!("[Tray] {id}");
    if let Some((allow, session, question)) = parse_answer_id(id) {
        // off the main thread: the answer goes through the session host
        let (app, session, question) = (app.clone(), session.to_string(), question.to_string());
        tauri::async_runtime::spawn_blocking(move || {
            if let Err(e) = crate::commands::terminals::answer(&app, &session, &question, allow) {
                log::info!("[Tray] the answer found no question: {e}");
            }
            refresh_tray_menu(&app);
        });
        return;
    }
    match id {
        "show_main" => crate::lifecycle::show_main_window(app),
        // the app's own quit: its exit path runs `before_exit`
        "quit" => app.exit(0),
        crate::tray_panel::OPEN_PANEL_ID => crate::tray_panel::show_at_cursor(app),
        _ => match parse_nav_id(id) {
            Some(navigation) => navigate(app, navigation),
            None => log::warn!("[Tray] no row has the id {id}"),
        },
    }
}

static LAST_TRAY_USAGE_REFRESH: Mutex<Option<Instant>> = Mutex::new(None);
const MIN_TRAY_USAGE_REFRESH_INTERVAL: Duration = Duration::from_secs(10);

/// Each shown client's plan is read again as the page's cards read it (`get_subscription_quota`, on the quota
/// crate's cadence), each on its own: when the pointer comes over the icon or the panel shows, at most every 10
/// seconds, so passing over the icon again and again asks nothing more. Each new reading comes back as
/// `usage-cache-updated`, on which the tray takes its new words.
pub(crate) fn refresh_all_usage_in_tray(app: &AppHandle) {
    {
        let mut last = lock(&LAST_TRAY_USAGE_REFRESH);
        if last.is_some_and(|at| at.elapsed() < MIN_TRAY_USAGE_REFRESH_INTERVAL) {
            return;
        }
        *last = Some(Instant::now());
    }
    let visible = visible_apps();
    for client in TRAY_APPS.iter().filter(|client| visible.is_visible(client)) {
        let app = app.clone();
        let tool = client.as_str().to_string();
        tauri::async_runtime::spawn(async move {
            let Some(cache) = app.try_state::<UsageCache>() else {
                return;
            };
            let read = crate::commands::quota::get_subscription_quota(
                app.clone(),
                cache,
                tool.clone(),
                None,
            )
            .await;
            if let Err(e) = read {
                log::debug!("[Tray] could not read {tool}'s plan: {e}");
            }
        });
    }
}

/// At start: the tray icon, with the menu when Settings choose it. The icon's dot follows the sessions that wait
/// from the first count on (sessions that already wait in the session host after a relaunch among them), and the
/// plans' lines follow each new reading.
pub fn setup(app: &AppHandle) -> tauri::Result<()> {
    let native = crate::tray_panel::uses_native_menu();
    let mut builder = TrayIconBuilder::with_id(TRAY_ID)
        .tooltip("Shoal Workbench")
        .on_tray_icon_event(handle_tray_icon_event)
        .on_menu_event(|app, event| handle_tray_menu_event(app, &event.id.0))
        .show_menu_on_left_click(native_menu_on_left_click(native));
    if let Some((icon, template)) = base_tray_icon(app) {
        builder = builder.icon(icon).icon_as_template(template);
    }
    // Linux writes the tray's icon to disk; WSL's XDG_RUNTIME_DIR may be missing or read-only
    #[cfg(target_os = "linux")]
    {
        builder = builder.temp_dir_path(app.path().app_cache_dir()?.join("tray-icon"));
    }
    builder.build(app)?;

    crate::commands::terminals::on_waiting_changed(sessions_waiting);
    sessions_waiting(app, crate::commands::terminals::waiting_count(app));
    let handle = app.clone();
    app.listen_any("usage-cache-updated", move |_| {
        schedule_tray_refresh(&handle)
    });
    // a shift changed (`commands::shift`): the tray's line follows it as it follows a plan's reading
    let shifted = app.clone();
    app.listen_any("shift-changed", move |_| schedule_tray_refresh(&shifted));
    if native {
        let app = app.clone();
        tauri::async_runtime::spawn_blocking(move || refresh_tray_menu(&app));
    }
    Ok(())
}

/// When the app quits: the icon leaves the tray before the process ends (`std::process::exit` skips the tray's own
/// clean-up, and Windows would keep a dead icon there until the pointer passes over it). Not waited for: on the
/// system's quit the main thread waits for the clean-up, and a tray call waits for the main thread.
pub fn before_exit(app: &AppHandle) {
    let handle = app.clone();
    let _ = app.run_on_main_thread(move || {
        if let Some(tray) = handle.tray_by_id(TRAY_ID) {
            let _ = tray.set_visible(false);
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::TimeZone;
    use shoal_quota::subscription::{
        TIER_FIVE_HOUR, TIER_GEMINI_FLASH, TIER_GEMINI_FLASH_LITE, TIER_GEMINI_PRO, TIER_SEVEN_DAY,
        TIER_SEVEN_DAY_FABLE, TIER_SEVEN_DAY_OPUS, TIER_SEVEN_DAY_SONNET, TIER_THIRTY_DAY,
    };
    use shoal_quota::QuotaTier;

    fn en() -> TrayTexts {
        TrayTexts::from_language("en")
    }

    fn zh() -> TrayTexts {
        TrayTexts::from_language("zh")
    }

    fn now() -> chrono::DateTime<chrono::Local> {
        chrono::Local::now()
    }

    #[test]
    fn tray_id_is_unique_to_app() {
        assert_eq!(TRAY_ID, "shoal-workbench");
        assert_ne!(TRAY_ID, "main");
    }

    #[test]
    fn tray_lists_the_plan_clients_in_sidebar_order() {
        let names: Vec<&str> = TRAY_APPS.iter().map(AppType::display_name).collect();
        assert_eq!(names, ["Claude Code", "Codex", "Gemini CLI", "Grok Build"]);
    }

    fn make_quota(tool: &str, success: bool, tiers: Vec<QuotaTier>) -> SubscriptionQuota {
        SubscriptionQuota {
            tool: tool.to_string(),
            credential_status: CredentialStatus::Valid,
            credential_message: None,
            success,
            tiers,
            extra_usage: None,
            reset_credits: None,
            credits_balance: None,
            source: None,
            error: None,
            queried_at: Some(0),
        }
    }

    fn tier(name: &str, utilization: f64) -> QuotaTier {
        QuotaTier {
            name: name.to_string(),
            utilization,
            resets_at: None,
            used_value_usd: None,
            max_value_usd: None,
        }
    }

    fn title(view: Option<QuotaView>) -> Option<(String, bool)> {
        view.as_ref().and_then(quota_title)
    }

    fn sub_title(texts: &TrayTexts, quota: &SubscriptionQuota) -> Option<String> {
        title(format_subscription_quota(texts, quota)).map(|(text, _)| text)
    }

    #[test]
    fn subscription_quota_is_written_as_what_is_left() {
        let quota = make_quota(
            "claude",
            true,
            vec![tier(TIER_FIVE_HOUR, 31.0), tier(TIER_SEVEN_DAY, 95.0)],
        );
        assert_eq!(
            title(format_subscription_quota(&zh(), &quota)),
            Some(("5 小时剩余 69% · 每周剩余 5%".to_string(), true))
        );
        assert_eq!(
            title(format_subscription_quota(&en(), &quota)),
            Some(("5-hour 69% left · Weekly 5% left".to_string(), true))
        );
    }

    #[test]
    fn subscription_quota_is_written_as_what_is_used_when_chosen() {
        let used = |texts: TrayTexts| TrayTexts {
            quota_used: true,
            ..texts
        };
        let quota = make_quota(
            "claude",
            true,
            vec![tier(TIER_FIVE_HOUR, 31.0), tier(TIER_SEVEN_DAY, 95.0)],
        );
        // almost out is still judged by what is left
        assert_eq!(
            title(format_subscription_quota(&used(zh()), &quota)),
            Some(("5 小时已用 31% · 每周已用 95%".to_string(), true))
        );
        // used up still says used up
        assert_eq!(
            sub_title(
                &used(zh()),
                &make_quota("claude", true, vec![tier(TIER_FIVE_HOUR, 100.0)])
            )
            .as_deref(),
            Some("5 小时已用完")
        );
        assert_eq!(
            sub_title(
                &used(en()),
                &make_quota("gemini", true, vec![tier(TIER_GEMINI_PRO, 15.4)])
            )
            .as_deref(),
            Some("Pro 15% used")
        );
    }

    #[test]
    fn almost_out_from_fifteen_percent_left_as_the_page_has_it_and_not_when_used_up() {
        let at = |used: f64| {
            title(format_subscription_quota(
                &zh(),
                &make_quota("claude", true, vec![tier(TIER_FIVE_HOUR, used)]),
            ))
            .unwrap()
        };
        assert_eq!(at(80.0), ("5 小时剩余 20%".to_string(), false));
        // the shared rule's line (the site's last band: 85% used), not one of the tray's own
        assert_eq!(at(84.0), ("5 小时剩余 16%".to_string(), false));
        assert_eq!(at(85.0), ("5 小时剩余 15%".to_string(), true));
        // used up says so itself, without almost out
        assert_eq!(at(100.0), ("5 小时已用完".to_string(), false));
    }

    #[test]
    fn latin_labels_get_a_space_before_the_chinese_word() {
        let quota = make_quota(
            "gemini",
            true,
            vec![tier(TIER_GEMINI_PRO, 15.0), tier(TIER_GEMINI_FLASH, 42.0)],
        );
        assert_eq!(
            sub_title(&zh(), &quota).as_deref(),
            Some("Pro 剩余 85% · Flash 剩余 58%")
        );
    }

    #[test]
    fn title_writes_every_tier_in_original_order() {
        let quota = make_quota(
            "gemini",
            true,
            vec![
                tier(TIER_GEMINI_PRO, 5.0),
                tier(TIER_GEMINI_FLASH, 42.0),
                tier(TIER_GEMINI_FLASH_LITE, 80.0),
            ],
        );
        assert_eq!(
            sub_title(&en(), &quota).as_deref(),
            Some("Pro 95% left · Flash 58% left · Flash Lite 20% left")
        );
    }

    #[test]
    fn fable_stays_separate_and_weekly_aliases_use_the_highest() {
        let quota = make_quota(
            "claude",
            true,
            vec![
                tier(TIER_FIVE_HOUR, 12.0),
                tier(TIER_SEVEN_DAY_OPUS, 20.0),
                tier(TIER_SEVEN_DAY_SONNET, 95.0),
                tier(TIER_SEVEN_DAY_FABLE, 30.0),
            ],
        );
        let Some(QuotaView::Lines(lines)) = format_subscription_quota(&en(), &quota) else {
            panic!("expected lines");
        };
        let texts: Vec<&str> = lines.iter().map(|line| line.text.as_str()).collect();
        assert_eq!(
            texts,
            ["5-hour 88% left", "Weekly 5% left", "Fable 70% left"]
        );
    }

    #[test]
    fn monthly_and_thirty_day_windows_keep_their_own_words() {
        let codex_free = make_quota("codex", true, vec![tier(TIER_THIRTY_DAY, 85.0)]);
        assert_eq!(
            sub_title(&zh(), &codex_free).as_deref(),
            Some("30 天剩余 15%")
        );
        let monthly = make_quota(
            "grokbuild",
            true,
            vec![tier(shoal_quota::subscription::TIER_MONTHLY, 42.0)],
        );
        assert_eq!(sub_title(&zh(), &monthly).as_deref(), Some("每月剩余 58%"));
    }

    #[test]
    fn expired_plan_and_failed_queries() {
        let failed = format_subscription_quota(&zh(), &make_quota("claude", false, vec![]));
        assert_eq!(failed, Some(QuotaView::Failed(QuotaFailure::Other)));
        // a plan that could not be read has no windows to write: its reason is its note
        assert_eq!(title(failed.clone()), None);
        assert_eq!(
            quota_note(&zh(), &failed.unwrap(), now()).as_deref(),
            Some("额度查询失败")
        );

        let login =
            SubscriptionQuota::error("claude", CredentialStatus::Expired, "expired".to_string());
        let view = format_subscription_quota(&zh(), &login).unwrap();
        assert_eq!(
            quota_note(&zh(), &view, now()).as_deref(),
            Some("额度查询失败：登录已过期")
        );
        let pending = SubscriptionQuota::error(
            "claude",
            CredentialStatus::RefreshPending,
            "pending".to_string(),
        );
        let view = format_subscription_quota(&zh(), &pending).unwrap();
        assert_eq!(
            quota_note(&zh(), &view, now()).as_deref(),
            Some("额度查询失败：令牌待刷新")
        );
        // no sign-in: nothing is said
        let missing =
            SubscriptionQuota::error("claude", CredentialStatus::NotFound, "missing".to_string());
        assert_eq!(format_subscription_quota(&zh(), &missing), None);
    }

    #[test]
    fn unknown_tiers_alone_show_nothing() {
        let quota = make_quota("claude", true, vec![tier("one_hour", 80.0)]);
        assert_eq!(format_subscription_quota(&en(), &quota), None);
    }

    #[test]
    fn a_window_the_tray_has_no_word_for_is_named_as_the_shared_rule_names_it() {
        // Codex's windows come by their length; the tray lists them after the ones it groups, in either language
        let quota = make_quota(
            "codex",
            true,
            vec![
                tier("3_hour", 80.0),
                tier(TIER_SEVEN_DAY, 40.0),
                tier("14_day", 90.0),
                tier("nobody_knows", 10.0),
            ],
        );
        assert_eq!(
            sub_title(&en(), &quota).as_deref(),
            Some("Weekly 60% left · 3-hour 20% left · 14-day 10% left")
        );
        assert_eq!(
            sub_title(&zh(), &quota).as_deref(),
            Some("每周剩余 60% · 3 小时剩余 20% · 14 天剩余 10%")
        );
        // and it counts like any other: almost out, with its own name in the reset note
        let later = (now() + chrono::Duration::days(3)).to_rfc3339();
        let mut fortnight = tier("14_day", 90.0);
        fortnight.resets_at = Some(later);
        let view =
            format_subscription_quota(&en(), &make_quota("codex", true, vec![fortnight])).unwrap();
        assert_eq!(quota_title(&view).map(|(_, out)| out), Some(true));
        let note = quota_note(&en(), &view, now()).expect("note");
        assert!(note.starts_with("14-day quota resets "), "{note}");
    }

    #[test]
    fn reset_note_appears_only_when_running_out() {
        let later = (now() + chrono::Duration::days(3)).to_rfc3339();
        let mut weekly = tier(TIER_SEVEN_DAY, 95.0);
        weekly.resets_at = Some(later.clone());
        let quota = make_quota("claude", true, vec![tier(TIER_FIVE_HOUR, 10.0), weekly]);
        let view = format_subscription_quota(&zh(), &quota).unwrap();
        let note = quota_note(&zh(), &view, now()).expect("note");
        assert!(note.starts_with("每周额度 "), "{note}");
        assert!(note.ends_with("日重置"), "{note}");
        let en_view = format_subscription_quota(&en(), &quota).unwrap();
        let en_note = quota_note(&en(), &en_view, now()).unwrap();
        assert!(en_note.starts_with("Weekly quota resets "), "{en_note}");

        let mut calm = tier(TIER_SEVEN_DAY, 50.0);
        calm.resets_at = Some(later);
        let calm = format_subscription_quota(&zh(), &make_quota("claude", true, vec![calm]));
        assert_eq!(quota_note(&zh(), &calm.unwrap(), now()), None);
    }

    fn texts_of(entries: &[TrayEntry]) -> Vec<String> {
        entries
            .iter()
            .map(|entry| match entry {
                TrayEntry::Item { text, .. } => text.clone(),
                TrayEntry::Separator => "---".to_string(),
            })
            .collect()
    }

    #[test]
    fn quota_title_and_almost_out_suffix_on_the_app_row() {
        let quota = make_quota(
            "claude",
            true,
            vec![tier(TIER_FIVE_HOUR, 31.0), tier(TIER_SEVEN_DAY, 95.0)],
        );
        let quotas = [(
            AppType::Claude,
            format_subscription_quota(&zh(), &quota).unwrap(),
        )];
        let menu = menu_model(&zh(), &[], &quotas, None, now());
        assert_eq!(
            texts_of(&menu)[0],
            "Claude Code · 5 小时剩余 69% · 每周剩余 5% · 快用完"
        );
        // a plan that could not be read says why on its client's line
        let failed = [(
            AppType::Codex,
            QuotaView::Failed(QuotaFailure::LoginExpired),
        )];
        assert_eq!(
            texts_of(&menu_model(&en(), &[], &failed, None, now()))[0],
            "Codex · Quota unavailable: sign-in expired"
        );
    }

    #[test]
    fn a_cached_reading_is_worded_as_the_clients_line() {
        let cache = UsageCache::new();
        cache.put_subscription(
            AppType::Codex,
            make_quota(
                "codex",
                true,
                vec![tier(TIER_FIVE_HOUR, 31.0), tier(TIER_SEVEN_DAY, 95.0)],
            ),
        );
        let shown = VisibleApps::default();
        let quotas = cached_quotas(&cache, &en(), &shown);
        assert_eq!(
            texts_of(&menu_model(&en(), &[], &quotas, None, now()))[..2],
            [
                "Codex · 5-hour 69% left · Weekly 5% left · almost out",
                "---"
            ]
        );
        // the panel reads the same reading, and a client with none has no plan
        let panel = panel_model(Some(&cache), &zh(), &shown, None);
        let apps: Vec<&str> = panel.apps.iter().map(|app| app.app).collect();
        assert_eq!(apps, ["claude", "codex", "gemini", "grokbuild"]);
        assert!(panel.spare.is_none());
        assert!(panel.apps[0].quota.is_none());
        let lines = &panel.apps[1].quota.as_ref().expect("codex's plan").lines;
        assert_eq!(lines[0].text, "5 小时剩余 69%");
        assert_eq!((lines[1].left, lines[1].warn), (Some(5.0), true));
        // a client hidden in Settings is not listed
        let hidden = VisibleApps {
            codex: false,
            ..VisibleApps::default()
        };
        assert!(cached_quotas(&cache, &en(), &hidden).is_empty());
    }

    fn agent(login: &str, state: &str, reason: Option<&str>, since: Option<i64>) -> AgentNow {
        AgentNow {
            login: login.to_string(),
            app: "claude".to_string(),
            state: state.to_string(),
            reason: reason.map(str::to_string),
            since,
            sessions: Vec::new(),
        }
    }

    #[test]
    fn native_menu_lists_who_waits_first_then_spare_time_the_plans_the_pages_and_quit() {
        let now = chrono::Local
            .with_ymd_and_hms(2026, 11, 30, 9, 0, 0)
            .single()
            .expect("a plain local time");
        let at = now.timestamp_millis();
        let marks = [
            agent("bo-claude", "working", None, None),
            agent(
                "bo-codex",
                "waiting",
                Some("permission"),
                Some(at - 12 * 60_000),
            ),
            agent("bo-gemini", "idle", None, None),
        ];
        let terminal = |id: &str, app: &str, activity, started_at| TerminalInfo {
            id: id.to_string(),
            app: app.to_string(),
            title: "DeepSeek".to_string(),
            activity,
            started_at,
            ..TerminalInfo::default()
        };
        let list = [
            // bo-claude's session in the app waits: its row says so and opens that session
            TerminalInfo {
                source: Some(LaunchSource::Agent {
                    login: "bo-claude".to_string(),
                    job: None,
                }),
                ..terminal("t1", "claude", Some(Activity::Waiting), 1)
            },
            // the person's own waits with a question held for an answer: its row says what is asked
            TerminalInfo {
                cwd: Some("/Users/me/work/api".to_string()),
                asking: Some(Asking {
                    id: "q7".to_string(),
                    tool: "Bash".to_string(),
                    what: "npm test &&\n  npm run lint -- --max-warnings 0 --format stylish"
                        .to_string(),
                }),
                ..terminal("t6", "claude", Some(Activity::Waiting), 6)
            },
            // the person's own: one at work in a folder, one idle and one ended are not listed
            TerminalInfo {
                cwd: Some("/Users/me/work/site/".to_string()),
                ..terminal("t2", "codex", Some(Activity::Working), 2)
            },
            terminal("t3", "claude", Some(Activity::Done), 3),
            TerminalInfo {
                ended_at: Some(4),
                ..terminal("t4", "codex", Some(Activity::Working), 4)
            },
            // a client that never says what it does runs, as far as anyone can tell: named by its title, as the
            // scratch folder is no name
            TerminalInfo {
                cwd: Some("/Users/me/Shoal/scratch".to_string()),
                ..terminal("t5", "gemini", None, 5)
            },
        ];
        let rows = now_rows(&marks, &list);
        let ids: Vec<(&str, RowState)> = rows.iter().map(|r| (r.id.as_str(), r.state)).collect();
        assert_eq!(
            ids,
            [
                ("nav:session:t1", RowState::Waiting),
                ("nav:agent:bo-codex", RowState::Waiting),
                ("nav:session:t6", RowState::Waiting),
                ("nav:session:t2", RowState::Working),
                ("nav:session:t5", RowState::Working),
                ("nav:agent:bo-gemini", RowState::Idle),
            ]
        );

        let mut running_out = tier(TIER_FIVE_HOUR, 85.0);
        running_out.resets_at = Some((now + chrono::Duration::hours(2)).to_rfc3339());
        let quotas = [(
            AppType::Claude,
            format_subscription_quota(
                &en(),
                &make_quota("claude", true, vec![running_out.clone()]),
            )
            .unwrap(),
        )];
        // spare time is the shared rule's to find: Codex's five hours reset in an hour with 30% used, so at this
        // pace about 63% goes unused, 43 of them past the 20 the person keeps. Claude Code's window resets within
        // the day too, but it is running out: no spare there, as the page has it
        let mut spare_window = tier(TIER_FIVE_HOUR, 30.0);
        spare_window.resets_at = Some((now + chrono::Duration::hours(1)).to_rfc3339());
        let codex = make_quota("codex", true, vec![spare_window]);
        let claude = make_quota("claude", true, vec![running_out]);
        let spare = rule::spare_window([&claude, &codex], 20.0, at).expect("spare time");
        assert_eq!((spare.app.as_str(), spare.spare), ("codex", 43.0));
        assert_eq!(rule::spare_window([&claude], 20.0, at), None);
        let menu = menu_model(&en(), &rows, &quotas, Some(&spare), now);
        assert_eq!(
            texts_of(&menu),
            [
                "bo-claude · Waiting for you",
                "bo-codex · Waiting for your approval · 12m",
                "api · Bash: npm test && npm run lint -- --max-warning…",
                "    Allow",
                "    Deny",
                "site · Working",
                "DeepSeek · Working",
                "bo-gemini · Idle",
                "Spare time · Codex has 70% left · 1h 0m",
                "---",
                "Claude Code · 5-hour 15% left · almost out",
                "5-hour quota resets at 11:00",
                "---",
                "Your agents",
                "Spare time",
                "---",
                "Open Shoal Workbench",
                "Quit Shoal Workbench",
            ]
        );
        let id_of = |i: usize| match &menu[i] {
            TrayEntry::Item { id, .. } => id.as_str(),
            TrayEntry::Separator => "---",
        };
        assert_eq!(
            [
                id_of(2),
                id_of(3),
                id_of(4),
                id_of(8),
                id_of(10),
                id_of(13),
                id_of(14),
                id_of(16),
                id_of(17)
            ],
            [
                "nav:session:t6",
                "answer:allow:t6:q7",
                "answer:deny:t6:q7",
                "nav:page:idle",
                "nav:page:idle",
                "nav:page:agents",
                "nav:page:idle",
                "show_main",
                "quit"
            ]
        );
        assert_eq!(parse_answer_id(id_of(3)), Some((true, "t6", "q7")));
        assert_eq!(parse_answer_id(id_of(4)), Some((false, "t6", "q7")));
        assert_eq!(parse_answer_id("answer:always:t6:q7"), None);
        assert_eq!(parse_answer_id("answer:allow:t6:"), None);
        assert_eq!(parse_answer_id(id_of(2)), None);
        // an agent's row carries the question of its session in the app
        let mut asks = list[0].clone();
        asks.asking = list[1].asking.clone();
        let row = &now_rows(&marks[..1], &[asks])[0];
        assert_eq!(
            row.asking.as_ref().map(|(session, _)| session.as_str()),
            Some("t1")
        );
        assert!(row_text(&zh(), row, at).starts_with("bo-claude · Bash: npm test"));
        // nobody, no plan: the pages, the window and Quit
        assert_eq!(
            texts_of(&menu_model(&zh(), &[], &[], None, now)),
            [
                "你的 agent",
                "闲时",
                "---",
                "打开 Shoal 工作台",
                "退出 Shoal 工作台"
            ]
        );
    }

    #[test]
    fn countdowns_are_written_as_the_page_writes_them() {
        assert_eq!(countdown(0), "1m");
        assert_eq!(countdown(42 * 60_000), "42m");
        assert_eq!(countdown((3 * 60 + 12) * 60_000), "3h 12m");
        assert_eq!(countdown((52 * 60) * 60_000), "2d 4h");
    }

    #[test]
    fn problem_dot_sits_bottom_right_with_a_clear_ring() {
        let size = 72u32;
        let pixel = |image: &Image<'_>, x: u32, y: u32| {
            let i = ((y * size + x) * 4) as usize;
            image.rgba()[i..i + 4].to_vec()
        };
        // an opaque white image: what is cut away and what is drawn shows plainly
        let base = Image::new_owned(vec![255; (size * size * 4) as usize], size, size);

        let colored = icon_with_problem_dot(&base, false);
        let dot_center = size - (size as f32 * DOT_RING_RADIUS) as u32;
        assert_eq!(
            pixel(&colored, dot_center, dot_center),
            vec![0xF7, 0x63, 0x0C, 255]
        );
        // clear between the dot and the ring
        let ring = dot_center - (size as f32 * (DOT_RADIUS + DOT_RING_RADIUS) / 2.0) as u32;
        assert_eq!(pixel(&colored, ring, dot_center)[3], 0);
        // the top left corner is untouched
        assert_eq!(pixel(&colored, 2, 2), vec![255, 255, 255, 255]);

        let template = icon_with_problem_dot(&base, true);
        assert_eq!(pixel(&template, dot_center, dot_center), vec![0, 0, 0, 255]);
        assert_eq!(pixel(&template, 2, 2), vec![255, 255, 255, 255]);

        // an image whose size does not match its pixels comes back as it was
        let broken = Image::new_owned(vec![1, 2, 3], 4, 4);
        assert_eq!(icon_with_problem_dot(&broken, false).rgba(), &[1, 2, 3]);
    }

    #[test]
    fn the_dot_follows_the_waiting_count() {
        // the icon is built without the dot
        let mut dot = false;
        assert_eq!(dot_change(&mut dot, 0), None);
        assert_eq!(dot_change(&mut dot, 1), Some(true));
        assert_eq!(dot_change(&mut dot, 2), None);
        assert_eq!(dot_change(&mut dot, 0), Some(false));
        assert_eq!(dot_change(&mut dot, 0), None);
        assert!(!dot);
    }

    #[test]
    fn nav_ids_parse_into_navigation_requests() {
        assert_eq!(
            parse_nav_id("nav:settings:general"),
            Some(TrayNavigation {
                section: Some("general".to_string()),
                ..Default::default()
            })
        );
        assert_eq!(
            parse_nav_id("nav:page:idle"),
            Some(TrayNavigation {
                page: Some("idle".to_string()),
                ..Default::default()
            })
        );
        assert_eq!(
            parse_nav_id("nav:page:agents"),
            Some(TrayNavigation {
                page: Some("agents".to_string()),
                ..Default::default()
            })
        );
        assert_eq!(parse_nav_id("nav:page:settings"), None);
        // the tray's line of the team's messages: the room of the newest, else the Team tab
        let item = |id: u64, space: &str, group: u64| crate::team_attention::Item {
            id,
            space: space.into(),
            group,
            room: "Ops".into(),
            by: "bo".into(),
            text: "@ada look".into(),
            why: "mention".into(),
        };
        assert_eq!(
            newest_room(&[item(7, "lab", 4), item(9, "lab", 2), item(8, "sea", 1)]).room,
            Some(TeamRoom { space: "lab".into(), group: 2 })
        );
        assert_eq!(newest_room(&[]).page.as_deref(), Some("team"));
        assert_eq!(
            parse_nav_id("nav:agent:bo-claude"),
            Some(TrayNavigation {
                agent: Some("bo-claude".to_string()),
                ..Default::default()
            })
        );
        assert_eq!(parse_nav_id("nav:agent:"), None);
        assert_eq!(
            parse_nav_id("nav:session:t3"),
            Some(TrayNavigation {
                session: Some("t3".to_string()),
                ..Default::default()
            })
        );
        assert_eq!(parse_nav_id("nav:session:"), None);
        assert_eq!(parse_nav_id("nav:main"), Some(TrayNavigation::default()));
        // the old provider pages' ids lead nowhere now
        assert_eq!(parse_nav_id("nav:needs:claude:p1"), None);
        assert_eq!(parse_nav_id("nav:app:claude"), None);
        assert_eq!(parse_nav_id("nav:add:grokbuild"), None);
        assert_eq!(parse_nav_id("prov:claude:x"), None);
        let json = serde_json::to_value(parse_nav_id("nav:session:t3").unwrap()).unwrap();
        assert_eq!(json, serde_json::json!({"session": "t3"}));
    }
}

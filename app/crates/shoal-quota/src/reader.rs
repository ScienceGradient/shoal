//! The background reader's decisions: which clients' plans to read at each look, so that plans are read with
//! the window open or closed to the tray and nothing is asked more often than [`reading_due`] allows.
//!
//! The shell looks once a minute and reads what [`Reader::due`] says; the reading itself is
//! [`crate::get_subscription_quota`], as for the page.

use std::collections::HashMap;

use crate::subscription::{reading_due, reset_times, SubscriptionQuota};

/// When each client was last read by the reader, in milliseconds.
#[derive(Debug, Default)]
pub struct Reader {
    read_at: HashMap<String, i64>,
}

impl Reader {
    /// Whether this client has waited long enough for a reading at all: under the shortest interval nothing is
    /// due whatever the client is doing, so its sessions need not be looked at.
    pub fn may_be_due(&self, tool: &str, now: i64) -> bool {
        reading_due(now, self.read_at.get(tool).copied(), Some(now), &[], false)
    }

    /// Whether to read this client's plan now, and if so, marks it read: on the cadence of [`reading_due`], from
    /// when the reader last read it, when a session of it last ran, and when the windows of its last reading
    /// reset.
    pub fn due(
        &mut self,
        tool: &str,
        now: i64,
        session_at: Option<i64>,
        last: Option<&SubscriptionQuota>,
    ) -> bool {
        let resets = last.map(reset_times).unwrap_or_default();
        let due = reading_due(
            now,
            self.read_at.get(tool).copied(),
            session_at,
            &resets,
            false,
        );
        if due {
            self.read_at.insert(tool.to_string(), now);
        }
        due
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::subscription::{CredentialStatus, QuotaTier};

    const MINUTE: i64 = 60_000;
    /// 2026-12-01T00:00:00Z
    const T0: i64 = 1_796_083_200_000;

    fn reading(resets_at: i64) -> SubscriptionQuota {
        SubscriptionQuota {
            tool: "claude".to_string(),
            credential_status: CredentialStatus::Valid,
            credential_message: None,
            success: true,
            tiers: vec![QuotaTier {
                name: "five_hour".to_string(),
                utilization: 10.0,
                resets_at: chrono::DateTime::from_timestamp_millis(resets_at)
                    .map(|at| at.to_rfc3339()),
                used_value_usd: None,
                max_value_usd: None,
            }],
            extra_usage: None,
            reset_credits: None,
            credits_balance: None,
            source: None,
            error: None,
            queried_at: Some(T0),
        }
    }

    /// The minutes at which a client is read when the reader looks once a minute for `minutes`.
    fn read_at(
        minutes: i64,
        session_at: impl Fn(i64) -> Option<i64>,
        last: Option<&SubscriptionQuota>,
    ) -> Vec<i64> {
        let mut reader = Reader::default();
        (0..=minutes)
            .filter(|minute| {
                let now = T0 + minute * MINUTE;
                reader.may_be_due("claude", now) && reader.due("claude", now, session_at(now), last)
            })
            .collect()
    }

    #[test]
    fn an_idle_client_is_read_at_once_and_then_every_half_hour() {
        let far = reading(T0 + 300 * MINUTE);
        assert_eq!(read_at(95, |_| None, Some(&far)), vec![0, 30, 60, 90]);
        // with no reading yet (the client is not signed in, say), the same
        assert_eq!(read_at(65, |_| None, None), vec![0, 30, 60]);
        // a session that ended long ago does not make it busy
        assert_eq!(
            read_at(35, |_| Some(T0 - 60 * MINUTE), Some(&far)),
            vec![0, 30]
        );
    }

    #[test]
    fn a_client_in_use_is_read_every_five_minutes_and_slows_down_once_it_rests() {
        let far = reading(T0 + 300 * MINUTE);
        // sessions run until minute 12
        let session = |now: i64| Some(now.min(T0 + 12 * MINUTE));
        assert_eq!(
            read_at(70, session, Some(&far)),
            // in use: 5, 10; within a quarter hour of the last session: 15, 20, 25; then at rest
            vec![0, 5, 10, 15, 20, 25, 55]
        );
    }

    #[test]
    fn a_window_about_to_reset_is_read_every_five_minutes_until_just_after() {
        // the window resets at minute 40: near from minute 25 to minute 55
        let soon = reading(T0 + 40 * MINUTE);
        assert_eq!(
            read_at(100, |_| None, Some(&soon)),
            vec![0, 25, 30, 35, 40, 45, 50, 55, 85]
        );
    }

    #[test]
    fn each_client_keeps_its_own_time_and_under_five_minutes_nothing_is_looked_at() {
        let mut reader = Reader::default();
        assert!(reader.due("claude", T0, None, None));
        assert!(!reader.may_be_due("claude", T0 + 4 * MINUTE));
        assert!(reader.may_be_due("claude", T0 + 5 * MINUTE));
        assert!(reader.may_be_due("codex", T0 + MINUTE));
        assert!(reader.due("codex", T0 + MINUTE, None, None));
        // a clock set back reads again rather than waiting out the difference
        assert!(reader.due("claude", T0 - 60 * MINUTE, None, None));
    }
}

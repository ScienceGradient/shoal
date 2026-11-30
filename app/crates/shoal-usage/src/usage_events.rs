//! Tells the page that `proxy_request_logs` has new rows, so the Usage page reloads at once instead of waiting
//! for its next poll.
//!
//! - The way to the page is set once at start: the code that writes rows holds no handle to it.
//! - Notices within 200 ms go out as one event: an import writes many rows in a short time.
//! - A writer is never held up, and a notice that cannot be sent is not an error.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::OnceLock;
use std::time::Duration;

use shoal_base::Emit;

/// The event the page listens for.
pub const EVENT_USAGE_LOG_RECORDED: &str = "usage-log-recorded";

const DEBOUNCE_WINDOW: Duration = Duration::from_millis(200);

static EMIT: OnceLock<Emit> = OnceLock::new();

/// True while a thread is waiting to send: later notices are part of that one.
static EMIT_SCHEDULED: AtomicBool = AtomicBool::new(false);

/// Called once when the app starts. A second call changes nothing.
pub fn init(emit: Emit) {
    if EMIT.set(emit).is_err() {
        log::debug!("usage_events::init was called again and ignored");
    } else {
        log::info!("[usage-event] the page will be told of new usage rows");
    }
}

/// Tells the page that usage rows were written. May be called from any thread and never blocks it.
pub fn notify_log_recorded() {
    #[cfg(test)]
    TEST_NOTIFY_COUNT.with(|count| count.set(count.get().saturating_add(1)));

    // Before start, and in unit tests, there is no page to tell.
    let Some(emit) = EMIT.get() else {
        return;
    };

    if EMIT_SCHEDULED.swap(true, Ordering::AcqRel) {
        return;
    }

    let emit = emit.clone();
    std::thread::spawn(move || {
        std::thread::sleep(DEBOUNCE_WINDOW);
        // Clear the mark before sending: a notice that arrives while sending starts the next window and is not
        // lost.
        EMIT_SCHEDULED.store(false, Ordering::Release);
        emit(EVENT_USAGE_LOG_RECORDED, serde_json::Value::Null);
    });
}

#[cfg(test)]
thread_local! {
    static TEST_NOTIFY_COUNT: std::cell::Cell<u32> = const { std::cell::Cell::new(0) };
}

#[cfg(test)]
pub(crate) fn take_test_notify_count() -> u32 {
    TEST_NOTIFY_COUNT.with(|count| count.replace(0))
}

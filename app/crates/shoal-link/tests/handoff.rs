//! The app's side of the hand-off with `shoal standby` (cli/src/sessions.js `appSend`), run against the real command:
//! with `SHOAL_E2E_HANDOFF` set to a SHOAL_HOME, the app says one session runs in its terminal `t-1` for ten seconds
//! and answers what is left for it. Ignored otherwise.

use shoal_link::deliver::{Handoff, Running};
use std::time::{Duration, Instant};

#[test]
#[ignore]
fn the_app_answers_what_the_command_leaves_for_its_terminal() {
    let Ok(home) = std::env::var("SHOAL_E2E_HANDOFF") else { return };
    let handoff = Handoff::at(std::path::PathBuf::from(home).join("run").join("app"));
    let running = vec![Running { session: "e2e-session".into(), terminal: "t-1".into(), app: "claude".into() }];
    let until = Instant::now() + Duration::from_secs(10);
    let mut typed = vec![];
    while Instant::now() < until {
        handoff.publish(&running).unwrap();
        for p in handoff.pending() {
            typed.push(p.text.clone());
            handoff.answer(&p.id, p.session == "e2e-session", None).unwrap();
        }
        std::thread::sleep(Duration::from_millis(200));
    }
    handoff.withdraw();
    assert_eq!(typed, ["first prompt", "second prompt"]);
}

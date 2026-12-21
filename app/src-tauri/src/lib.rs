//! The shell: one window, the tray, links from outside, and the commands the page calls. Everything a command does
//! lives in a crate under `crates/`; a command here only takes the page's words in and hands the answer back.
//!
//! Several people work in this crate at once, one file each. This file is where they meet: every area adds its
//! commands under its own `area:` mark, what it starts under its `setup:` mark, and what it stops under its `exit:`
//! mark, and touches nothing else here.

mod auto_launch;
mod commands;
pub mod deeplink;
mod lifecycle;
mod probe;
pub mod startup;
mod window_fit;
// mod: link
mod pickup;
// mod: features
mod awake;
// mod: tray
mod tray;
mod tray_panel;
mod team_attention;
mod team_view;

/// When this process was started as the terminals' session host, run as that and say how it ended.
pub fn session_host_exit_code() -> Option<i32> {
    #[cfg(unix)]
    {
        use shoal_core::terminal_host::host;
        let Some(dir) = host::asked_for(std::env::args_os().skip(1))? else {
            eprintln!("{} needs the data folder", host::FLAG);
            return Some(2);
        };
        Some(match host::run(&dir, host::IDLE) {
            Ok(()) => 0,
            Err(e) => {
                eprintln!("the session host stopped: {e}");
                1
            }
        })
    }
    #[cfg(not(unix))]
    None
}

/// What starts with the app, in order. Each line may rely on the ones above it.
fn setup(app: &mut tauri::App) -> Result<(), Box<dyn std::error::Error>> {
    // The door acceptance runs drive the page through: debug builds and builds made for measuring only
    if cfg!(any(debug_assertions, feature = "probe")) {
        probe::serve(app.handle());
    }
    // setup: shell
    if !startup::start(app)? {
        // the database is from a newer app: only the window that says so runs, nothing that would read it
        return Ok(());
    }
    // setup: terminals
    commands::terminals::setup(app.handle());
    commands::team::setup(app.handle());
    team_attention::start(app.handle());
    // setup: clients
    // setup: sources
    commands::sources::setup(app.handle());
    // setup: sessions
    // setup: usage
    // setup: quota
    commands::quota::setup(app.handle());
    // setup: link
    commands::link::setup(app.handle());
    pickup::setup(app.handle());
    // setup: story
    commands::story::setup(app.handle());
    // setup: features
    awake::setup(app.handle());
    // setup: mas
    commands::mas::setup(app.handle());
    // setup: window (once everything it asks for is there)
    startup::show_window(app);
    // setup: tray (after the window: macOS sometimes takes tens of milliseconds to add a menu-bar icon, and nothing
    // the window shows waits for it)
    tray::setup(app.handle())?;
    Ok(())
}

/// What stops with the app, in order.
pub(crate) fn before_exit(_app: &tauri::AppHandle) {
    // exit: features
    awake::before_exit();
    // exit: mas
    shoal_mas::forge::stop();
    // exit: link
    // a sign-in started here waits up to 15 minutes for its approval: not past the app, which alone shows it waits
    shoal_link::commands::shoal_kit_add_cancel();
    // exit: terminals
    commands::terminals::before_exit(_app);
    // exit: tray
    tray::before_exit(_app);
    // exit: shell
}

pub fn run() {
    probe::born();
    // a crash is written to crash.log in the data folder
    shoal_base::panic_hook::setup_panic_hook();
    let builder = tauri::Builder::default()
        .manage(team_view::Downloads::default())
        // a second start hands its link over and brings this window forward
        .plugin(tauri_plugin_single_instance::init(|app, args, _cwd| {
            deeplink::second_instance(app, args)
        }))
        .plugin(tauri_plugin_deep_link::init())
        .on_window_event(lifecycle::on_window_event)
        .plugin(tauri_plugin_process::init())
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(
            tauri_plugin_window_state::Builder::default()
                .with_state_flags(lifecycle::window_state_flags())
                // the tray's panel places itself
                .with_denylist(&["tray-panel"])
                .build(),
        );

    builder
        // One list of everything the page may call. Each area keeps its own lines under its own mark.
        .invoke_handler(tauri::generate_handler![
            // area: shell
            probe::perf_mark,
            probe::probe_reply,
            deeplink::peek_pending_deeplink,
            deeplink::ack_pending_deeplink,
            // area: settings
            commands::settings::get_settings,
            commands::settings::save_settings,
            commands::settings::set_auto_launch,
            commands::settings::get_init_error,
            commands::settings::get_config_dir,
            commands::settings::open_app_config_folder,
            commands::settings::open_external,
            commands::settings::pick_directory,
            commands::settings::copy_text_to_clipboard,
            commands::settings::set_window_theme,
            commands::settings::get_global_proxy_url,
            commands::settings::set_global_proxy_url,
            commands::settings::test_proxy_url,
            commands::settings::scan_local_proxies,
            // area: terminals
            commands::terminals::shoal_terminal_front,
            commands::terminals::shoal_terminal_answer,
            commands::terminals::shoal_terminals,
            commands::terminals::shoal_terminal_attach,
            commands::terminals::shoal_terminal_detach,
            commands::terminals::shoal_terminal_ack,
            commands::terminals::shoal_terminal_write,
            commands::terminals::shoal_terminal_resize,
            commands::terminals::shoal_terminal_take_over,
            commands::terminals::shoal_terminal_hand_back,
            commands::terminals::shoal_terminal_budget,
            commands::terminals::shoal_terminal_recording,
            commands::terminals::shoal_terminal_close,
            commands::terminals::shoal_notify,
            // area: clients
            commands::clients::get_tool_versions,
            commands::clients::probe_tool_installations,
            commands::clients::list_tool_installations,
            commands::clients::prepare_tool_uninstall,
            commands::clients::run_tool_lifecycle_action,
            commands::clients::shoal_client_status,
            commands::clients::shoal_env_keys,
            // area: sources
            commands::sources::get_providers,
            commands::sources::update_provider,
            commands::sources::delete_provider,
            commands::sources::import_from_deeplink_unified,
            commands::sources::fetch_models_for_config,
            commands::launch::open_provider_terminal_in_app,
            commands::launch::shoal_open_tool_in_app,
            commands::launch::shoal_terminal_resume,
            commands::launch::shoal_continue_outside,
            commands::launch::shoal_client_sign_in,
            // area: sessions
            commands::sessions::list_sessions,
            commands::sessions::get_session_messages,
            commands::sessions::stream_session_messages,
            commands::sessions::get_session_block_content,
            commands::sessions::get_session_image,
            commands::sessions::reveal_session_path,
            commands::sessions::delete_session,
            commands::sessions::delete_sessions,
            commands::sessions::shoal_outside_sessions,
            commands::sessions::get_pi_session_discovery,
            commands::sessions::export_session_markdown,
            // area: usage
            commands::usage::get_usage_summary,
            commands::usage::get_session_usage_summary,
            commands::usage::get_usage_summary_by_app,
            commands::usage::get_usage_trends,
            commands::usage::get_usage_first_date,
            commands::usage::get_provider_stats,
            commands::usage::get_model_stats,
            commands::usage::get_request_logs,
            commands::usage::get_request_detail,
            commands::usage::get_model_pricing,
            commands::usage::update_model_pricing,
            commands::usage::update_model_pricing_batch,
            commands::usage::delete_model_pricing,
            commands::usage::get_models_dev_sync_config,
            commands::usage::save_models_dev_sync_config,
            commands::usage::record_models_dev_sync_result,
            commands::usage::sync_session_usage,
            commands::usage::rebuild_codex_usage,
            commands::usage::get_session_usage_last_sync,
            // area: quota
            commands::quota::get_subscription_quota,
            commands::quota::queryProviderUsage,
            commands::quota::quota_history,
            commands::quota::quota_history_import,
            // area: link
            commands::link::shoal_link,
            commands::link::shoal_workspaces,
            commands::link::shoal_agents_now,
            commands::link::shoal_open_workspace,
            commands::link::shoal_tasks,
            commands::link::shoal_spaces,
            commands::team::shoal_team_files,
            commands::team::shoal_team_file_save,
            commands::team::shoal_team_file_forget,
            commands::team::shoal_team_file_show,
            team_attention::shoal_team_attention,
            team_attention::shoal_team_attention_seen,
            team_view::team_view_show,
            team_view::team_view_bounds,
            team_view::team_view_hide,
            team_view::team_view_go,
            team_view::team_view_look,
            team_view::team_view_url,
            team_view::team_view_close,
            team_view::team_view_reveal,
            commands::team::shoal_person,
            commands::team::shoal_person_sign_in,
            commands::team::shoal_person_sign_in_poll,
            commands::team::shoal_person_sign_out,
            commands::team::shoal_person_me,
            commands::team::shoal_person_approve_agents,
            commands::team::shoal_room_sessions,
            commands::team::shoal_room_map,
            commands::team::shoal_room_message,
            commands::team::shoal_room_share,
            commands::team::shoal_team_hand,
            commands::team::shoal_standby,
            commands::team::shoal_team_delivery,
            commands::team::shoal_set_team_delivery,
            commands::team::shoal_team_prefs,
            commands::team::shoal_set_team_prefs,
            commands::link::shoal_task,
            commands::link::shoal_job_folder,
            commands::link::shoal_start_job,
            commands::link::shoal_launch_in_app,
            commands::link::shoal_task_progress,
            commands::link::shoal_channels,
            commands::link::shoal_channel_waiting,
            commands::link::shoal_report_log,
            commands::link::shoal_report_now,
            commands::link::shoal_kit_status,
            commands::link::shoal_kit_login,
            commands::link::shoal_kit_add,
            commands::link::shoal_kit_add_cancel,
            commands::link::shoal_kit_link,
            commands::link::shoal_kit_switch_in_terminal,
            commands::link::shoal_kit_unlink,
            commands::link::shoal_kit_update,
            commands::link::shoal_kit_doctor,
            commands::link::shoal_open_url,
            pickup::shoal_pickups,
            // area: story
            commands::story::shoal_said,
            commands::story::shoal_task_said,
            commands::story::shoal_pull_review,
            commands::story::shoal_receipt,
            // area: features
            commands::setup::shoal_node_offer,
            commands::setup::shoal_node_newer,
            commands::setup::shoal_node_fetch,
            commands::setup::shoal_node_fetch_stop,
            // area: mas
            commands::mas::local_mas_forge,
            commands::mas::local_mas_projects,
            commands::mas::local_mas_create,
            commands::mas::local_mas_add_route,
            commands::mas::local_mas_judge,
            commands::mas::local_mas_routes,
            commands::mas::local_mas_plan,
            commands::mas::local_mas_switch,
            commands::mas::local_mas_run,
            commands::mas::local_mas_start,
            commands::mas::local_mas_confirm_check,
            commands::shift::shift_now,
            commands::shift::shift_past,
            commands::shift::shift_start,
            commands::shift::shift_confirm,
            commands::shift::shift_pause,
            commands::shift::shift_resume,
            commands::shift::shift_end,
            commands::shift::shift_say,
            commands::shift::shift_wake,
            commands::shift::shift_take_back,
            commands::shift::shift_tray,
            commands::shift::shift_card_save,
            // area: tray
            commands::tray::update_tray_menu,
            commands::tray::take_tray_navigation,
            commands::tray::tray_panel_state,
            commands::tray::tray_panel_placement,
            commands::tray::tray_panel_layout,
            commands::tray::tray_panel_hide,
            commands::tray::tray_panel_action,
        ])
        .setup(setup)
        .build(tauri::generate_context!())
        .expect("the app could not start")
        .run(lifecycle::on_run_event);
}

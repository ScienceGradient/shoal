// No console window beside the app on Windows
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    // The same executable is the terminals' session host when asked to be (macOS and Linux)
    if let Some(code) = shoal_workbench_lib::session_host_exit_code() {
        std::process::exit(code);
    }
    shoal_workbench_lib::run();
}

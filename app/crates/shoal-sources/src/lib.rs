//! Model sources (a key and an address, or the client's own sign-in) and how one launch of a client is put on a source without touching the client's own files

pub mod card;
pub mod claude;
pub mod codex_catalog;
pub mod codex_project;
pub mod codex_terminal;
pub mod launch;
pub mod live;
pub mod model_fetch;
pub mod node;
pub mod repair;
pub mod trust;

pub use card::{
    add_source, delete_source, list_sources, own_source_id, rename_source, source, AddSource, Kind,
    Provider,
};

#[cfg(test)]
pub(crate) mod testing {
    use std::path::PathBuf;

    /// A home of the test's own for as long as it lives: every path of the app and of the clients is under it.
    /// A test that holds one runs `#[serial]`.
    pub struct TestHome {
        pub dir: tempfile::TempDir,
        saved: Option<std::ffi::OsString>,
    }

    impl TestHome {
        pub fn new() -> Self {
            let dir = tempfile::tempdir().unwrap();
            let saved = std::env::var_os("SHOAL_WORKBENCH_TEST_HOME");
            std::env::set_var("SHOAL_WORKBENCH_TEST_HOME", dir.path());
            shoal_base::settings::reload_settings().unwrap();
            Self { dir, saved }
        }

        /// The home as the system names it (a temporary folder is often reached through a link), as the app names
        /// folders: without the `\\?\` Windows puts before a resolved path.
        pub fn path(&self) -> PathBuf {
            shoal_core::real_path(self.dir.path())
        }
    }

    impl Drop for TestHome {
        fn drop(&mut self) {
            match self.saved.take() {
                Some(value) => std::env::set_var("SHOAL_WORKBENCH_TEST_HOME", value),
                None => std::env::remove_var("SHOAL_WORKBENCH_TEST_HOME"),
            }
        }
    }
}

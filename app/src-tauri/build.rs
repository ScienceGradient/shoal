fn main() {
    tauri_build::build();

    // Windows: the test executables get the manifest that asks for Common Controls 6, as the app's own executable
    // gets it from tauri-build. Without it Windows loads the older Common Controls, whose DLL lacks a function the
    // app imports (`TaskDialogIndirect`), and a test executable ends as it starts with STATUS_ENTRYPOINT_NOT_FOUND.
    // The linker makes no manifest for the app's executable, which already has tauri-build's.
    let var = |name: &str| std::env::var(name).unwrap_or_default();
    if var("CARGO_CFG_TARGET_OS") == "windows" && var("CARGO_CFG_TARGET_ENV") == "msvc" {
        let manifest =
            std::path::Path::new(&var("CARGO_MANIFEST_DIR")).join("common-controls.manifest");
        println!("cargo:rerun-if-changed={}", manifest.display());
        println!("cargo:rustc-link-arg=/MANIFEST:EMBED");
        println!("cargo:rustc-link-arg=/MANIFESTINPUT:{}", manifest.display());
        println!("cargo:rustc-link-arg-bins=/MANIFEST:NO");
    }
}

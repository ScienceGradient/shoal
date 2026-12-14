//! The Sessions page and the reader. Reading a client's sessions blocks, so every command runs off the main thread.

use shoal_sessions::commands as sessions;
use shoal_sessions::content::BlockContent;
use shoal_sessions::model::{ContentRef, ImageRef, TranscriptChunk};
use shoal_sessions::outside::OutsideSession;
use shoal_sessions::{DeleteSessionOutcome, DeleteSessionRequest, SessionMessage, SessionMeta};
use tauri::ipc::{Channel, Response};
use tauri_plugin_dialog::{DialogExt, FilePath};

#[tauri::command]
pub async fn list_sessions() -> Result<Vec<SessionMeta>, String> {
    tauri::async_runtime::spawn_blocking(sessions::list_sessions)
        .await
        .map_err(|e| format!("Failed to scan sessions: {e}"))
}

#[tauri::command]
pub async fn get_session_messages(
    provider_id: String,
    source_path: String,
) -> Result<Vec<SessionMessage>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        sessions::get_session_messages(&provider_id, &source_path)
    })
    .await
    .map_err(|e| format!("Failed to load session messages: {e}"))?
}

#[tauri::command]
pub async fn stream_session_messages(
    provider_id: String,
    source_path: String,
    on_chunk: Channel<TranscriptChunk>,
) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        sessions::stream_session_messages(&provider_id, &source_path, |chunk| on_chunk.send(chunk))
    })
    .await
    .map_err(|e| format!("Failed to stream session messages: {e}"))?
}

#[tauri::command]
pub async fn get_session_block_content(
    provider_id: String,
    source_path: String,
    content_ref: ContentRef,
    offset: Option<u32>,
    limit: Option<u32>,
) -> Result<BlockContent, String> {
    tauri::async_runtime::spawn_blocking(move || {
        sessions::get_session_block_content(&provider_id, &source_path, &content_ref, offset, limit)
    })
    .await
    .map_err(|e| format!("Failed to load block content: {e}"))?
}

/// The image's raw bytes; the page makes a Blob of them.
#[tauri::command]
pub async fn get_session_image(
    provider_id: String,
    source_path: String,
    image: ImageRef,
) -> Result<Response, String> {
    tauri::async_runtime::spawn_blocking(move || {
        sessions::get_session_image(&provider_id, &source_path, &image).map(Response::new)
    })
    .await
    .map_err(|e| format!("Failed to load session image: {e}"))?
}

/// Shows a file or folder that exists in the file manager. Nothing is opened.
#[tauri::command]
pub async fn reveal_session_path(path: String) -> Result<bool, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let path = sessions::reveal_session_path(&path)?;
        tauri_plugin_opener::reveal_item_in_dir(&path)
            .map_err(|_| "无法在文件管理器中显示该路径".to_string())?;
        Ok(true)
    })
    .await
    .map_err(|e| format!("Failed to reveal path: {e}"))?
}

#[tauri::command]
pub async fn delete_session(
    provider_id: String,
    session_id: String,
    source_path: String,
) -> Result<bool, String> {
    tauri::async_runtime::spawn_blocking(move || {
        sessions::delete_session(&provider_id, &session_id, &source_path)
    })
    .await
    .map_err(|e| format!("Failed to delete session: {e}"))?
}

#[tauri::command]
pub async fn delete_sessions(
    items: Vec<DeleteSessionRequest>,
) -> Result<Vec<DeleteSessionOutcome>, String> {
    tauri::async_runtime::spawn_blocking(move || sessions::delete_sessions(&items))
        .await
        .map_err(|e| format!("Failed to delete sessions: {e}"))
}

#[tauri::command]
pub async fn shoal_outside_sessions() -> Result<Vec<OutsideSession>, String> {
    tauri::async_runtime::spawn_blocking(sessions::shoal_outside_sessions)
        .await
        .map_err(|e| e.to_string())
}

/// Where Pi keeps its sessions, as far as they can be listed (the Sessions page says when a project folder is needed).
#[tauri::command]
pub async fn get_pi_session_discovery(
) -> Result<shoal_sessions::providers::pi::PiSessionDiscovery, String> {
    tauri::async_runtime::spawn_blocking(shoal_sessions::providers::pi::session_discovery)
        .await
        .map_err(|e| e.to_string())
}

/// Saves a session as a Markdown file where the person chooses in a save dialog: the page names the file but never
/// the folder. Returns the path saved to, or `None` when the dialog was cancelled.
#[tauri::command]
pub async fn export_session_markdown<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    default_name: String,
    content: String,
) -> Result<Option<String>, String> {
    let picked = tauri::async_runtime::spawn_blocking(move || {
        app.dialog()
            .file()
            .add_filter("Markdown", &["md"])
            .set_file_name(&default_name)
            .blocking_save_file()
    })
    .await
    .map_err(|e| format!("打开保存对话框失败: {e}"))?;
    save_export(picked, &content)
}

fn save_export(picked: Option<FilePath>, content: &str) -> Result<Option<String>, String> {
    let Some(picked) = picked else {
        return Ok(None);
    };
    let path = picked
        .into_path()
        .map_err(|e| format!("无效的保存路径: {e}"))?;
    shoal_base::config::write_text_file(&path, content).map_err(|e| e.to_string())?;
    Ok(Some(path.to_string_lossy().into_owned()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_export_is_written_where_the_dialog_said_and_a_cancelled_one_nowhere() {
        assert_eq!(save_export(None, "# Title\n"), Ok(None));

        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("exports").join("session.md");
        let saved = save_export(Some(FilePath::Path(path.clone())), "# Title\n");
        assert_eq!(saved, Ok(Some(path.to_string_lossy().into_owned())));
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "# Title\n");
    }
}

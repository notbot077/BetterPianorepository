// The old Rust commands (ffmpeg_probe, ffmpeg_pick_path, ffmpeg_start, ffmpeg_append_frame, ffmpeg_finish,
// ffmpeg_abort, ffmpeg_audio_chunk) are NOT needed any more: ffmpeg is driven by render-server.js (Node.js).
// Only two plugins are required: shell (to start the node sidecar) and dialog (native "save as" window).
#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_shell::init())
        .plugin(tauri_plugin_dialog::init())
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}

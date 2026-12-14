#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_shell::init())
        .plugin(tauri_plugin_dialog::init())
        // jeśli masz inne pluginy, zostaw je tutaj
        .invoke_handler(tauri::generate_handler![
            // tutaj zostaw tylko swoje pozostałe komendy (bez ffmpeg_*)
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}

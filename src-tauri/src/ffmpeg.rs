use std::fs::{self, File};
use std::io::Write;
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::Mutex;

use tauri::ipc::{InvokeBody, Request};
use tauri::{AppHandle, State};
use tauri_plugin_dialog::DialogExt;

#[cfg(windows)]
use std::os::windows::process::CommandExt;

#[derive(Default)]
struct Session {
    child: Option<Child>,
    audio_file: Option<File>,
    audio_path: Option<PathBuf>,
    out_path: Option<PathBuf>,
}

#[derive(Default)]
pub struct FfmpegState {
    sess: Mutex<Session>,
}

fn ffmpeg_bin() -> PathBuf {
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            let local = dir.join(if cfg!(windows) { "ffmpeg.exe" } else { "ffmpeg" });
            if local.exists() {
                return local;
            }
        }
    }
    PathBuf::from("ffmpeg")
}

fn new_cmd() -> Command {
    let mut cmd = Command::new(ffmpeg_bin());
    #[cfg(windows)]
    cmd.creation_flags(0x0800_0000);
    cmd
}

fn log_path() -> PathBuf {
    std::env::temp_dir().join("betterpiano_ffmpeg.log")
}

fn log_tail() -> String {
    fs::read_to_string(log_path())
        .map(|s| {
            let lines: Vec<&str> = s.lines().collect();
            let start = lines.len().saturating_sub(6);
            lines[start..].join(" | ")
        })
        .unwrap_or_default()
}

fn cleanup(s: &mut Session, delete_output: bool) {
    if let Some(mut child) = s.child.take() {
        drop(child.stdin.take()); 
        let _ = child.kill();
        let _ = child.wait();
    }
    if let Some(mut f) = s.audio_file.take() {
        let _ = f.flush();
        drop(f);
    }
    if let Some(p) = s.audio_path.take() {
        if p.exists() {
            let _ = fs::remove_file(p);
        }
    }
    if delete_output {
        if let Some(p) = s.out_path.take() {
            if p.exists() {
                let _ = fs::remove_file(p);
            }
        }
    } else {
        s.out_path = None;
    }
}

#[tauri::command]
pub async fn ffmpeg_probe() -> bool {
    let status = new_cmd()
        .args([
            "-hide_banner", "-loglevel", "error",
            "-f", "lavfi", "-i", "color=c=black:s=256x256:d=0.2",
            "-c:v", "h264_nvenc", "-f", "null", "-",
        ])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status();
    matches!(status, Ok(s) if s.success())
}

#[tauri::command]
pub async fn ffmpeg_pick_path(app: AppHandle, suggested_name: String) -> Result<Option<String>, String> {
    let picked = app
        .dialog()
        .file()
        .set_file_name(&suggested_name)
        .add_filter("MP4 video", &["mp4"])
        .blocking_save_file();
    Ok(picked.and_then(|p| p.into_path().ok()).map(|p| {
        let mut p = p;
        if p.extension().is_none() {
            p.set_extension("mp4");
        }
        p.to_string_lossy().into_owned()
    }))
}

#[tauri::command]
pub async fn ffmpeg_audio_chunk(state: State<'_, FfmpegState>, request: Request<'_>) -> Result<(), String> {
    let InvokeBody::Raw(bytes) = request.body() else {
        return Err("Expected raw audio bytes".into());
    };
    let mut s = state.sess.lock().map_err(|e| e.to_string())?;
    if s.audio_file.is_none() {
        let path = std::env::temp_dir().join(format!("betterpiano_audio_{}.raw", std::process::id()));
        s.audio_file = Some(File::create(&path).map_err(|e| e.to_string())?);
        s.audio_path = Some(path);
    }
    s.audio_file.as_mut().unwrap().write_all(bytes).map_err(|e| e.to_string())
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn ffmpeg_start(
    state: State<'_, FfmpegState>,
    output_path: String,
    width: u32,
    height: u32,
    fps: u32,
    bitrate_kbps: u32,
    audio_rate: Option<u32>,
    audio_channels: Option<u32>,
) -> Result<(), String> {
    let mut s = state.sess.lock().map_err(|e| e.to_string())?;
    if let Some(mut f) = s.audio_file.take() {
        let _ = f.flush();
        drop(f); 
    }
    if let Some(mut old) = s.child.take() {
        drop(old.stdin.take());
        let _ = old.kill();
        let _ = old.wait();
    }
    s.out_path = Some(PathBuf::from(&output_path));
    let log = File::create(log_path()).map_err(|e| e.to_string())?;
    
    let size = format!("{}x{}", width, height);
    let fps_s = fps.to_string();
    let maxrate = format!("{}k", bitrate_kbps + bitrate_kbps / 2);
    let bufsize = format!("{}k", bitrate_kbps * 2);
    let bitrate = format!("{}k", bitrate_kbps);
    let gop = (fps * 2).to_string();

    let mut cmd = new_cmd();
    cmd.args([
        "-y", "-hide_banner", "-loglevel", "error",
        "-f", "rawvideo", "-pix_fmt", "rgba",
        "-s", size.as_str(), "-framerate", fps_s.as_str(),
        "-i", "-",
    ]);

    let ar_s;
    let ac_s;
    let mut has_audio = false;

    if let (Some(p), Some(r), Some(c)) = (&s.audio_path, audio_rate, audio_channels) {
        ar_s = r.to_string();
        ac_s = c.to_string();
        cmd.args(["-f", "f32le", "-ar", ar_s.as_str(), "-ac", ac_s.as_str(), "-i"]).arg(p);
        has_audio = true;
    }

    cmd.args([
        "-vf", "scale=out_color_matrix=bt709:out_range=tv,format=yuv420p",
        "-c:v", "h264_nvenc", "-preset", "p4", "-tune", "hq", "-profile:v", "high",
        "-rc", "vbr", "-b:v", bitrate.as_str(), "-maxrate", maxrate.as_str(), "-bufsize", bufsize.as_str(),
        "-g", gop.as_str(), "-bf", "2",
        "-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709", "-color_range", "tv",
    ]);

    if has_audio {
        cmd.args(["-map", "0:v:0", "-map", "1:a:0", "-c:a", "aac", "-b:a", "160k"]);
    }
    cmd.args(["-movflags", "+faststart"]).arg(&output_path);

    let child = cmd
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::from(log))
        .spawn()
        .map_err(|e| format!("Cannot start ffmpeg: {}", e))?;
        
    s.child = Some(child);
    Ok(())
}

#[tauri::command]
pub async fn ffmpeg_append_frame(state: State<'_, FfmpegState>, request: Request<'_>) -> Result<(), String> {
    let InvokeBody::Raw(bytes) = request.body() else {
        return Err("Expected raw RGBA bytes".into());
    };
    let mut s = state.sess.lock().map_err(|e| e.to_string())?;
    let child = s.child.as_mut().ok_or("FFmpeg not started")?;
    let stdin = child.stdin.as_mut().ok_or("FFmpeg stdin closed")?;
    if let Err(e) = stdin.write_all(bytes) {
        return Err(format!("FFmpeg write failed: {} ({})", e, log_tail()));
    }
    Ok(())
}

#[tauri::command]
pub async fn ffmpeg_finish(state: State<'_, FfmpegState>) -> Result<(), String> {
    let mut s = state.sess.lock().map_err(|e| e.to_string())?;
    let mut child = s.child.take().ok_or("FFmpeg not started")?;
    drop(child.stdin.take());
    match child.wait() {
        Ok(status) if status.success() => {
            cleanup(&mut s, false);
            Ok(())
        }
        Ok(status) => {
            cleanup(&mut s, true);
            Err(format!("FFmpeg exited with error status: {} ({})", status, log_tail()))
        }
        Err(e) => {
            cleanup(&mut s, true);
            Err(format!("Failed to wait for FFmpeg process: {}", e))
        }
    }
}

#[tauri::command]
pub async fn ffmpeg_abort(state: State<'_, FfmpegState>) -> Result<(), String> {
    let mut s = state.sess.lock().map_err(|e| e.to_string())?;
    cleanup(&mut s, true);
    Ok(())
}

#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod pipeline;
mod vsr;

use image::RgbaImage;
use pipeline::Source;
use std::{
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, Ordering},
        Mutex,
    },
};
use tauri::{ipc::Response, Manager};
use tauri_plugin_dialog::DialogExt;
use vsr::VsrHost;

#[derive(Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct VsrStatus {
    ready: bool,
    reason: Option<String>,
}

#[derive(Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct MediaInfo {
    width: u32,
    height: u32,
    out_width: u32,
    out_height: u32,
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct DropPoll {
    active: bool,
    paths: Vec<String>,
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct ExportArgs {
    source: Source,
    scale: u32,
    quality: i32,
    format: String,
    suffix: Option<String>,
    destination: Option<String>,
    #[serde(default = "default_jpeg_quality")]
    jpeg_quality: u8,
}

fn default_jpeg_quality() -> u8 {
    98
}

struct AppState {
    root: PathBuf,
    vsr: Mutex<Option<VsrHost>>,
    /// Set once VSR has failed to initialise; avoids retrying on every frame.
    disabled: AtomicBool,
    drop_active: AtomicBool,
    pending_drops: Mutex<Vec<PathBuf>>,
}

fn root_dir(app: &tauri::AppHandle) -> PathBuf {
    let cwd = std::env::current_dir().unwrap_or_default();
    if cwd.join("rtx_vsr_host.dll").is_file() {
        cwd
    } else {
        app.path().resource_dir().unwrap_or(cwd)
    }
}

// Runs one VSR upscale, reusing the process-wide session.
//
// On failure the session is destroyed so the next call rebuilds it from
// scratch - a single bad inference must not poison every later frame.
fn run_vsr(
    state: &AppState,
    image: &RgbaImage,
    scale: u32,
    quality: i32,
) -> Result<RgbaImage, String> {
    let (tw, th) = pipeline::output_size(image.width(), image.height(), scale);
    if state.disabled.load(Ordering::Acquire) {
        return Err("RTX VSR 当前不可用，无法处理。".into());
    }
    let mut slot = state.vsr.lock().unwrap_or_else(|e| e.into_inner());
    if slot.is_none() {
        match unsafe { VsrHost::open(&state.root) } {
            Ok(host) => *slot = Some(host),
            Err(error) => {
                state.disabled.store(true, Ordering::Release);
                return Err(error);
            }
        }
    }
    let result = slot.as_ref().and_then(|host| unsafe {
        host.upscale(image.as_raw(), image.width(), image.height(), tw, th, quality)
    });
    match result {
        Some(bytes) => RgbaImage::from_raw(tw, th, bytes).ok_or("VSR 返回了无效图像".into()),
        None => {
            drop(slot.take());
            Err(format!(
                "RTX VSR 放大失败（{}×{} → {}×{}，质量 {}）；详见 vsr_run.log。",
                image.width(),
                image.height(),
                tw,
                th,
                quality.clamp(0, 4)
            ))
        }
    }
}

#[tauri::command]
fn vsr_probe(state: tauri::State<'_, AppState>) -> VsrStatus {
    if state.disabled.load(Ordering::Acquire) {
        return VsrStatus {
            ready: false,
            reason: Some("VSR 初始化已失败，请重启应用后重试。".into()),
        };
    }
    let mut slot = state.vsr.lock().unwrap_or_else(|e| e.into_inner());
    if slot.is_none() {
        match unsafe { VsrHost::open(&state.root) } {
            Ok(host) => *slot = Some(host),
            Err(error) => {
                state.disabled.store(true, Ordering::Release);
                return VsrStatus {
                    ready: false,
                    reason: Some(error),
                };
            }
        }
    }
    VsrStatus {
        ready: true,
        reason: None,
    }
}

#[tauri::command]
fn media_info(path: String, scale: u32) -> Result<MediaInfo, String> {
    let (width, height) =
        image::image_dimensions(Path::new(&path)).map_err(|e| format!("无法读取图片: {e}"))?;
    let (out_width, out_height) = pipeline::output_size(width, height, scale);
    Ok(MediaInfo {
        width,
        height,
        out_width,
        out_height,
    })
}

/// The compare-view reference frame: source pixels enlarged with no filtering.
#[tauri::command]
fn preview_original(source: Source, scale: u32) -> Result<Response, String> {
    let image = source.decode()?;
    let (w, h) = pipeline::output_size(image.width(), image.height(), scale);
    let frame = pipeline::compare_original(&image, w, h);
    Ok(Response::new(pipeline::encode_png(&frame)?))
}

/// The real VSR result at full output size - what export will actually write.
#[tauri::command]
fn preview_vsr(
    state: tauri::State<'_, AppState>,
    source: Source,
    scale: u32,
    quality: i32,
) -> Result<Response, String> {
    let image = source.decode()?;
    let rendered = run_vsr(&state, &image, scale, quality)?;
    Ok(Response::new(pipeline::encode_png(&rendered)?))
}

#[tauri::command]
fn export(state: tauri::State<'_, AppState>, args: ExportArgs) -> Result<String, String> {
    let image = args.source.decode()?;
    let rendered = run_vsr(&state, &image, args.scale, args.quality)?;

    let png = args.format != "jpg";
    let ext = if png { "png" } else { "jpg" };
    let (bytes, mime) = if png {
        (pipeline::encode_png(&rendered)?, "image/png")
    } else {
        (
            pipeline::encode_jpeg(&rendered, args.jpeg_quality)?,
            "image/jpeg",
        )
    };
    let _ = mime;

    let destination = match (&args.destination, &args.source) {
        (Some(dest), _) => PathBuf::from(dest),
        // A file has an obvious home: right next to the original.
        (None, Source::Path { path }) => {
            pipeline::output_path(Path::new(path), args.suffix.as_deref().unwrap_or(""), ext)
        }
        // Pasted pixels have no location, so the caller must ask first.
        (None, Source::Data { .. }) => return Err("请先选择保存位置。".into()),
    };

    if let Some(parent) = destination.parent() {
        std::fs::create_dir_all(parent).map_err(|e| format!("无法创建目录: {e}"))?;
    }
    std::fs::write(&destination, bytes).map_err(|e| format!("写入失败: {e}"))?;
    Ok(destination.to_string_lossy().into_owned())
}

// File dialogs are callback-based and hand back a `FilePath`, so we bridge them
// onto a channel to keep the command synchronous from the frontend's view.
#[tauri::command]
async fn choose_image(app: tauri::AppHandle) -> Option<String> {
    let (tx, rx) = std::sync::mpsc::channel::<Option<PathBuf>>();
    app.dialog()
        .file()
        .add_filter("图片", &["png", "jpg", "jpeg", "webp", "bmp", "tif", "tiff"])
        .pick_file(move |path| {
            let _ = tx.send(path.and_then(|p| p.into_path().ok()));
        });
    rx.recv()
        .ok()
        .flatten()
        .map(|p| p.to_string_lossy().into_owned())
}

#[tauri::command]
async fn choose_destination(app: tauri::AppHandle, default_name: String) -> Option<String> {
    let (tx, rx) = std::sync::mpsc::channel::<Option<PathBuf>>();
    app.dialog()
        .file()
        .set_file_name(default_name)
        .save_file(move |path| {
            let _ = tx.send(path.and_then(|p| p.into_path().ok()));
        });
    rx.recv()
        .ok()
        .flatten()
        .map(|p| p.to_string_lossy().into_owned())
}

#[tauri::command]
fn poll_drop(state: tauri::State<'_, AppState>) -> DropPoll {
    let mut pending = state.pending_drops.lock().unwrap_or_else(|e| e.into_inner());
    let paths = pending
        .drain(..)
        .map(|p| p.to_string_lossy().into_owned())
        .collect();
    DropPoll {
        active: state.drop_active.load(Ordering::Acquire),
        paths,
    }
}

/// Headless check: load the host, run one 2x upscale, report the outcome.
///
/// The release build runs with `windows_subsystem = "windows"`, so stdout goes
/// nowhere - the report is written to `selftest.log` next to the exe as well.
fn selftest() {
    use std::fmt::Write;

    let root = std::env::current_dir().expect("无法确定工作目录");
    let mut log = String::new();
    let say = |log: &mut String, line: String| {
        let _ = writeln!(log, "{line}");
    };

    say(&mut log, format!("[selftest] 工作目录: {}", root.display()));

    let (sw, sh) = (320u32, 180u32);
    let mut image = RgbaImage::new(sw, sh);
    for (x, y, pixel) in image.enumerate_pixels_mut() {
        *pixel = image::Rgba([
            (x % 256) as u8,
            (y % 256) as u8,
            if (x / 16 + y / 16) % 2 == 0 { 60 } else { 200 },
            255,
        ]);
    }

    let host = match unsafe { VsrHost::open(&root) } {
        Ok(host) => host,
        Err(error) => {
            say(&mut log, format!("SELFTEST_FAIL init: {error}"));
            say(&mut log, format!("[selftest] 详见 {}", root.join("vsr_run.log").display()));
            let _ = std::fs::write(root.join("selftest.log"), &log);
            print!("{log}");
            return;
        }
    };
    say(&mut log, "[selftest] VSR 会话已建立".into());

    let (dw, dh) = (sw * 2, sh * 2);
    match unsafe { host.upscale(image.as_raw(), sw, sh, dw, dh, 4) } {
        Some(bytes) => {
            let mean =
                bytes.iter().map(|&b| f64::from(b)).sum::<f64>() / bytes.len().max(1) as f64;
            let min = bytes.iter().min().copied().unwrap_or(0);
            let max = bytes.iter().max().copied().unwrap_or(0);
            say(
                &mut log,
                format!(
                    "SELFTEST_OK {sw}x{sh} -> {dw}x{dh}  mean={mean:.1} min={min} max={max}"
                ),
            );
        }
        None => {
            say(&mut log, "SELFTEST_FAIL upscale: vsr_upscale 返回 0".into());
            say(&mut log, format!("[selftest] 详见 {}", root.join("vsr_run.log").display()));
        }
    }
    let _ = std::fs::write(root.join("selftest.log"), &log);
    print!("{log}");
}

fn main() {
    if std::env::args().any(|arg| arg == "--selftest") {
        selftest();
        return;
    }

    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .on_window_event(|window, event| {
            let Some(state) = window.try_state::<AppState>() else {
                return;
            };
            match event {
                tauri::WindowEvent::DragDrop(tauri::DragDropEvent::Enter { .. })
                | tauri::WindowEvent::DragDrop(tauri::DragDropEvent::Over { .. }) => {
                    state.drop_active.store(true, Ordering::Release);
                }
                tauri::WindowEvent::DragDrop(tauri::DragDropEvent::Leave) => {
                    state.drop_active.store(false, Ordering::Release);
                }
                tauri::WindowEvent::DragDrop(tauri::DragDropEvent::Drop { paths, .. }) => {
                    state.drop_active.store(false, Ordering::Release);
                    let mut pending =
                        state.pending_drops.lock().unwrap_or_else(|e| e.into_inner());
                    pending.extend(paths.iter().cloned());
                }
                _ => {}
            }
        })
        .setup(|app| {
            app.manage(AppState {
                root: root_dir(&app.handle()),
                vsr: Mutex::new(None),
                disabled: AtomicBool::new(false),
                drop_active: AtomicBool::new(false),
                pending_drops: Mutex::new(Vec::new()),
            });
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            vsr_probe,
            media_info,
            preview_original,
            preview_vsr,
            export,
            choose_image,
            choose_destination,
            poll_drop
        ])
        .run(tauri::generate_context!())
        .expect("Tauri 应用启动失败");
}

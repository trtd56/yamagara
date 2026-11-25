pub mod keychain;
use std::io::{Read, Write};
use std::net::TcpStream;
use std::process::{Child, Command};
use std::sync::{atomic::{AtomicBool, Ordering}, Mutex};
use std::time::{Duration, Instant};
use tauri::menu::{Menu, MenuItem};
use tauri::tray::TrayIconBuilder;
use tauri::{Manager, RunEvent, WebviewUrl, WebviewWindowBuilder, WindowEvent};

/// リリースビルドでは Node サーバー(server/src)をこのアプリが起動する。
/// dev では `pnpm dev`(beforeDevCommand) が起動するので何もしない。
struct Server {
    child: Mutex<Option<Child>>,
    stop: AtomicBool,
}

const PROJECT_ROOT: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/..");
const SERVER_ADDR: &str = "127.0.0.1:8787";
const SERVER_COLLISION_WAIT: Duration = Duration::from_secs(15);

#[cfg(test)]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum PortState {
    Free,
    ExistingServer,
    OtherProcess,
}

#[cfg(test)]
fn should_spawn(state: PortState) -> bool {
    matches!(state, PortState::Free)
}

fn existing_yamagara_server() -> bool {
    let Ok(mut stream) = TcpStream::connect_timeout(&SERVER_ADDR.parse().unwrap(), Duration::from_millis(300)) else {
        return false;
    };
    let _ = stream.set_read_timeout(Some(Duration::from_millis(300)));
    let _ = stream.write_all(b"GET /api/detect HTTP/1.0\r\nHost: localhost\r\n\r\n");
    let mut body = String::new();
    stream.read_to_string(&mut body).is_ok() && body.contains("\"mode\"")
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum RuntimeProbe {
    Idle,
    Active,
    Unavailable,
}

fn recovery_allowed(probe: RuntimeProbe, last_known_idle: bool, child_running: bool, app_stopping: bool, consecutive_failures: u8) -> bool {
    !app_stopping && last_known_idle && !child_running && probe == RuntimeProbe::Unavailable && consecutive_failures >= 3
}

fn probe_runtime() -> RuntimeProbe {
    let Ok(mut stream) = TcpStream::connect_timeout(&SERVER_ADDR.parse().unwrap(), Duration::from_millis(300)) else {
        return RuntimeProbe::Unavailable;
    };
    let _ = stream.set_read_timeout(Some(Duration::from_millis(300)));
    let _ = stream.write_all(b"GET /api/meetings HTTP/1.0\r\nHost: localhost\r\n\r\n");
    let mut body = String::new();
    if stream.read_to_string(&mut body).is_err() || !body.contains("200 OK") {
        return RuntimeProbe::Unavailable;
    }
    if body.contains("\"status\":\"recording\"") || body.contains("\"status\":\"processing\"") {
        RuntimeProbe::Active
    } else {
        RuntimeProbe::Idle
    }
}

/// .app の Resources/runtime に同梱物があれば (runtime, データフォルダ) を返す（scripts/package-mac.sh で作る）
fn bundled_runtime() -> Option<(std::path::PathBuf, std::path::PathBuf)> {
    let exe = std::env::current_exe().ok()?;
    let rt = exe.parent()?.parent()?.join("Resources/runtime");
    if !rt.join("node").exists() || !rt.join("server/index.mjs").exists() {
        return None;
    }
    let home = std::env::var("HOME").ok()?;
    Some((rt, std::path::PathBuf::from(home).join("Library/Application Support/yamagara")))
}

fn spawn_server() -> Option<Child> {
    if TcpStream::connect(SERVER_ADDR).is_ok() {
        if existing_yamagara_server() {
            return None; // 既存のYamagaraサーバーはそのまま使う
        }
        // 起動競合で別のNodeが終了するケースを待つ。ただし別プロセスは奪わない。
        let deadline = Instant::now() + SERVER_COLLISION_WAIT;
        while Instant::now() < deadline && TcpStream::connect(SERVER_ADDR).is_ok() {
            std::thread::sleep(Duration::from_millis(200));
        }
        if TcpStream::connect(SERVER_ADDR).is_ok() {
            eprintln!("[yamagara] 8787 is occupied; keeping the existing process and not spawning a duplicate");
            return None;
        }
    }
    // GUIアプリはシェルのPATHを引き継がないため、Homebrew を明示
    let path = format!("/opt/homebrew/bin:/usr/local/bin:{}", std::env::var("PATH").unwrap_or_default());
    let mut cmd = match bundled_runtime() {
        // 配布アプリ：.app に同梱した Node とサーバーを使い、データはユーザーのフォルダに置く
        Some((rt, data)) => {
            let _ = std::fs::create_dir_all(&data);
            let mut c = Command::new(rt.join("node"));
            c.arg("server/index.mjs")
                .current_dir(&rt)
                .env("DATA_DIR", data.join("data"))
                .env("YAMAGARA_ENV_FILE", data.join(".env"))
                .env("WEB_DIST", "web/dist")
                .env("STT_BIN", rt.join("native/bin/speechtx"))
                .env("AUDIOCAP_BIN", rt.join("native/bin/audiocap"))
                .env("DIARIZE_BIN", rt.join("native/bin/diarize"))
                // 手元の LLM は同梱の llama.cpp。GGUF はデータフォルダに初回に取る
                .env("LLAMA_SERVER_BIN", rt.join("llama/llama-server"))
                .env("LLAMA_MODELS_DIR", data.join("models"));
            c
        }
        // 手元ビルド：これまでどおりソースのフォルダで tsx から起動する
        None => {
            let mut c = Command::new("/opt/homebrew/bin/node");
            c.args(["--import", "tsx", "server/src/index.ts"]).current_dir(PROJECT_ROOT);
            c
        }
    };
    let child = cmd
        .env("PATH", path)
        // キーチェーンの出し入れはこの実行ファイルに任せる（キーを引数に載せないため）
        .env("YAMAGARA_KEYCHAIN_HELPER", std::env::current_exe().map(|p| p.display().to_string()).unwrap_or_default())
        .spawn()
        .ok();
    if child.is_none() {
        eprintln!("[yamagara] failed to spawn the local Node server");
        return None;
    }
    let deadline = Instant::now() + Duration::from_secs(15);
    while Instant::now() < deadline && TcpStream::connect(SERVER_ADDR).is_err() {
        std::thread::sleep(Duration::from_millis(200));
    }
    child
}

#[cfg(test)]
mod tests {
    use super::{recovery_allowed, should_spawn, PortState, RuntimeProbe};

    #[test]
    fn free_port_spawns() {
        assert!(should_spawn(PortState::Free));
    }

    #[test]
    fn existing_server_and_other_process_are_never_taken_over() {
        assert!(!should_spawn(PortState::ExistingServer));
        assert!(!should_spawn(PortState::OtherProcess));
    }

    #[test]
    fn recovery_requires_confirmed_idle_and_three_failures() {
        assert!(!recovery_allowed(RuntimeProbe::Unavailable, true, false, false, 2));
        assert!(recovery_allowed(RuntimeProbe::Unavailable, true, false, false, 3));
        assert!(!recovery_allowed(RuntimeProbe::Unavailable, false, false, false, 3));
        assert!(!recovery_allowed(RuntimeProbe::Active, true, false, false, 3));
        assert!(!recovery_allowed(RuntimeProbe::Unavailable, true, true, false, 3));
        assert!(!recovery_allowed(RuntimeProbe::Unavailable, true, false, true, 3));
    }
}

fn monitor_server(app: tauri::AppHandle) {
    std::thread::spawn(move || {
        let mut last_known_idle = false;
        let mut consecutive_failures = 0u8;
        loop {
            std::thread::sleep(Duration::from_secs(2));
            let state = app.state::<Server>();
            if state.stop.load(Ordering::Relaxed) {
                break;
            }
            match probe_runtime() {
                RuntimeProbe::Idle => {
                    last_known_idle = true;
                    consecutive_failures = 0;
                }
                RuntimeProbe::Active => {
                    last_known_idle = false;
                    consecutive_failures = 0;
                }
                RuntimeProbe::Unavailable => {
                    consecutive_failures = consecutive_failures.saturating_add(1);
                    let child_running = state.child.lock().ok().and_then(|mut child| child.as_mut().map(|c| c.try_wait().ok().flatten().is_none())).unwrap_or(false);
                    if recovery_allowed(RuntimeProbe::Unavailable, last_known_idle, child_running, state.stop.load(Ordering::Relaxed), consecutive_failures) {
                        if let Some(child) = spawn_server() {
                            if let Ok(mut slot) = state.child.lock() {
                                *slot = Some(child);
                            }
                        } else {
                            eprintln!("[yamagara] server unavailable; recovery was not started because port ownership is unknown");
                        }
                        last_known_idle = false;
                        consecutive_failures = 0;
                    }
                }
            }
        }
    });
}

/// 会議検知(pending)が立ったらウィンドウを前面に出す
fn watch_detection(app: tauri::AppHandle) {
    std::thread::spawn(move || {
        let mut was_pending = false;
        loop {
            std::thread::sleep(Duration::from_secs(2));
            let Ok(mut s) = TcpStream::connect(SERVER_ADDR) else { continue };
            let _ = s.set_read_timeout(Some(Duration::from_secs(2)));
            let _ = s.write_all(b"GET /api/detect HTTP/1.0\r\nHost: localhost\r\n\r\n");
            let mut body = String::new();
            let _ = s.read_to_string(&mut body);
            let pending = body.contains("\"pending\":{");
            if pending && !was_pending {
                show_main(&app);
            }
            was_pending = pending;
        }
    });
}

fn show_main(app: &tauri::AppHandle) {
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.show();
        let _ = w.set_focus();
    }
}

/// サーバーが積んだ通知を取って、アプリの通知として出す。
/// アプリから出すので、通知のアイコンは Yamagara のものになる。取りに来ている間だけサーバーは積む（来ていなければ osascript）
fn watch_notifications(app: tauri::AppHandle) {
    use tauri_plugin_notification::NotificationExt;
    std::thread::spawn(move || {
        let _ = app.notification().request_permission();
        loop {
            std::thread::sleep(Duration::from_secs(2));
            let Ok(mut s) = TcpStream::connect_timeout(&SERVER_ADDR.parse().unwrap(), Duration::from_millis(300)) else { continue };
            let _ = s.set_read_timeout(Some(Duration::from_secs(2)));
            let _ = s.write_all(b"GET /api/notifications/take HTTP/1.0\r\nHost: localhost\r\n\r\n");
            let mut resp = String::new();
            let _ = s.read_to_string(&mut resp);
            let Some(body) = resp.split("\r\n\r\n").nth(1) else { continue };
            let Ok(v) = serde_json::from_str::<serde_json::Value>(body) else { continue };
            for it in v["items"].as_array().into_iter().flatten() {
                let title = it["title"].as_str().unwrap_or("Yamagara");
                let text = it["body"].as_str().unwrap_or("");
                let _ = app.notification().builder().title(title).body(text).show();
            }
        }
    });
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_notification::init())
        .setup(|app| {
            let child = if cfg!(debug_assertions) { None } else { spawn_server() };
            app.manage(Server { child: Mutex::new(child), stop: AtomicBool::new(false) });

            WebviewWindowBuilder::new(app, "main", WebviewUrl::App("/".into()))
                .title("Yamagara")
                .inner_size(1280.0, 820.0)
                .build()?;

            // メニューバー常駐
            let show = MenuItem::with_id(app, "show", "ウィンドウを表示", true, None::<&str>)?;
            let quit = MenuItem::with_id(app, "quit", "終了", true, None::<&str>)?;
            TrayIconBuilder::new()
                .icon(app.default_window_icon().unwrap().clone())
                .tooltip("Yamagara")
                .menu(&Menu::with_items(app, &[&show, &quit])?)
                .on_menu_event(|app, e| match e.id.as_ref() {
                    "show" => show_main(app),
                    "quit" => app.exit(0),
                    _ => {}
                })
                .build(app)?;
            watch_detection(app.handle().clone());
            watch_notifications(app.handle().clone());
            monitor_server(app.handle().clone());
            Ok(())
        })
        // ウィンドウを閉じても録音を続けられるよう、隠すだけにする
        .on_window_event(|w, e| {
            if let WindowEvent::CloseRequested { api, .. } = e {
                let _ = w.hide();
                api.prevent_close();
            }
        })
        .build(tauri::generate_context!())
        .expect("error while building tauri application")
        .run(|app, e| match e {
            RunEvent::Reopen { .. } => show_main(app),
            RunEvent::Exit => {
                let state = app.state::<Server>();
                state.stop.store(true, Ordering::Relaxed);
                let child = state.child.lock().unwrap().take();
                if let Some(mut c) = child {
                    // SIGTERM で止めて、Node が llama-server などの子プロセスを片付けられるようにする
                    let _ = Command::new("kill").args(["-TERM", &c.id().to_string()]).status();
                    let deadline = Instant::now() + Duration::from_secs(3);
                    while Instant::now() < deadline && matches!(c.try_wait(), Ok(None)) {
                        std::thread::sleep(Duration::from_millis(100));
                    }
                    let _ = c.kill();
                }
            }
            _ => {}
        });
}

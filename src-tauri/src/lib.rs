mod commands;
mod logging;
#[cfg(target_os = "macos")]
mod macos_titlebar;
mod network_policy;
mod plugins;
mod settings_git;
#[cfg(desktop)]
mod window_state;
#[cfg(target_os = "windows")]
mod windows_login;
#[cfg(target_os = "android")]
mod android_login;
#[cfg(target_os = "android")]
mod android_documents;
use tauri::Manager;

/// 启动链路留痕：不依赖 App 句柄，`main` 里也能写。
/// 白屏问题只在「窗口已显示但页面没跑起来」时出现，光看前端日志分不清是
/// 前端没执行、还是后端卡在 setup 里没让事件循环转起来 —— 两段各打一行就清楚了。
pub fn trace_boot(message: &str) {
    #[cfg(target_os = "windows")]
    if let Ok(base) = std::env::var("APPDATA") {
        let dir = std::path::Path::new(&base).join("com.hghub.player");
        let _ = logging::append_debug(&dir, &format!("[boot] {message}"));
    }
    #[cfg(not(target_os = "windows"))]
    let _ = message;
}

/// 进程级兜底：WebView2 初始化本身卡住时（窗口已经出来、里面一片空白，
/// 退出重开就好），页面级的看门狗根本没机会启动 —— 因为用户 setup 还没跑。
/// 这里从 `main` 就挂一个线程：12 秒还没等到前端 `app_boot`，就拉起一个新进程
/// 接管，当前进程退出。只重试一次（子进程带 HGHUB_BOOT_RETRY），不会形成循环。
pub fn spawn_boot_retry() {
    std::thread::spawn(|| {
        std::thread::sleep(std::time::Duration::from_secs(12));
        if commands::booted() {
            return;
        }
        let Ok(exe) = std::env::current_exe() else {
            return;
        };
        trace_boot("12 秒仍未就绪，重启一次进程");
        let spawned = std::process::Command::new(exe)
            .env("HGHUB_BOOT_RETRY", "1")
            .spawn()
            .is_ok();
        if spawned {
            std::process::exit(0);
        }
    });
}

/// 首启兜底：换版本清完 WebView2 缓存后，偶尔会出现窗口已经显示、但页面没跑起来
/// （白屏/黑屏，退出重开就好）。前端挂载成功会调用 app_boot，这里在几秒内没等到
/// 就重载一次页面，让用户不用手动重启。
#[cfg(desktop)]
fn spawn_boot_watchdog(app: tauri::AppHandle) {
    std::thread::spawn(move || {
        for attempt in 1..=2 {
            std::thread::sleep(std::time::Duration::from_secs(6));
            if commands::booted() {
                return;
            }
            let Some(window) = app.get_webview_window("main") else {
                trace_boot("页面 6 秒内未就绪，但取不到主窗口");
                return;
            };
            trace_boot(&format!("页面 6 秒内未就绪，第 {attempt} 次自动重载"));
            let _ = window.eval("location.reload()");
        }
        if !commands::booted() {
            trace_boot("重载两次仍未就绪，需要手动重启");
        }
    });
}

/// WebView2 会把鼠标侧键（XButton1/2）当成浏览器前进/后退在内部消费掉，
/// 页面连 mouseup 都收不到 —— 关掉 AreBrowserAcceleratorKeysEnabled 也拦不住。
/// 所以这里挂一个低级鼠标钩子，在本进程窗口处于前台时把侧键转发给前端。
#[cfg(target_os = "windows")]
mod side_buttons {
    use std::sync::OnceLock;
    use tauri::{AppHandle, Emitter};
    use windows::Win32::Foundation::{LPARAM, LRESULT, WPARAM};
    use windows::Win32::UI::WindowsAndMessaging::{
        CallNextHookEx, GetForegroundWindow, GetWindowThreadProcessId, SetWindowsHookExW,
        MSLLHOOKSTRUCT, WH_MOUSE_LL, WM_XBUTTONUP,
    };

    static APP: OnceLock<AppHandle> = OnceLock::new();

    unsafe extern "system" fn hook(code: i32, wparam: WPARAM, lparam: LPARAM) -> LRESULT {
        // code < 0 时必须原样往下传，否则会拖垮整个系统的鼠标输入。
        if code >= 0 && wparam.0 as u32 == WM_XBUTTONUP {
            let info = &*(lparam.0 as *const MSLLHOOKSTRUCT);
            let mut pid = 0u32;
            GetWindowThreadProcessId(GetForegroundWindow(), Some(&mut pid));
            if pid == std::process::id() {
                if let Some(app) = APP.get() {
                    // mouseData 高 16 位：1 = XBUTTON1（后退），2 = XBUTTON2（前进）
                    let button = (info.mouseData >> 16) & 0xffff;
                    let _ = app.emit(if button == 1 { "nav:back" } else { "nav:forward" }, ());
                }
            }
        }
        CallNextHookEx(None, code, wparam, lparam)
    }

    pub fn install(app: AppHandle) {
        let _ = APP.set(app);
        // 低级钩子的回调投递到安装它的线程，主线程随后会进入消息循环。
        unsafe {
            let _ = SetWindowsHookExW(WH_MOUSE_LL, Some(hook), None, 0);
        }
    }
}
#[cfg(desktop)]
static NETWORK_BLUR_AT: std::sync::Mutex<Option<std::time::Instant>> = std::sync::Mutex::new(None);

#[cfg(desktop)]
fn note_network_blur() {
    if let Ok(mut slot) = NETWORK_BLUR_AT.lock() {
        *slot = Some(std::time::Instant::now());
    }
}

/// 切回前台且离开超过 5 秒：休眠/待机或长时间挂起后旧连接多半已失效，重建连接池避免首帧缓冲卡死。
#[cfg(desktop)]
fn evict_network_after_blur() {
    let away = NETWORK_BLUR_AT
        .lock()
        .ok()
        .and_then(|mut slot| slot.take())
        .map(|at| at.elapsed());
    if away.is_some_and(|elapsed| elapsed >= std::time::Duration::from_secs(5)) {
        hghub_hpp::evict_connections();
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let builder = tauri::Builder::default();
    /* 电脑端单实例：第二次启动不再开新窗口，而是把已有窗口唤到前台。
       HGHUB_BOOT_RETRY 是白屏兜底拉起的替换进程，必须绕过单实例锁，
       否则旧进程还占着锁、新进程会被直接退出，恢复机制就失效了。 */
    #[cfg(desktop)]
    let builder = if std::env::var_os("HGHUB_BOOT_RETRY").is_some() {
        builder
    } else {
        builder.plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            if let Some(window) = app.get_webview_window("main") {
                if std::env::var_os("HGHUB_HEADLESS").is_none() {
                    let _ = window.unminimize();
                    let _ = window.show();
                    let _ = window.set_focus();
                }
            }
        }))
    };
    #[cfg(target_os = "android")]
    let builder = builder.plugin(tauri::plugin::Builder::<tauri::Wry, ()>::new("web-login")
        .setup(|app, api| {
            let handle = api.register_android_plugin("com.hghub.player", "LoginWebViewPlugin")?;
            app.manage(android_login::AndroidLogin(handle));
            Ok(())
        }).build());
    #[cfg(target_os = "android")]
    let builder = builder.plugin(tauri::plugin::Builder::<tauri::Wry, ()>::new("plugin-documents")
        .setup(|app, api| {
            let handle = api.register_android_plugin("com.hghub.player", "PluginDocumentsPlugin")?;
            app.manage(android_documents::AndroidDocuments(handle));
            Ok(())
        }).build());
    #[cfg(target_os = "android")]
    let builder = builder.plugin(tauri::plugin::Builder::<tauri::Wry, ()>::new("native-player")
        .setup(|app, api| {
            let handle = api.register_android_plugin("com.hghub.player", "NativePlayerPlugin")?;
            app.manage(commands::NativePlayerPlugin(handle));
            Ok(())
        }).build());
    #[cfg(target_os = "android")]
    let builder = builder.plugin(tauri::plugin::Builder::<tauri::Wry, ()>::new("screen-brightness")
        .setup(|app, api| {
            let handle = api.register_android_plugin("com.hghub.player", "ScreenBrightnessPlugin")?;
            app.manage(commands::ScreenBrightnessPlugin(handle));
            Ok(())
        }).build());
    builder
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_fs::init())
        .plugin(
            tauri::plugin::Builder::<tauri::Wry, ()>::new("orientation")
                .setup(|app, api| {
                    #[cfg(target_os = "android")]
                    {
                        let handle = api.register_android_plugin("com.hghub.player", "OrientationPlugin")?;
                        app.manage(commands::OrientationPlugin(handle));
                    }
                    #[cfg(not(target_os = "android"))]
                    let _ = (app, api);
                    Ok(())
                })
                .build(),
        )
        .plugin(
            tauri_plugin_opener::Builder::new()
                .open_js_links_on_click(false)
                .build(),
        )
        .setup(|app| {
            trace_boot("setup 开始");
            /* 窗口在配置里是 visible:false / focus:false，这里按需显示。
               调试时带 HGHUB_HEADLESS=1 启动就完全不弹窗，WebView2 仍在后台渲染，
               CDP 调试与截图照常可用 —— 跑自动化不会再抢前台打断操作。 */
            #[cfg(desktop)]
            {
                let headless = std::env::var_os("HGHUB_HEADLESS").is_some();
                if let Some(window) = app.get_webview_window("main") {
                    trace_boot(&format!(
                        "headless={headless} 窗口可见={:?}",
                        window.is_visible()
                    ));
                    if !headless {
                        let _ = window.show();
                        let _ = window.set_focus();
                        trace_boot(&format!("显示窗口后可见={:?}", window.is_visible()));
                    }
                } else {
                    trace_boot("headless: 取不到主窗口");
                }
            }
            let dir = app.path().app_data_dir()?;
            std::fs::create_dir_all(&dir)?;
            network_policy::bind_security(&dir);
            hghub_hpp::proxy::bind(&dir);
            app.manage(plugins::PluginHost::new(dir.join("hpp")));
            // The WebView registers its playback capabilities before the first
            // plugin command; eager initialization would expose an incorrect env.
            #[cfg(target_os = "macos")]
            macos_titlebar::create_main_window(app)?;
            #[cfg(desktop)]
            {
                window_state::restore(app)?;
                trace_boot("setup 完成，窗口状态已恢复");
                spawn_boot_watchdog(app.handle().clone());
            }
            Ok(())
        })
        .on_window_event(|window, event| {
            #[cfg(desktop)]
            {
                window_state::on_event(window, event);
                match event {
                    tauri::WindowEvent::Focused(false) => note_network_blur(),
                    tauri::WindowEvent::Focused(true) => evict_network_after_blur(),
                    _ => {}
                }
            }
            #[cfg(mobile)]
            let _ = (window, event);
        })
        .invoke_handler(tauri::generate_handler![
            plugins::hpp_manage,
            plugins::pick_plugin_files,
            plugins::pick_plugin_directory,
            plugins::save_share_bundle,
            plugins::pick_share_bundle,
            plugins::save_text_file,
            plugins::save_binary_file,
            plugins::pick_text_file,
            settings_git::settings_git_push,
            settings_git::settings_git_pull,
            settings_git::settings_git_status,
            settings_git::settings_repo_read,
            settings_git::settings_repo_write,
            commands::app_boot,
            commands::security_set,
            commands::set_orientation,
            commands::set_screen_brightness,
            commands::get_screen_brightness,
            commands::evict_network_pool,
            commands::native_player_call,
            commands::debug_log,
            commands::open_url,
            commands::open_external_media
        ])
        .build(tauri::generate_context!())
        .expect("error while building HGhub")
        .run(|app, event| {
            #[cfg(target_os = "windows")]
            if matches!(event, tauri::RunEvent::Ready) { side_buttons::install(app.clone()); }
            #[cfg(desktop)]
            if matches!(event, tauri::RunEvent::ExitRequested { .. }) { window_state::save(app); }
            #[cfg(mobile)]
            let _ = (app, event);
        });
}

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
#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let builder = tauri::Builder::default();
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
            window_state::restore(app)?;
            Ok(())
        })
        .on_window_event(|window, event| {
            #[cfg(desktop)]
            window_state::on_event(window, event);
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
            plugins::pick_text_file,
            settings_git::settings_git_push,
            settings_git::settings_git_pull,
            settings_git::settings_git_status,
            settings_git::settings_repo_read,
            settings_git::settings_repo_write,
            commands::app_boot,
            commands::security_set,
            commands::set_orientation,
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

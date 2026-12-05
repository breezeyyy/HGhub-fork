#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

/// Vite 每次构建都会换 JS/CSS 文件名哈希。WebView2 会缓存入口页和 Code Cache，
/// 替换 exe 后首次启动可能拿到旧入口页、请求已经不存在的旧哈希 → 整页黑屏。
/// 只在检测到版本号变化时清掉本应用的 HTTP 缓存（不动 Cookie 和 localStorage）。
#[cfg(target_os = "windows")]
fn clear_stale_webview_cache() {
    let (Ok(local), Ok(roaming)) = (std::env::var("LOCALAPPDATA"), std::env::var("APPDATA")) else { return };
    let app = std::path::Path::new(&local).join("com.hghub.player");
    let stamp = std::path::Path::new(&roaming).join("com.hghub.player").join("webview-cache-version");
    let version = env!("CARGO_PKG_VERSION");
    if std::fs::read_to_string(&stamp).map(|s| s.trim() == version).unwrap_or(false) { return; }
    let root = app.join("EBWebView").join("Default");
    let mut cleared = true;
    for sub in ["Cache", "Code Cache"] {
        let path = root.join(sub);
        if path.is_dir() && std::fs::remove_dir_all(&path).is_err() { cleared = false; }
    }
    // 清失败就保留旧标记，下次启动再试（比如旧进程还占着文件）。
    if cleared { let _ = std::fs::write(&stamp, version); }
}

fn main() {
    #[cfg(target_os = "windows")]
    clear_stale_webview_cache();
    huangguo_client_lib::run()
}

#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

/// 以前这里会在版本号变化时删掉 WebView2 的 `Cache` / `Code Cache`，
/// 想避免换 exe 后还命中旧入口页（Vite 每次构建都会换 JS/CSS 的哈希文件名）。
///
/// 实测这套缓存对本应用根本没用上：跑完一轮后 `Cache` 目录里一个文件都没有，
/// `Code Cache/js` 也只有索引 —— Tauri 的资源协议响应不进 WebView2 的磁盘缓存。
/// 也就是说删它什么也没修，却引入了真问题：上一版刚退出时 msedgewebview2.exe
/// 可能还活着，新实例会接管那个正在退出的浏览器进程，而它脚下的缓存目录刚被清掉，
/// 于是「换版本后第一次打开白屏，退出重开就好」。
///
/// 现在启动时不动用户的 profile 目录，改成两级兜底：
/// 1. `spawn_boot_retry`（进程级）：12 秒还没跑起页面就重启一次进程；
/// 2. `spawn_boot_watchdog`（页面级）：窗口在、页面没跑起来就重载。
fn main() {
    huangguo_client_lib::trace_boot(&format!("进程启动 v{}", env!("CARGO_PKG_VERSION")));
    if std::env::var_os("HGHUB_BOOT_RETRY").is_some() {
        // 重试进程先等一会儿，让上一实例的 WebView2 子进程退干净 ——
        // profile 还被占着时新建 webview 会卡住，正是白屏的成因。
        std::thread::sleep(std::time::Duration::from_secs(3));
    } else {
        huangguo_client_lib::spawn_boot_retry();
    }
    huangguo_client_lib::run()
}

use serde_json::{json, Value};
use tauri::Manager;
use tauri_plugin_opener::OpenerExt;

#[cfg(target_os = "android")]
pub struct OrientationPlugin(pub tauri::plugin::PluginHandle<tauri::Wry>);

#[cfg(target_os = "android")]
#[tauri::command]
pub async fn set_orientation(landscape: bool, plugin: tauri::State<'_, OrientationPlugin>) -> Result<(), String> {
    plugin.0.run_mobile_plugin_async::<()>("setOrientation", serde_json::json!({"landscape": landscape})).await
        .map_err(|error| error.to_string())
}

#[cfg(not(target_os = "android"))]
#[tauri::command]
pub fn set_orientation(landscape: bool) -> Result<(), String> {
    let _ = landscape;
    Err("当前平台不支持原生屏幕方向切换".into())
}

#[cfg(target_os = "android")]
pub struct ScreenBrightnessPlugin(pub tauri::plugin::PluginHandle<tauri::Wry>);

#[cfg(target_os = "android")]
#[derive(serde::Deserialize)]
struct BrightnessValue {
    value: f32,
}

#[cfg(target_os = "android")]
#[tauri::command]
pub async fn set_screen_brightness(value: f32, plugin: tauri::State<'_, ScreenBrightnessPlugin>) -> Result<(), String> {
    plugin.0.run_mobile_plugin_async::<()>("setBrightness", serde_json::json!({"value": value})).await
        .map_err(|error| error.to_string())
}

#[cfg(not(target_os = "android"))]
#[tauri::command]
pub fn set_screen_brightness(value: f32) -> Result<(), String> {
    let _ = value;
    Err("当前平台不支持原生亮度调节".into())
}

#[cfg(target_os = "android")]
#[tauri::command]
pub async fn get_screen_brightness(plugin: tauri::State<'_, ScreenBrightnessPlugin>) -> Result<f32, String> {
    let result = plugin.0.run_mobile_plugin_async::<BrightnessValue>("getBrightness", serde_json::json!({})).await
        .map_err(|error| error.to_string())?;
    Ok(result.value)
}

#[cfg(not(target_os = "android"))]
#[tauri::command]
pub fn get_screen_brightness() -> Result<f32, String> {
    Err("当前平台不支持原生亮度调节".into())
}

#[cfg(target_os = "android")]
pub struct NativePlayerPlugin(pub tauri::plugin::PluginHandle<tauri::Wry>);

/// 原生播放桥：open / update / control / state / release / available 都走这里转发到安卓插件。
/// 桌面端没有原生播放器，统一返回不支持，让前端走 WebView 播放。
#[cfg(target_os = "android")]
#[tauri::command]
pub async fn native_player_call(
    action: String,
    args: serde_json::Value,
    plugin: tauri::State<'_, NativePlayerPlugin>,
) -> Result<serde_json::Value, String> {
    if !matches!(action.as_str(), "available" | "open" | "update" | "control" | "state" | "release") {
        return Err("未知的原生播放操作".into());
    }
    let result = plugin
        .0
        .run_mobile_plugin_async::<serde_json::Value>(&action, args)
        .await
        .map_err(|error| error.to_string())?;
    if action == "available" {
        return Ok(serde_json::Value::Bool(true));
    }
    Ok(result)
}

#[cfg(not(target_os = "android"))]
#[tauri::command]
pub async fn native_player_call(
    action: String,
    args: serde_json::Value,
) -> Result<serde_json::Value, String> {
    let _ = (action, args);
    Err("当前平台不支持原生播放器".into())
}

/// 清空共享 HTTP 连接池与固定 DNS（休眠唤醒 / 回前台 / 网络切换后由前端触发）。
#[tauri::command]
pub fn evict_network_pool() {
    hghub_hpp::evict_connections();
}

/// 前端挂载成功后会调一次 app_boot。Rust 侧用它判断「页面到底起没起来」，
/// 起不来时由启动看门狗兜底重载（见 lib.rs 的 spawn_boot_watchdog）。
static BOOTED: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

pub fn booted() -> bool {
    BOOTED.load(std::sync::atomic::Ordering::Relaxed)
}

#[tauri::command]
pub fn app_boot() -> Value {
    BOOTED.store(true, std::sync::atomic::Ordering::Relaxed);
    json!({"strict_security":crate::network_policy::strict_security()})
}
#[tauri::command]
pub fn security_set(strict: bool) -> Result<bool, String> {
    crate::network_policy::set_strict_security(strict)?;
    Ok(crate::network_policy::strict_security())
}
#[tauri::command]
pub fn debug_log(app: tauri::AppHandle, msg: String) -> Result<(), String> {
    crate::logging::append_debug(&app.path().app_data_dir().map_err(|e| e.to_string())?, &msg)
}
#[tauri::command]
pub fn open_url(app: tauri::AppHandle, url: String) -> Result<(), String> {
    let target = crate::network_policy::parse_target(&url)?;
    app.opener()
        .open_url(target.as_str(), None::<&str>)
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn open_external_media(app: tauri::AppHandle, url: String) -> Result<(), String> {
    hghub_hpp::model::url(&url, true, true).map_err(|e| e.message)?;
    app.opener().open_url(url, None::<&str>).map_err(|e| e.to_string())
}

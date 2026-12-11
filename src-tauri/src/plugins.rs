//! Tauri adapter; the development harness shares the exact same dispatcher.
use hghub_hpp::{PluginManager, Result};
use serde_json::Value;
use std::sync::Arc;
use tauri_plugin_dialog::DialogExt;
use tauri_plugin_fs::FsExt;

/// Document-provider access stays in the host adapter, never in a plugin API.
pub struct PickedDocuments(pub tauri::AppHandle);
impl hghub_hpp::manager::DocumentReader for PickedDocuments {
    #[cfg(target_os = "android")]
    fn resolve_relative(&self, base: &str, reference: &str) -> Result<String> {
        use tauri::Manager;
        self.0
            .state::<crate::android_documents::AndroidDocuments>()
            .resolve(base, reference)
    }
    fn read(&self, location: &str, limit: usize) -> Result<Vec<u8>> {
        use std::io::Read;
        let file: tauri_plugin_fs::FilePath = location
            .parse()
            .map_err(|_| hghub_hpp::PluginError::invalid("文件选择器返回了无效地址"))?;
        let mut bytes = Vec::new();
        let mut options = tauri_plugin_fs::OpenOptions::new();
        options.read(true);
        self.0
            .fs()
            .open(file, options)?
            .take((limit + 1) as u64)
            .read_to_end(&mut bytes)?;
        Ok(bytes)
    }
}

#[tauri::command]
pub async fn pick_plugin_directory(app: tauri::AppHandle) -> Result<Value> {
    #[cfg(target_os = "android")]
    {
        use tauri::Manager;
        Ok(serde_json::json!(
            app.state::<crate::android_documents::AndroidDocuments>()
                .pick()
                .await?
        ))
    }
    #[cfg(not(target_os = "android"))]
    {
        let _ = app;
        Err(hghub_hpp::PluginError::new(
            "UNSUPPORTED",
            "此平台请直接选择本地列表文件",
        ))
    }
}

#[tauri::command]
pub async fn pick_plugin_files(app: tauri::AppHandle) -> Result<Vec<String>> {
    tauri::async_runtime::spawn_blocking(move || {
        app.dialog()
            .file()
            .add_filter("HPP 插件或列表", &["js", "mjs", "json"])
            .blocking_pick_files()
            .unwrap_or_default()
            .into_iter()
            .map(|file| Ok(file.to_string()))
            .collect()
    })
    .await
    .map_err(|_| hghub_hpp::PluginError::internal("无法打开文件选择器"))?
}

/// 把文本写进文件选择器返回的位置。
///
/// Android 的存储访问框架返回的是 `content://` URI 而不是文件路径，
/// 因此不能先 `into_path()` 再用 `std::fs` 读写；统一走 tauri-plugin-fs，
/// 桌面端仍然按普通路径处理。
fn write_picked_text(
    app: &tauri::AppHandle,
    file: tauri_plugin_fs::FilePath,
    content: &str,
) -> Result<()> {
    use std::io::Write;
    let mut options = tauri_plugin_fs::OpenOptions::new();
    options.write(true).create(true).truncate(true);
    let mut writer = app
        .fs()
        .open(file, options)
        .map_err(|e| hghub_hpp::PluginError::invalid(format!("写入文件失败：{e}")))?;
    writer
        .write_all(content.as_bytes())
        .map_err(|e| hghub_hpp::PluginError::invalid(format!("写入文件失败：{e}")))?;
    writer
        .flush()
        .map_err(|e| hghub_hpp::PluginError::invalid(format!("写入文件失败：{e}")))?;
    Ok(())
}

/// 从文件选择器返回的位置读取文本。
fn read_picked_text(app: &tauri::AppHandle, file: tauri_plugin_fs::FilePath) -> Result<String> {
    app.fs()
        .read_to_string(file)
        .map_err(|e| hghub_hpp::PluginError::invalid(format!("读取文件失败：{e}")))
}

/// 通用的「另存为文本文件」，分享包与设置导出共用。
#[tauri::command]
pub async fn save_text_file(
    app: tauri::AppHandle,
    suggested_name: String,
    content: String,
    filter_name: Option<String>,
    filter_exts: Option<Vec<String>>,
) -> Result<bool> {
    tauri::async_runtime::spawn_blocking(move || {
        let mut builder = app.dialog().file().set_file_name(suggested_name);
        let exts = filter_exts.unwrap_or_else(|| vec!["json".into()]);
        let refs: Vec<&str> = exts.iter().map(String::as_str).collect();
        builder = builder.add_filter(filter_name.as_deref().unwrap_or("JSON"), &refs);
        let Some(picked) = builder.blocking_save_file() else {
            return Ok(false);
        };
        write_picked_text(&app, picked, &content)?;
        Ok(true)
    })
    .await
    .map_err(|_| hghub_hpp::PluginError::internal("无法打开保存对话框"))?
}

/// 保存二进制文件（保存封面图用）：桌面端弹系统保存框，移动端走 SAF。
#[tauri::command]
pub async fn save_binary_file(
    app: tauri::AppHandle,
    suggested_name: String,
    data_base64: String,
    filter_name: Option<String>,
    filter_exts: Option<Vec<String>>,
) -> Result<bool> {
    use base64::Engine;
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(data_base64.as_bytes())
        .map_err(|_| hghub_hpp::PluginError::invalid("图片数据无效"))?;
    tauri::async_runtime::spawn_blocking(move || {
        let mut builder = app.dialog().file().set_file_name(suggested_name);
        let exts = filter_exts.unwrap_or_else(|| vec!["jpg".into()]);
        let refs: Vec<&str> = exts.iter().map(String::as_str).collect();
        builder = builder.add_filter(filter_name.as_deref().unwrap_or("图片"), &refs);
        let Some(picked) = builder.blocking_save_file() else {
            return Ok(false);
        };
        write_picked_bytes(&app, picked, &bytes)?;
        Ok(true)
    })
    .await
    .map_err(|_| hghub_hpp::PluginError::internal("无法打开保存对话框"))?
}

fn write_picked_bytes(
    app: &tauri::AppHandle,
    file: tauri_plugin_fs::FilePath,
    bytes: &[u8],
) -> Result<()> {
    use std::io::Write;
    let mut options = tauri_plugin_fs::OpenOptions::new();
    options.write(true).create(true).truncate(true);
    let mut writer = app
        .fs()
        .open(file, options)
        .map_err(|e| hghub_hpp::PluginError::invalid(format!("写入文件失败：{e}")))?;
    writer
        .write_all(bytes)
        .map_err(|e| hghub_hpp::PluginError::invalid(format!("写入文件失败：{e}")))?;
    writer
        .flush()
        .map_err(|e| hghub_hpp::PluginError::invalid(format!("写入文件失败：{e}")))?;
    Ok(())
}

/// 通用的「选择文本文件并读出内容」，分享包与设置导入共用。
#[tauri::command]
pub async fn pick_text_file(
    app: tauri::AppHandle,
    filter_name: Option<String>,
    filter_exts: Option<Vec<String>>,
) -> Result<Option<String>> {
    tauri::async_runtime::spawn_blocking(move || {
        let mut builder = app.dialog().file();
        let exts = filter_exts.unwrap_or_else(|| vec!["json".into()]);
        let refs: Vec<&str> = exts.iter().map(String::as_str).collect();
        builder = builder.add_filter(filter_name.as_deref().unwrap_or("JSON"), &refs);
        let Some(file) = builder.blocking_pick_files().unwrap_or_default().into_iter().next()
        else {
            return Ok(None);
        };
        read_picked_text(&app, file).map(Some)
    })
    .await
    .map_err(|_| hghub_hpp::PluginError::internal("无法打开文件选择器"))?
}

/// 把「分享插件」包写到用户选择的位置。
#[tauri::command]
pub async fn save_share_bundle(
    app: tauri::AppHandle,
    suggested_name: String,
    content: String,
) -> Result<bool> {
    tauri::async_runtime::spawn_blocking(move || {
        let picked = app
            .dialog()
            .file()
            .set_file_name(suggested_name)
            .add_filter("HGhub 插件分享包", &["json"])
            .blocking_save_file();
        let Some(picked) = picked else { return Ok(false) };
        write_picked_text(&app, picked, &content)?;
        Ok(true)
    })
    .await
    .map_err(|_| hghub_hpp::PluginError::internal("无法打开保存对话框"))?
}

/// 读取另一台设备导出的分享包。
#[tauri::command]
pub async fn pick_share_bundle(app: tauri::AppHandle) -> Result<Option<String>> {
    tauri::async_runtime::spawn_blocking(move || {
        let picked = app
            .dialog()
            .file()
            .add_filter("HGhub 插件分享包", &["json"])
            .blocking_pick_files()
            .unwrap_or_default();
        let Some(file) = picked.into_iter().next() else { return Ok(None) };
        read_picked_text(&app, file).map(Some)
    })
    .await
    .map_err(|_| hghub_hpp::PluginError::internal("无法打开文件选择器"))?
}

pub struct PluginHost {
    dir: std::path::PathBuf,
    ready: tokio::sync::OnceCell<Arc<PluginManager>>,
}
impl PluginHost {
    pub fn new(dir: std::path::PathBuf) -> Self {
        Self {
            dir,
            ready: Default::default(),
        }
    }
}

#[tauri::command]
pub async fn hpp_manage(
    app: tauri::AppHandle,
    host: tauri::State<'_, PluginHost>,
    action: String,
    params: Value,
) -> Result<Value> {
    let started = std::time::Instant::now();
    let manager = host
        .ready
        .get_or_try_init(|| async {
            let manager = PluginManager::open(host.dir.clone())?
                .with_document_reader(Arc::new(PickedDocuments(app.clone())));
            #[cfg(target_os = "windows")]
            let manager = match crate::windows_login::WindowsLogin::detect() {
                Some(provider) => manager.with_web_login(Arc::new(provider)),
                None => manager,
            };
            #[cfg(target_os = "android")]
            let manager = {
                use tauri::Manager;
                let provider = app.state::<crate::android_login::AndroidLogin>();
                if provider.supported().await? {
                    manager.with_web_login(Arc::new(provider.inner().clone()))
                } else {
                    manager
                }
            };
            Ok::<_, hghub_hpp::PluginError>(Arc::new(manager))
        })
        .await?;
    let opened = started.elapsed().as_millis();
    let label = action.clone();
    let result = hghub_hpp::ipc::dispatch(manager, action, params).await;
    // 启动阶段最容易卡在这一层：插件一多，插件列表和首批内容请求会互相排队。
    // 只记慢的，正常操作不刷日志。
    let spent = started.elapsed().as_millis();
    if spent >= 300 {
        use tauri::Manager;
        if let Ok(dir) = app.path().app_data_dir() {
            let _ = crate::logging::append_debug(
                &dir,
                &format!("[perf] {label} {spent}ms（其中打开插件目录 {opened}ms）"),
            );
        }
    }
    result
}

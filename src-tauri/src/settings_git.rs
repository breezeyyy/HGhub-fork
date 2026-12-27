//! 设置仓库同步：通过各 Git 平台的 HTTPS REST API 读写设置文档。
//!
//! 不再调用系统 git 二进制，也不依赖 SSH key / credential manager —— 那套东西
//! 手机上都没有，导致移动端同步完全不可用。现在统一走 HTTP + 个人访问令牌（PAT），
//! 桌面和手机共用同一条路径。令牌由用户在设置页填写，只存在本机应用数据目录，
//! 不会写进仓库，也不进日志。
use base64::Engine;
use serde::{Deserialize, Serialize};
use std::path::PathBuf;

#[derive(Deserialize)]
pub struct SyncFile {
    pub name: String,
    pub content: String,
}

#[derive(Serialize)]
pub struct GitStatus {
    /// 仓库可访问（API 能读到内容）
    cloned: bool,
    /// 使用的分支
    branch: Option<String>,
    /// 最近一次提交的短哈希与标题
    commit: Option<String>,
    /// 最近一次提交时间（ISO 8601）
    commit_at: Option<String>,
}

fn config_file(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    use tauri::Manager;
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("无法定位应用数据目录：{e}"))?
        .join("hpp");
    std::fs::create_dir_all(&dir).map_err(|e| format!("无法创建数据目录：{e}"))?;
    Ok(dir.join("settings-repo.json"))
}

/// 仓库配置（地址、令牌、自动同步开关）的应用数据目录副本。
///
/// localStorage 是 WebView2 的 leveldb：异常退出会在日志尾部留下半条记录，
/// 下次启动恢复时会把校验失败之后的记录整段丢弃，地址和令牌就「自己消失」了。
/// 这里留一份纯文本副本兜底。
#[tauri::command]
pub fn settings_repo_read(app: tauri::AppHandle) -> Option<String> {
    std::fs::read_to_string(config_file(&app).ok()?).ok()
}

#[tauri::command]
pub fn settings_repo_write(app: tauri::AppHandle, json: String) -> Result<(), String> {
    std::fs::write(config_file(&app)?, json.as_bytes())
        .map_err(|e| format!("无法保存仓库配置：{e}"))
}

/// 一个 Git 托管平台的 REST API 形态。contents API 在 GitCode / GitHub / Gitee
/// 三家都是同构的（GET 读、PUT 写、内容 base64），只是域名与鉴权头不同。
#[derive(Clone, Copy, PartialEq)]
enum Provider {
    GitCode,
    Github,
    Gitee,
}

impl Provider {
    fn api_base(self) -> &'static str {
        match self {
            Provider::GitCode => "https://api.gitcode.com/api/v5",
            Provider::Github => "https://api.github.com",
            Provider::Gitee => "https://gitee.com/api/v5",
        }
    }
    /// Gitee 的 contents API 用 query 传令牌，另外两家走 Authorization 头。
    fn auth_in_query(self) -> bool {
        self == Provider::Gitee
    }
    fn apply_auth(self, request: reqwest::RequestBuilder, token: &str) -> reqwest::RequestBuilder {
        if self.auth_in_query() {
            request.query(&[("access_token", token)])
        } else {
            request.header("Authorization", format!("Bearer {token}"))
        }
    }
}

/// 从用户填的地址里拆出平台、owner、repo。
/// 同时接受 `https://host/owner/repo.git`、`git@host:owner/repo.git` 和裸 `owner/repo`。
fn parse_repo(url: &str) -> Result<(Provider, String, String), String> {
    let raw = url.trim().trim_end_matches('/');
    if raw.is_empty() {
        return Err("请先填写仓库地址".into());
    }
    let (host, path) = if let Some(rest) = raw.strip_prefix("https://").or_else(|| raw.strip_prefix("http://")) {
        let (h, p) = rest.split_once('/').ok_or("仓库地址格式不对，应形如 https://gitcode.com/用户名/仓库名")?;
        (h.to_ascii_lowercase(), p.to_string())
    } else if let Some(rest) = raw.strip_prefix("git@") {
        let (h, p) = rest.split_once(':').ok_or("仓库地址格式不对，应形如 git@gitcode.com:用户名/仓库名.git")?;
        (h.to_ascii_lowercase(), p.to_string())
    } else {
        let parts = raw.split('/').collect::<Vec<_>>();
        if parts.len() != 2 {
            return Err("仓库地址格式不对，应形如 用户名/仓库名".into());
        }
        (String::new(), raw.to_string())
    };
    let path = path.strip_suffix(".git").unwrap_or(&path);
    let mut parts = path.split('/').filter(|p| !p.is_empty());
    let owner = parts.next().ok_or("仓库地址缺少用户名")?.to_string();
    let repo = parts.next().ok_or("仓库地址缺少仓库名")?.to_string();
    if parts.next().is_some() {
        return Err("仓库地址只支持「用户名/仓库名」两级路径".into());
    }
    let provider = if host.contains("gitcode.com") || host.is_empty() {
        Provider::GitCode
    } else if host.contains("github.com") {
        Provider::Github
    } else if host.contains("gitee.com") {
        Provider::Gitee
    } else {
        return Err(format!("暂不支持 {host}，请使用 GitCode / GitHub / Gitee 仓库"));
    };
    Ok((provider, owner, repo))
}

fn client() -> Result<reqwest::Client, String> {
    static HTTP: std::sync::OnceLock<Result<reqwest::Client, String>> = std::sync::OnceLock::new();
    HTTP.get_or_init(|| {
        reqwest::Client::builder()
            .timeout(std::time::Duration::from_secs(60))
            .build()
            .map_err(|e| format!("无法创建网络客户端：{e}"))
    }).clone()
}

fn error_for(status: reqwest::StatusCode, body: &str, action: &str) -> String {
    let detail = serde_json::from_str::<serde_json::Value>(body)
        .ok()
        .and_then(|v| v["message"].as_str().map(str::to_string))
        .unwrap_or_else(|| body.trim().chars().take(120).collect());
    // 平台的原始报错往往很长（GitCode 会附上一整段 API 文档说明），截断后更适合直接显示
    let detail = detail.trim().chars().take(120).collect::<String>();
    match status.as_u16() {
        401 | 403 => format!("{action}失败：令牌无效或没有仓库权限（{detail}）"),
        404 => format!("{action}失败：仓库不存在或路径不对（{detail}）"),
        409 => format!("{action}失败：仓库有冲突（{detail}）"),
        _ => format!("{action}失败（HTTP {}）：{detail}", status.as_u16()),
    }
}

async fn check(response: reqwest::Response, action: &str) -> Result<reqwest::Response, String> {
    let status = response.status();
    if status.is_success() {
        return Ok(response);
    }
    let body = response.text().await.unwrap_or_default();
    Err(error_for(status, &body, action))
}

/// 读取一个文件，返回 (内容, blob sha, 所属分支)。文件不存在返回 Ok(None)。
///
/// 分支探测顺序：main → master → 不带 ref（走仓库默认分支）。GitCode 的 contents
/// 接口对 `ref` 的处理与 GitHub 不完全一致，带 ref 读不到时补一次不带 ref 的请求。
async fn read_file(
    provider: Provider,
    owner: &str,
    repo: &str,
    name: &str,
    token: &str,
) -> Result<Option<(String, String, String)>, String> {
    let http = client()?;
    let url = format!(
        "{}/repos/{owner}/{repo}/contents/{name}",
        provider.api_base()
    );
    for branch in ["main", "master", ""] {
        let mut request = http.get(&url);
        if !branch.is_empty() {
            request = request.query(&[("ref", branch)]);
        }
        let response = provider
            .apply_auth(request, token)
            .send()
            .await
            .map_err(|e| format!("读取仓库失败：{}", e.without_url()))?;
        if response.status() == reqwest::StatusCode::NOT_FOUND {
            continue;
        }
        let response = check(response, "读取仓库").await?;
        let value: serde_json::Value = response
            .json()
            .await
            .map_err(|e| format!("解析仓库响应失败：{e}"))?;
        // contents API 返回 base64，部分平台会带换行；sha 有的在顶层、有的在 content 里
        let encoded = value["content"].as_str().ok_or("仓库响应缺少文件内容")?.replace('\n', "");
        let content = base64::engine::general_purpose::STANDARD
            .decode(&encoded)
            .map_err(|_| "仓库文件内容不是有效的 base64".to_string())?;
        let content = String::from_utf8(content).map_err(|_| "仓库文件不是 UTF-8 文本".to_string())?;
        let sha = value["sha"]
            .as_str()
            .or_else(|| value["content"]["sha"].as_str())
            .unwrap_or("")
            .to_string();
        let branch = if branch.is_empty() { "main".to_string() } else { branch.to_string() };
        return Ok(Some((content, sha, branch)));
    }
    Ok(None)
}

#[derive(Deserialize)]
pub struct BaseFile {
    sha: String,
    branch: String,
}

// 新附件按内容寻址，不预读整个文件。上次中途退出时，只复用内容一致的附件。
async fn write_file(
    provider: Provider,
    owner: &str,
    repo: &str,
    file: &SyncFile,
    message: &str,
    token: &str,
    branch: &str,
    sha: Option<&str>,
) -> Result<(), String> {
    let http = client()?;
    let mut body = serde_json::json!({
        "message": message,
        "content": base64::engine::general_purpose::STANDARD.encode(file.content.as_bytes()),
        "branch": branch,
    });
    if let Some(sha) = sha {
        body["sha"] = serde_json::Value::String(sha.to_owned());
    }
    let url = format!("{}/repos/{owner}/{repo}/contents/{}", provider.api_base(), file.name);
    let request = if sha.is_none() && matches!(provider, Provider::GitCode | Provider::Gitee) {
        http.post(url)
    } else {
        http.put(url)
    };
    let response = provider.apply_auth(request.json(&body), token)
        .send()
        .await
        .map_err(|e| format!("上传设置失败：{}", e.without_url()))?;
    if sha.is_none() && matches!(response.status().as_u16(), 400 | 409 | 422) {
        if let Some((previous, _, _)) = read_file(provider, owner, repo, &file.name, token).await? {
            if previous == file.content {
                return Ok(());
            }
            return Err("仓库内容已改变，请重新同步".into());
        }
    }
    check(response, "上传设置").await?;
    Ok(())
}

/// 查询最近一次提交，用于界面显示「最近一次提交」。
async fn latest_commit(
    provider: Provider,
    owner: &str,
    repo: &str,
    token: &str,
) -> (Option<String>, Option<String>) {
    let http = match client() {
        Ok(v) => v,
        Err(_) => return (None, None),
    };
    let url = format!("{}/repos/{owner}/{repo}/commits", provider.api_base());
    let request = http.get(&url).query(&[("per_page", "1")]);
    let Ok(response) = provider.apply_auth(request, token).send().await else {
        return (None, None);
    };
    let Ok(value) = response.json::<serde_json::Value>().await else {
        return (None, None);
    };
    let item = value.get(0);
    let commit = item.and_then(|v| v["sha"].as_str()).map(|sha| sha.chars().take(7).collect::<String>());
    let at = item
        .and_then(|v| v["commit"]["committer"]["date"].as_str())
        .map(str::to_string);
    (commit, at)
}

/// 把设置文档推到仓库。
#[tauri::command]
pub async fn settings_git_push(
    app: tauri::AppHandle,
    url: String,
    token: String,
    files: Vec<SyncFile>,
    base: Option<BaseFile>,
    message: String,
) -> Result<GitStatus, String> {
    use tauri::Emitter;
    let (provider, owner, repo) = parse_repo(&url)?;
    if token.trim().is_empty() {
        return Err("请先填写访问令牌（PAT）".into());
    }
    let Some((manifest, assets)) = files.split_last() else {
        return Err("没有要上传的文件".into());
    };
    if manifest.name != "hghub-settings.json" || assets.iter().any(|file| {
        !file.name.strip_prefix("hghub-assets-").and_then(|s| s.strip_suffix(".json"))
            .is_some_and(|hash| hash.len() == 64 && hash.bytes().all(|b| b.is_ascii_hexdigit()))
    }) {
        return Err("设置同步文件名无效".into());
    }
    let branch = base.as_ref().map_or("main", |item| item.branch.as_str());
    if base.as_ref().is_some_and(|item| item.sha.is_empty()) {
        return Err("无法确认远端设置版本，请重新同步".into());
    }
    let total = files.len();
    let emit = |phase: &str, index: usize| {
        let file = &files[index];
        let _ = app.emit(
            "settings-sync-progress",
            serde_json::json!({
                "phase": phase,
                "index": index + 1,
                "total": total,
                "name": file.name,
                "bytes": file.content.len(),
            }),
        );
    };
    // 最后用读取时的 SHA 更新主文档，避免发布半套附件或覆盖并发修改。
    for (index, file) in files.iter().enumerate() {
        emit("upload", index);
        let sha = if index == assets.len() {
            base.as_ref().map(|item| item.sha.as_str())
        } else {
            None
        };
        write_file(provider, &owner, &repo, file, &message, token.trim(), branch, sha).await?;
        emit("done", index);
    }
    Ok(GitStatus { cloned: true, branch: Some(branch.to_owned()), commit: None, commit_at: None })
}

/// 从仓库拉取指定文件。
#[tauri::command]
pub async fn settings_git_pull(
    url: String,
    token: String,
    file: String,
) -> Result<Option<(String, String, String)>, String> {
    let (provider, owner, repo) = parse_repo(&url)?;
    if token.trim().is_empty() {
        return Err("请先填写访问令牌（PAT）".into());
    }
    if file.is_empty() || file.contains('/') || file.contains('\\') || file.contains("..") {
        return Err("文件名非法".into());
    }
    read_file(provider, &owner, &repo, &file, token.trim()).await
}

/// 只读查询仓库状态，用于界面显示。
#[tauri::command]
pub async fn settings_git_status(
    url: String,
    token: String,
) -> Result<GitStatus, String> {
    let (provider, owner, repo) = parse_repo(&url)?;
    if token.trim().is_empty() {
        return Ok(GitStatus { cloned: false, branch: None, commit: None, commit_at: None });
    }
    let found = read_file(provider, &owner, &repo, "hghub-settings.json", token.trim()).await?;
    let (commit, commit_at) = if found.is_some() {
        latest_commit(provider, &owner, &repo, token.trim()).await
    } else {
        (None, None)
    };
    Ok(GitStatus {
        cloned: found.is_some(),
        branch: found.map(|(_, _, b)| b),
        commit,
        commit_at,
    })
}

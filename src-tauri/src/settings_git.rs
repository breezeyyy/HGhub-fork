//! 设置仓库同步：把设置文档提交到用户自己的 Git 仓库。
//!
//! 凭据完全交给系统 Git（SSH key、credential manager、`gh auth` 等都算），
//! 应用只负责写文件、commit、push、pull，**不保存任何密码或令牌**。
//! 所有命令都在应用数据目录下的独立工作副本里执行，不会碰用户的其它仓库。
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::process::Command;

#[derive(Deserialize)]
pub struct SyncFile {
    pub name: String,
    pub content: String,
}

#[derive(Serialize)]
pub struct GitStatus {
    /// 本地是否已经克隆过这个仓库
    cloned: bool,
    /// 当前分支（空仓库时可能是 None）
    branch: Option<String>,
    /// 最近一次提交的短哈希与标题
    commit: Option<String>,
    /// 最近一次提交时间（ISO 8601）
    commit_at: Option<String>,
}

fn workdir(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    use tauri::Manager;
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("无法定位应用数据目录：{e}"))?
        .join("hpp")
        .join("settings-repo");
    std::fs::create_dir_all(&dir).map_err(|e| format!("无法创建同步目录：{e}"))?;
    Ok(dir)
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

/// 仓库配置（地址、自动同步开关）的另一份副本。
///
/// 前端把它存在 localStorage 里，而 localStorage 是 WebView2 的 leveldb：
/// 异常退出会在日志尾部留下半条记录，下次启动恢复时 leveldb 会把校验失败之后的
/// 记录整段丢弃，地址就「自己消失」了。这里在应用数据目录留一份纯文本副本，
/// localStorage 读不到地址时用它兜底。
#[tauri::command]
pub fn settings_repo_read(app: tauri::AppHandle) -> Option<String> {
    std::fs::read_to_string(config_file(&app).ok()?).ok()
}

#[tauri::command]
pub fn settings_repo_write(app: tauri::AppHandle, json: String) -> Result<(), String> {
    std::fs::write(config_file(&app)?, json.as_bytes())
        .map_err(|e| format!("无法保存仓库配置：{e}"))
}

/// 执行一条 git 命令。任何交互式凭据提示都直接失败，避免界面卡死。
///
/// Windows 上从 GUI 程序直接拉起控制台程序（git.exe）会先弹一个黑框再关掉，
/// 一次同步要跑十几条 git 命令，用户就会看到十几个窗口闪过去。
/// 这里统一用 CREATE_NO_WINDOW 起进程，全程静默。
fn run(dir: &Path, args: &[&str]) -> Result<String, String> {
    #[cfg(windows)]
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    let mut command = Command::new("git");
    command
        .args(args)
        .current_dir(dir)
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GIT_ASKPASS", "echo")
        .env("GIT_PAGER", "cat");
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(CREATE_NO_WINDOW);
    }
    let output = command
        .output()
        .map_err(|e| {
            if e.kind() == std::io::ErrorKind::NotFound {
                "未找到 git 命令，请先安装 Git 并确保它在 PATH 中".to_string()
            } else {
                format!("无法执行 git：{e}")
            }
        })?;
    if !output.status.success() {
        let raw = String::from_utf8_lossy(&output.stderr);
        let detail = raw
            .lines()
            .map(str::trim)
            .filter(|line| !line.is_empty() && !line.starts_with("hint:"))
            .next_back()
            .unwrap_or("")
            .to_string();
        let verb = args.first().copied().unwrap_or("git");
        return Err(if detail.is_empty() {
            format!("git {verb} 失败")
        } else {
            format!("git {verb} 失败：{detail}")
        });
    }
    Ok(String::from_utf8_lossy(&output.stdout).trim().to_string())
}

fn has_commit(dir: &Path) -> bool {
    run(dir, &["rev-parse", "--verify", "HEAD"]).is_ok()
}

fn clear(dir: &Path) -> Result<(), String> {
    for entry in std::fs::read_dir(dir).map_err(|e| format!("无法读取同步目录：{e}"))? {
        let entry = entry.map_err(|e| format!("无法读取同步目录：{e}"))?;
        let path = entry.path();
        let removed = if path.is_dir() {
            std::fs::remove_dir_all(&path)
        } else {
            std::fs::remove_file(&path)
        };
        removed.map_err(|e| format!("无法清理同步目录：{e}"))?;
    }
    Ok(())
}

/// 保证工作副本存在，并且 origin 指向当前填写的地址。
fn ensure(dir: &Path, url: &str) -> Result<(), String> {
    let url = url.trim();
    if dir.join(".git").exists() {
        let current = run(dir, &["remote", "get-url", "origin"]).unwrap_or_default();
        if current != url {
            run(dir, &["remote", "set-url", "origin", url])?;
        }
        return Ok(());
    }
    clear(dir)?;
    // 空仓库 clone 也会成功（只是没有提交），所以这里不需要额外兜底。
    run(dir, &["clone", "--quiet", url, "."])
        .map_err(|e| format!("无法克隆仓库，请确认地址与访问权限：{e}"))?;
    Ok(())
}

fn status_of(dir: &Path) -> GitStatus {
    let cloned = dir.join(".git").exists();
    if !cloned {
        return GitStatus { cloned: false, branch: None, commit: None, commit_at: None };
    }
    let branch = run(dir, &["rev-parse", "--abbrev-ref", "HEAD"]).ok().filter(|b| b != "HEAD");
    let commit = run(dir, &["log", "-1", "--format=%h %s"]).ok().filter(|s| !s.is_empty());
    let commit_at = run(dir, &["log", "-1", "--format=%cI"]).ok().filter(|s| !s.is_empty());
    GitStatus { cloned, branch, commit, commit_at }
}

fn branch_of(dir: &Path) -> String {
    run(dir, &["rev-parse", "--abbrev-ref", "HEAD"])
        .ok()
        .filter(|b| !b.is_empty() && b != "HEAD")
        .unwrap_or_else(|| "master".to_string())
}

/// 把本地提交变基到远端分支上；远端分支还不存在时（首次推送）直接跳过。
fn rebase_onto_remote(dir: &Path) -> Result<(), String> {
    let branch = branch_of(dir);
    let _ = run(dir, &["fetch", "--quiet", "origin"]);
    let remote_ref = format!("refs/remotes/origin/{branch}");
    if run(dir, &["rev-parse", "--verify", "--quiet", &remote_ref]).is_err() {
        return Ok(());
    }
    let upstream = format!("origin/{branch}");
    if let Err(error) = run(dir, &["rebase", "--autostash", &upstream]) {
        let _ = run(dir, &["rebase", "--abort"]);
        return Err(format!("仓库有冲突，已放弃本次同步：{error}"));
    }
    Ok(())
}

/// 用户没配置 git 身份时给一个兜底，避免「Please tell me who you are」直接卡死同步。
fn commit_all(dir: &Path, message: &str) -> Result<(), String> {
    if run(dir, &["commit", "--quiet", "-m", message]).is_ok() {
        return Ok(());
    }
    run(
        dir,
        &[
            "-c",
            "user.name=HGhub",
            "-c",
            "user.email=hghub@localhost",
            "commit",
            "--quiet",
            "-m",
            message,
        ],
    )
    .map(|_| ())
    .map_err(|e| format!("提交失败：{e}"))
}

fn write_files(dir: &Path, files: &[SyncFile]) -> Result<(), String> {
    for file in files {
        // 只允许写工作副本里的普通文件名，避免被拼出 `../` 写到别处。
        if file.name.is_empty()
            || file.name.contains('/')
            || file.name.contains('\\')
            || file.name.contains("..")
        {
            return Err(format!("非法的文件名：{}", file.name));
        }
        std::fs::write(dir.join(&file.name), file.content.as_bytes())
            .map_err(|e| format!("写入 {} 失败：{e}", file.name))?;
    }
    Ok(())
}

/// 把设置文档写进工作副本并推送。
#[tauri::command]
pub async fn settings_git_push(
    app: tauri::AppHandle,
    url: String,
    files: Vec<SyncFile>,
    message: String,
) -> Result<GitStatus, String> {
    let dir = workdir(&app)?;
    tauri::async_runtime::spawn_blocking(move || {
        ensure(&dir, &url)?;
        write_files(&dir, &files)?;
        run(&dir, &["add", "-A"])?;
        // 内容没变化时 commit 会失败，这属于正常情况，不算错误。
        if run(&dir, &["diff", "--cached", "--quiet"]).is_err() {
            commit_all(&dir, &message)?;
        }
        if has_commit(&dir) {
            rebase_onto_remote(&dir)?;
        }
        run(&dir, &["push", "--quiet", "-u", "origin", "HEAD"])
            .map_err(|e| format!("推送失败，请检查仓库权限与分支保护：{e}"))?;
        Ok(status_of(&dir))
    })
    .await
    .map_err(|_| "同步线程异常退出".to_string())?
}

/// 拉取仓库并读出指定文件。
#[tauri::command]
pub async fn settings_git_pull(
    app: tauri::AppHandle,
    url: String,
    file: String,
) -> Result<Option<String>, String> {
    let dir = workdir(&app)?;
    tauri::async_runtime::spawn_blocking(move || {
        ensure(&dir, &url)?;
        // 恢复设置时以仓库为准：fetch 后直接对齐到远端分支，避免把本机改动合进来。
        let branch = branch_of(&dir);
        let _ = run(&dir, &["fetch", "--quiet", "origin"]);
        let remote_ref = format!("refs/remotes/origin/{branch}");
        if run(&dir, &["rev-parse", "--verify", "--quiet", &remote_ref]).is_ok() {
            run(&dir, &["reset", "--hard", &format!("origin/{branch}")])
                .map_err(|e| format!("拉取失败：{e}"))?;
        }
        let path = dir.join(&file);
        if !path.exists() {
            return Ok(None);
        }
        std::fs::read_to_string(path)
            .map(Some)
            .map_err(|e| format!("读取仓库文件失败：{e}"))
    })
    .await
    .map_err(|_| "同步线程异常退出".to_string())?
}

/// 只读查询工作副本状态，用于界面显示「最近一次提交」。
#[tauri::command]
pub async fn settings_git_status(app: tauri::AppHandle, url: String) -> Result<GitStatus, String> {
    let dir = workdir(&app)?;
    tauri::async_runtime::spawn_blocking(move || {
        // 只读查询，不做克隆等有副作用的操作。
        let _ = &url;
        Ok(status_of(&dir))
    })
    .await
    .map_err(|_| "同步线程异常退出".to_string())?
}

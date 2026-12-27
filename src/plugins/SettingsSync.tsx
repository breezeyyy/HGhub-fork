import { useEffect, useState } from "react";
import { Toggle } from "../components/ui";
import { ICheck, IDownload, ILink, IRestore, IClose, IRefresh } from "../icons";
import { APP_VERSION } from "../environment";
import { useSettingsSync } from "./SettingsAutoSync";
import {
  SYNC_FILE, SYNC_ITEMS, UNSYNCED_ITEMS, availableInDoc, repoStatus, type SyncKey,
} from "./settingsTransfer";

type GitStatus = {
  cloned: boolean;
  branch?: string | null;
  commit?: string | null;
  commit_at?: string | null;
};

const LABEL: Record<SyncKey, string> = Object.fromEntries(
  SYNC_ITEMS.map((item) => [item.key, item.label]),
) as Record<SyncKey, string>;

function stamp(ms?: number | string | null) {
  if (!ms) return "暂无";
  const d = new Date(ms);
  if (Number.isNaN(d.getTime())) return "暂无";
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

export default function SettingsSync() {
  const { repo, scope, updateRepo, toggle, busy, status, progress, failure,
    waiting, pending, run, cancel, ready } = useSettingsSync();
  const [git, setGit] = useState<GitStatus | null>(null);
  const [showSkipped, setShowSkipped] = useState(false);
  const disabled = !!busy || !ready;
  const summary = pending ? availableInDoc(pending.doc).filter(key => scope.includes(key)).map(key => LABEL[key]) : [];

  useEffect(() => {
    const url = repo.url.trim();
    setGit(null);
    if (!url || !repo.token.trim() || busy || status || waiting || pending || failure) return;
    let live = true;
    // 输入过程中不要每个字符都去问一次仓库状态
    const timer = window.setTimeout(() => {
      void repoStatus(url, repo.token.trim()).then((value) => {
        if (live) setGit(value);
      });
    }, 600);
    return () => {
      live = false;
      window.clearTimeout(timer);
    };
  }, [repo.url, repo.token, busy, status, waiting, pending, failure]);

  return (
    <div className="refined-settings-group">
      <h2 className="text-[10.5px] font-semibold text-dim tracking-wide px-1 mt-4 mb-1.5">设置同步</h2>
      <section className="rounded-(--r-md) bg-s2">
        <div className="px-3.5 py-3">
          <div className="flex items-center gap-3">
            <span className="shrink-0 w-8 h-8 rounded-full bg-s3 flex items-center justify-center text-primary">
              <ILink size={16} />
            </span>
            <div className="flex-1 min-w-0">
              <div className="text-[12.5px] text-on">仓库 URL</div>
              <div className="text-[10.5px] text-mut">
                支持 GitCode / GitHub / Gitee 的私有仓库。走 HTTPS API，手机和电脑通用，不依赖系统 Git。
              </div>
            </div>
          </div>
          <input
            disabled={!!busy}
            className="settings-input mt-2"
            aria-label="仓库 URL"
            placeholder="https://gitcode.com/you/HGhub-settings.git"
            value={repo.url}
            onChange={(e) => updateRepo({ url: e.target.value })}
            spellCheck={false}
          />
          <div className="mt-2 flex-1 min-w-0">
            <div className="text-[12.5px] text-on">访问令牌（PAT）</div>
            <div className="text-[10.5px] text-mut">
              在仓库平台的「个人访问令牌」页生成，勾选 repo 读写权限；只存本机，不会上传到仓库。
            </div>
          </div>
          <input
            disabled={!!busy}
            className="settings-input mt-2"
            type="password"
            aria-label="访问令牌"
            placeholder="粘贴个人访问令牌"
            value={repo.token}
            onChange={(e) => updateRepo({ token: e.target.value })}
            spellCheck={false}
            autoComplete="off"
          />
          <div className="mt-3 grid gap-1 text-[11px] text-mut" data-sync-status role="status" aria-live="polite">
            <div className="flex items-center gap-1.5 text-[12px] text-on">
              {failure ? <IClose size={14}/> : !busy && !waiting && !pending && (status || git?.cloned) ? <ICheck size={14}/> : <IRefresh size={14}/>}
              {failure ? "同步失败" : busy ? (progress?.label || "正在处理") : pending ? "等待确认"
                : waiting ? "等待上传" : status || (!repo.url.trim() || !repo.token.trim()
                  ? "请填写仓库地址和令牌" : git?.cloned ? ["仓库已连接", git.branch, git.commit].filter(Boolean).join(" · ") : git ? "等待首次上传" : "尚未确认仓库状态")}
            </div>
            {progress && <div data-sync-progress className="h-1 rounded-full bg-s3 overflow-hidden my-1">
              <div className="h-full rounded-full transition-all duration-200"
                style={{ width: `${progress.percent}%`, background: "var(--p-primary)" }} />
            </div>}
            {failure && <div className="flex items-start gap-2 text-danger">
              <span className="break-all">{failure.message}</span>
              <button className="pressable shrink-0 text-primary" disabled={disabled}
                onClick={() => void run(failure.tag)}>重试</button>
            </div>}
            <div className="flex flex-wrap gap-x-4 gap-y-1 tabular-nums">
              <span>最近上传：{stamp(repo.lastSyncAt)}</span>
              <span>最近拉取：{stamp(repo.lastPullAt)}</span>
            </div>
          </div>
        </div>

        <div className="px-3.5 py-3">
          <div className="flex items-center gap-3">
            <div className="flex-1 min-w-0">
              <div className="text-[12.5px] text-on">自动同步</div>
              <div className="text-[10.5px] text-mut">启动时检查一次，最后一次改动 3 秒后增量上传</div>
            </div>
            <Toggle
              label="自动同步" disabled={!!busy}
              on={repo.auto}
              onChange={(auto) => updateRepo({ auto })}
            />
          </div>
          <div className="mt-2 flex flex-wrap items-center gap-2 text-[12px] text-primary">
            <button className="pressable disabled:opacity-50" disabled={disabled} onClick={() => void run("sync")}>
              {busy === "sync" ? "同步中…" : "立即同步"}
            </button>
            <span className="text-dim">|</span>
            <button className="pressable disabled:opacity-50" disabled={disabled} onClick={() => void run("push")}>
              {busy === "push" ? "上传中…" : "仅上传"}
            </button>
            <span className="text-dim">|</span>
            <button className="pressable disabled:opacity-50" disabled={disabled} onClick={() => void run("pull")}>
              {busy === "pull" ? "拉取中…" : "从仓库恢复"}
            </button>
          </div>
        </div>

        <div className="px-3.5 py-3">
          <div className="flex items-center gap-3">
            <span className="shrink-0 w-8 h-8 rounded-full bg-s3 flex items-center justify-center text-primary">
              <IDownload size={16} />
            </span>
            <div className="flex-1 min-w-0">
              <div className="text-[12.5px] text-on">导入 / 导出设置文件</div>
              <div className="text-[10.5px] text-mut">不接仓库时也能带走设置；导入会覆盖本机对应项</div>
            </div>
            <div className="shrink-0 flex gap-2 text-[12px] text-primary">
              <button className="pressable disabled:opacity-50" disabled={disabled} onClick={() => void run("export")}>
                {busy === "export" ? "导出中…" : "导出"}
              </button>
              <button className="pressable disabled:opacity-50" disabled={disabled} onClick={() => void run("import")}>
                {busy === "import" ? "读取中…" : "导入"}
              </button>
            </div>
          </div>
        </div>
        {pending && (
          <div className="px-3.5 py-3 bg-s3/40">
            <div className="text-[12px] text-on">确认覆盖本机设置？</div>
            {waiting && <div className="text-[11px] text-danger mt-1">本机有未上传的修改。要保留本机版本，请选择“仅上传”。</div>}
            <div className="text-[10.5px] text-mut mt-1">
              来自{pending.source} · 导出时间 {stamp(pending.doc.exportedAt)} · 版本{" "}
              {pending.doc.version || "未知"}
            </div>
            <div className="text-[10.5px] text-mut mt-1">包含：{summary.join("、")}</div>
            <div className="text-[10.5px] text-danger mt-1">
              只覆盖上面列出的项，其余设置保持不变；应用后界面会重新加载。
            </div>
            <div className="mt-2 flex gap-3 text-[12px] text-primary">
              <button className="pressable disabled:opacity-50" disabled={disabled || !summary.length} onClick={() => void run("apply")}>
                {busy === "apply" ? "应用中…" : "确认应用"}
              </button>
              <button className="pressable text-mut" disabled={disabled} onClick={cancel}>
                取消
              </button>
            </div>
          </div>
        )}
      </section>

      <h2 className="text-[10.5px] font-semibold text-dim tracking-wide px-1 mt-4 mb-1.5">同步</h2>
      <section className="rounded-(--r-md) bg-s2">
        {SYNC_ITEMS.map((item) => (
          <div className="flex items-center gap-3 px-3.5 py-3" key={item.key}>
            <div className="flex-1 min-w-0">
              <div className="text-[12.5px] text-on">{item.label}</div>
              <div className="text-[10.5px] text-mut">{item.detail}</div>
            </div>
            <Toggle
              label={`同步${item.label}`}
              disabled={!!busy}
              on={scope.includes(item.key)}
              onChange={() => toggle(item.key)}
            />
          </div>
        ))}
        <div className="px-3.5 py-3">
          <button
            className="w-full text-left text-[12px] text-mut flex items-center gap-2"
            onClick={() => setShowSkipped((v) => !v)}
            aria-expanded={showSkipped}
          >
            <IRestore size={13} />
            始终不同步
          </button>
          {showSkipped && (
            <div className="mt-2 space-y-2">
              {UNSYNCED_ITEMS.map((item) => (
                <div key={item.label}>
                  <div className="text-[11.5px] text-on flex items-center gap-1.5">
                    <IClose size={11} className="text-dim" />
                    {item.label}
                  </div>
                  <div className="text-[10.5px] text-mut pl-[18px]">{item.detail}</div>
                </div>
              ))}
            </div>
          )}
        </div>
      </section>
      <p className="text-[10px] text-dim px-1 mt-1.5">
        当前版本 {APP_VERSION} · 仓库文件 {SYNC_FILE}
      </p>
    </div>
  );
}

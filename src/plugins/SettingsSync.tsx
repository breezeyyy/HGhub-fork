import { useEffect, useMemo, useRef, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import { Toggle } from "../components/ui";
import { ICheck, IDownload, ILink, IRestore, IClose, IRefresh } from "../icons";
import { useHost } from "./HostContext";
import { pluginError } from "./client";
import { APP_VERSION } from "../environment";
import {
  SYNC_FILE,
  SYNC_ITEMS,
  UNSYNCED_ITEMS,
  applySettings,
  availableInDoc,
  collectSettings,
  parseSettingsDoc,
  pickDocFromFile,
  loadRepo,
  pullFromRepo,
  pushToRepo,
  repoStatus,
  readRepo,
  readScope,
  saveDocToFile,
  saveRepo,
  writeScope,
  type RepoConfig,
  type SettingsDoc,
  type SyncKey,
} from "./settingsTransfer";

type Pending = { doc: SettingsDoc; source: string; codes: Record<string, string>; covers: Record<string, string>; bundleError?: string };
type GitStatus = {
  cloned: boolean;
  branch?: string | null;
  commit?: string | null;
  commit_at?: string | null;
};

const LABEL: Record<SyncKey, string> = Object.fromEntries(
  SYNC_ITEMS.map((item) => [item.key, item.label]),
) as Record<SyncKey, string>;

function sizeLabel(bytes: number) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10240 ? 1 : 0)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(2)} MB`;
}

function stamp(ms?: number | string | null) {
  if (!ms) return "从未同步";
  const d = new Date(ms);
  if (Number.isNaN(d.getTime())) return "从未同步";
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export default function SettingsSync() {
  const host = useHost();
  const [scope, setScope] = useState<SyncKey[]>(readScope);
  const [repo, setRepo] = useState<RepoConfig>(readRepo);
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const [status, setStatus] = useState("");
  const [pending, setPending] = useState<Pending | null>(null);
  const [progress, setProgress] = useState<{ label: string; percent: number } | null>(null);
  const [git, setGit] = useState<GitStatus | null>(null);
  const [showSkipped, setShowSkipped] = useState(false);
  const plugins = useRef(host.plugins);
  plugins.current = host.plugins;
  const library = useRef(host.library);
  library.current = host.library;

  // 只在用户真的改动时才落盘。以前是「状态一变就写回」，一旦挂载时读到空值
  // （WebView2 profile 还没就绪、localStorage 被占用等），就会把已保存的仓库地址擦掉。
  const updateRepo = (patch: Partial<RepoConfig>) =>
    setRepo((old) => {
      const next = { ...old, ...patch };
      void saveRepo(next);
      return next;
    });
  // localStorage 里没有地址时（leveldb 尾部损坏会丢掉最后一段记录），
  // 从应用数据目录的副本补回来。
  useEffect(() => {
    void loadRepo().then((value) => {
      if (value.url) setRepo((old) => (old.url ? old : value));
    });
  }, []);
  useEffect(() => {
    writeScope(scope);
  }, [scope]);

  useEffect(() => {
    const url = repo.url.trim();
    if (!url) {
      setGit(null);
      return;
    }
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
  }, [repo.url, repo.token]);

  const toggle = (key: SyncKey) =>
    setScope((old) => (old.includes(key) ? old.filter((k) => k !== key) : [...old, key]));

  const run = async (tag: string, task: () => Promise<string>) => {
    if (busy) return;
    setBusy(tag);
    setError("");
    setStatus("");
    setProgress(null);
    try {
      setStatus(await task());
    } catch (e) {
      setError(e instanceof Error ? e.message : pluginError(e));
    } finally {
      setBusy("");
      setProgress(null);
    }
  };
  /* 上传时后端逐个文件发回进度事件；只在手动「立即同步 / 仅上传」期间监听。 */
  useEffect(() => {
    if (busy !== "push" && busy !== "sync") return;
    let alive = true, unlisten: (() => void) | undefined;
    void listen<{ phase: string; index: number; total: number; name: string; bytes: number }>("settings-sync-progress", event => {
      const p = event.payload, total = Math.max(1, p.total);
      if (p.phase === "upload") setProgress({ label: `正在上传 ${p.name}（${p.index}/${total}，${sizeLabel(p.bytes)}）`, percent: 28 + ((p.index - 1) / total) * 66 });
      else if (p.phase === "done") setProgress({ label: `已上传 ${p.name}（${p.index}/${total}）`, percent: 28 + (p.index / total) * 66 });
      else if (p.phase === "commit") setProgress({ label: "正在确认提交…", percent: 96 });
    }).then(fn => { if (alive) unlisten = fn; else fn(); }).catch(() => {});
    return () => { alive = false; unlisten?.(); };
  }, [busy]);

  const pushDoc = async () => {
    setProgress({ label: "正在整理设置…", percent: 2 });
    const doc = await collectSettings(scope, plugins.current, library.current);
    const result = await pushToRepo(repo.url.trim(), repo.token.trim(), doc, plugins.current, library.current,
      (label, percent) => setProgress({ label, percent }));
    setGit(result as GitStatus);
    updateRepo({ lastSyncAt: Date.now(), lastPushAt: doc.exportedAt });
    return `已上传 · ${stamp(Date.now())}`;
  };

  const exportFile = () =>
    run("export", async () => {
      if (!scope.length) throw new Error("请先选择至少一项要导出的内容");
      const doc = await collectSettings(scope, plugins.current, library.current, true);
      const saved = await saveDocToFile(doc);
      return saved ? `已导出 ${scope.length} 项设置` : "";
    });

  const importFile = () =>
    run("import", async () => {
      const text = await pickDocFromFile();
      if (!text) return "";
      const doc = parseSettingsDoc(text);
      if (!availableInDoc(doc).length) throw new Error("设置文档里没有可应用的内容");
      setPending({ doc, source: "本地文件", codes: {}, covers: {} });
      return "";
    });

  const push = () =>
    run("push", async () => {
      if (!repo.url.trim()) throw new Error("请先填写仓库 URL");
      if (!scope.length) throw new Error("请先选择至少一项要同步的内容");
      return pushDoc();
    });

  const pull = () =>
    run("pull", async () => {
      if (!repo.url.trim()) throw new Error("请先填写仓库 URL");
      const pulled = await pullFromRepo(repo.url.trim(), repo.token.trim());
      if (!pulled) throw new Error(`仓库里还没有 ${SYNC_FILE}，先在这台设备上传一次`);
      if (!availableInDoc(pulled.doc).length) throw new Error("仓库里的设置文档没有可应用的内容");
      setPending({ ...pulled, source: "仓库" });
      return "";
    });

  const syncNow = () =>
    run("sync", async () => {
      if (!repo.url.trim()) throw new Error("请先填写仓库 URL");
      if (!scope.length) throw new Error("请先选择至少一项要同步的内容");
      setProgress({ label: "正在检查远端版本…", percent: 4 });
      const remote = await pullFromRepo(repo.url.trim(), repo.token.trim()).catch(() => null);
      // 远端比本机上次推上去的更新，说明另一台设备改过，先让用户确认再覆盖
      if (remote && remote.doc.exportedAt > (repo.lastPushAt || 0)) {
        setPending({ ...remote, source: "仓库" });
        return "";
      }
      return pushDoc();
    });

  const confirmApply = () => {
    if (!pending) return;
    const target = pending;
    setPending(null);
    void run("apply", async () => {
      const available = availableInDoc(target.doc);
      const chosen = scope.filter((key) => available.includes(key));
      if (!chosen.length) throw new Error("本次勾选的同步项在文档里不存在，未做改动");
      const result = await applySettings(target.doc, chosen, plugins.current, library.current, target.codes, target.covers);
      const lines = [`已应用 ${result.applied.length} 项设置`];
      if (target.bundleError) lines.push(`插件源码包读取失败：${target.bundleError}`);
      if (result.notes.length) lines.push(result.notes.join("；"));
      window.setTimeout(() => window.location.reload(), 700);
      return `${lines.join(" · ")}，界面即将重新加载`;
    });
  };

  const summary = useMemo(() => {
    if (!pending) return [] as string[];
    return availableInDoc(pending.doc).map((key) => LABEL[key]);
  }, [pending]);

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
            className="settings-input mt-2"
            type="password"
            aria-label="访问令牌"
            placeholder="粘贴个人访问令牌"
            value={repo.token}
            onChange={(e) => updateRepo({ token: e.target.value })}
            spellCheck={false}
            autoComplete="off"
          />
          <div className="mt-2 flex flex-wrap items-center gap-x-2 gap-y-1 text-[10.5px] text-mut">
            <IRefresh size={12} />
            <span>
              {!repo.token.trim()
                ? "填写令牌后自动检测仓库"
                : git?.cloned
                  ? `仓库可读写${git.branch ? ` · ${git.branch}` : ""}${git.commit ? ` · ${git.commit}` : ""}`
                  : "仓库里还没有设置文件，上传一次即可"}
            </span>
            <span className="opacity-60">·</span>
            <span>最近上传：{stamp(repo.lastSyncAt)}</span>
          </div>
        </div>

        <div className="px-3.5 py-3">
          <div className="flex items-center gap-3">
            <div className="flex-1 min-w-0">
              <div className="text-[12.5px] text-on">自动同步</div>
              <div className="text-[10.5px] text-mut">启动时拉取一次，设置改动 30 秒后自动上传</div>
            </div>
            <Toggle
              label="自动同步"
              on={repo.auto}
              onChange={(auto) => updateRepo({ auto })}
            />
          </div>
          <div className="mt-2 flex flex-wrap items-center gap-2 text-[12px] text-primary">
            <button className="pressable disabled:opacity-50" disabled={!!busy} onClick={() => void syncNow()}>
              {busy === "sync" ? "同步中…" : "立即同步"}
            </button>
            <span className="text-dim">|</span>
            <button className="pressable disabled:opacity-50" disabled={!!busy} onClick={() => void push()}>
              {busy === "push" ? "上传中…" : "仅上传"}
            </button>
            <span className="text-dim">|</span>
            <button className="pressable disabled:opacity-50" disabled={!!busy} onClick={() => void pull()}>
              {busy === "pull" ? "拉取中…" : "从仓库恢复"}
            </button>
          </div>
          {(busy === "push" || busy === "sync") && (
            <div className="mt-3" role="status" aria-live="polite" data-sync-progress>
              <div className="flex items-center justify-between gap-3 text-[10.5px] text-mut">
                <span className="min-w-0 truncate">{progress?.label || "准备上传…"}</span>
                <span className="shrink-0 tabular-nums">{Math.round(progress?.percent ?? 0)}%</span>
              </div>
              <div className="mt-1.5 h-1.5 rounded-full bg-s3 overflow-hidden">
                <div className="h-full rounded-full transition-all duration-200" style={{ width: `${Math.max(2, Math.min(100, progress?.percent ?? 0))}%`, background: "var(--p-primary)" }} />
              </div>
            </div>
          )}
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
              <button className="pressable disabled:opacity-50" disabled={!!busy} onClick={() => void exportFile()}>
                {busy === "export" ? "导出中…" : "导出"}
              </button>
              <button className="pressable disabled:opacity-50" disabled={!!busy} onClick={() => void importFile()}>
                {busy === "import" ? "读取中…" : "导入"}
              </button>
            </div>
          </div>
        </div>
        {status && (
          <div className="px-3.5 py-2.5 text-[11px] text-primary flex items-center gap-1.5">
            <ICheck size={12} />
            {status}
          </div>
        )}
        {error && <div className="px-3.5 py-2.5 text-[11px] text-danger break-all">{error}</div>}
        {pending && (
          <div className="px-3.5 py-3 bg-s3/40">
            <div className="text-[12px] text-on">确认覆盖本机设置？</div>
            <div className="text-[10.5px] text-mut mt-1">
              来自{pending.source} · 导出时间 {stamp(pending.doc.exportedAt)} · 版本{" "}
              {pending.doc.version || "未知"}
            </div>
            <div className="text-[10.5px] text-mut mt-1">包含：{summary.join("、")}</div>
            {pending.bundleError && <div className="text-[10.5px] text-danger mt-1">插件源码包读取失败：{pending.bundleError}（已装插件可能无法更新）</div>}
            <div className="text-[10.5px] text-danger mt-1">
              只覆盖上面列出的项，其余设置保持不变；应用后界面会重新加载。
            </div>
            <div className="mt-2 flex gap-3 text-[12px] text-primary">
              <button className="pressable disabled:opacity-50" disabled={!!busy} onClick={confirmApply}>
                {busy === "apply" ? "应用中…" : "确认应用"}
              </button>
              <button className="pressable text-mut" onClick={() => setPending(null)}>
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
        当前版本 {APP_VERSION} · 文档格式 hghub-settings-v1 · 仓库文件 {SYNC_FILE}
      </p>
    </div>
  );
}

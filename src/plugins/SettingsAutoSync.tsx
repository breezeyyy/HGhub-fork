import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import { listen } from "@tauri-apps/api/event";
import { useStore } from "../store";
import { libraryKey, useHost } from "./HostContext";
import { pluginError } from "./client";
import {
  SYNC_FILE, applySettings, availableInDoc, collectSettings, loadRepo, parseSettingsDoc,
  pickDocFromFile, readRepo, readScope, saveDocToFile, saveRepo, writeScope,
  type RepoConfig, type SettingsDoc, type SyncKey,
} from "./settingsTransfer";
import { pushToRepo, readAttachments, readHead } from "./settingsRepository";

const PENDING = "hghub.sync.pending";
const RESUME = "hghub.sync.afterRestore";
const DELAY = 3000;
type Operation = "startup" | "auto" | "sync" | "push" | "pull" | "import" | "export" | "apply";
type Pending = { doc: SettingsDoc; source: "仓库" | "本地文件" };

function useSyncController() {
  const app = useStore();
  const host = useHost();
  const ready = host.ready && host.coversReady;
  const [repo, setRepo] = useState(readRepo);
  const [scope, setScope] = useState(readScope);
  const [loaded, setLoaded] = useState(false);
  const [busy, setBusy] = useState<Operation | "">("");
  const [pending, setPending] = useState<Pending | null>(null);
  const [status, setStatus] = useState("");
  const [failure, setFailure] = useState<{ tag: Operation; message: string } | null>(null);
  const [progress, setProgress] = useState<{ label: string; percent: number } | null>(null);
  const [queued, setQueued] = useState(0);
  const revision = useRef(0);
  const running = useRef(false);
  const applying = useRef(false);
  const started = useRef(false);
  const latest = useRef(host);
  latest.current = host;
  const automatic = repo.auto && !!repo.url.trim() && !!repo.token.trim() && scope.length > 0;

  useEffect(() => {
    let live = true;
    void loadRepo().then(value => {
      if (!live) return;
      setRepo(value);
      setLoaded(true);
      if (value.url && localStorage.getItem(PENDING) === value.url) setQueued(++revision.current);
    });
    return () => { live = false; };
  }, []);

  function updateRepo(patch: Partial<RepoConfig>) {
    const changed = patch.url !== undefined && patch.url !== repo.url;
    const next = { ...repo, ...patch };
    if (changed) {
      delete next.lastSyncAt;
      delete next.lastPushAt;
      delete next.appliedAt;
      delete next.lastPullAt;
      setQueued(0);
      localStorage.removeItem(PENDING);
    }
    setRepo(next);
    void saveRepo(next);
    setStatus("");
    setFailure(null);
    setPending(null);
  }

  function toggle(key: SyncKey) {
    const next = scope.includes(key) ? scope.filter(k => k !== key) : [...scope, key];
    writeScope(next);
    setScope(next);
  }

  function queue() {
    if (!automatic || !loaded || applying.current) return;
    localStorage.setItem(PENDING, repo.url);
    setQueued(++revision.current);
    setFailure(null);
    setStatus("");
  }

  const prefs = JSON.stringify(host.prefs);
  const appearance = JSON.stringify([app.theme, app.startPage, app.muteOnStartup, app.volume]);
  const preferences = useRef({ prefs, appearance });
  useEffect(() => {
    const before = preferences.current;
    preferences.current = { prefs, appearance };
    if ((scope.includes("prefs") && before.prefs !== prefs)
      || (scope.includes("appearance") && before.appearance !== appearance)) queue();
  }, [prefs, appearance]);

  // 比较原始封面字符串，避免把整个片库重复序列化进渲染签名。
  const previous = useRef<{ plugins: string; covers: Map<string, string> } | null>(null);
  useEffect(() => {
    if (!ready) return;
    const before = previous.current;
    const covers = new Map<string, string>();
    for (const item of host.library) {
      if (item.favorite) covers.set(libraryKey(item.pluginId, item.mediaId), item.customCover || "");
    }
    const next = {
      covers,
      plugins: JSON.stringify(host.plugins.map(p => [p.meta.id, p.meta.version, p.enabled, p.codeSha256, p.revision])),
    };
    previous.current = next;
    if (!before) return;
    if ((scope.includes("plugins") && before.plugins !== next.plugins)
      || (scope.includes("favorites") && (before.covers.size !== covers.size
        || Array.from(covers).some(([key, value]) => before.covers.get(key) !== value)))) queue();
  }, [ready, host.library, host.plugins]);

  useEffect(() => {
    const changed = (e: Event) => {
      if (scope.includes((e as CustomEvent<SyncKey>).detail)) queue();
    };
    window.addEventListener("hpp.sync.changed", changed);
    return () => window.removeEventListener("hpp.sync.changed", changed);
  }, [loaded, automatic, repo.url, scope]);

  useEffect(() => {
    if (busy !== "auto" && busy !== "push" && busy !== "sync") return;
    let live = true, unlisten: (() => void) | undefined;
    void listen<{ phase: string; index: number; total: number }>("settings-sync-progress", ({ payload: p }) => {
      const done = p.phase === "done" ? p.index : p.index - 1;
      setProgress({
        label: p.index === p.total ? "正在上传设置清单" : `正在上传变更的附件（${p.index}/${p.total - 1}）`,
        percent: 20 + (done / p.total) * 78,
      });
    }).then(fn => { if (live) unlisten = fn; else fn(); });
    return () => { live = false; unlisten?.(); };
  }, [busy]);

  async function run(tag: Operation) {
    if (running.current || !loaded || !ready) return;
    running.current = true;
    setBusy(tag);
    setFailure(null);
    setStatus("");
    const start = revision.current;
    function clearQueue() {
      if (revision.current === start) {
        setQueued(0);
        localStorage.removeItem(PENDING);
      }
    }
    async function restore(target: Pending) {
      const chosen = scope.filter(key => availableInDoc(target.doc).includes(key));
      if (!chosen.length) throw new Error("没有可应用的已勾选同步项");
      const { plugins, library } = latest.current;
      setProgress({ label: "正在获取变更的附件", percent: 32 });
      const data = target.source === "仓库"
        ? await readAttachments(repo, target.doc, chosen, plugins, library)
        : { codes: {}, covers: {} };
      if (revision.current !== start) throw new Error("本机设置已有改动，请重新同步");
      applying.current = true;
      setProgress({ label: "正在应用设置", percent: 80 });
      const result = await applySettings(target.doc, chosen, plugins, library, data.codes, data.covers);
      if (target.source === "仓库") {
        const next = { ...repo, lastPullAt: Date.now(), appliedAt: target.doc.exportedAt };
        await saveRepo(next);
        setRepo(next);
      }
      clearQueue();
      setPending(null);
      setStatus([`已应用 ${result.applied.length} 项设置`, ...result.notes].join(" · "));
      sessionStorage.setItem(RESUME, target.source);
      sessionStorage.setItem("hghub.sync.resumeTab", app.tab);
      window.setTimeout(() => window.location.reload(), tag === "startup" ? 0 : 700);
    }
    try {
      if (tag === "import") {
        const text = await pickDocFromFile();
        if (text) setPending({ doc: parseSettingsDoc(text), source: "本地文件" });
        return;
      }
      if (!scope.length) throw new Error("请先选择至少一项同步内容");
      if (tag === "export") {
        const doc = await collectSettings(scope, host.plugins, host.library, true);
        if (await saveDocToFile(doc)) setStatus(`已导出 ${scope.length} 项设置`);
        return;
      }
      if (tag === "apply") return await restore(pending!);
      if (!repo.url.trim() || !repo.token.trim()) throw new Error("请先填写仓库地址和访问令牌");
      setProgress({ label: "正在检查仓库版本", percent: 5 });
      const head = await readHead(repo);
      const newer = head && head.doc.exportedAt > Math.max(repo.lastPushAt || 0, repo.appliedAt || 0);
      if (tag === "startup" && !newer) {
        setStatus(head ? "已是最新" : "等待首次上传");
        return;
      }
      if (tag === "pull" || (newer && tag !== "push")) {
        if (!head) throw new Error(`仓库中没有 ${SYNC_FILE}，请先上传`);
        const target: Pending = { doc: head.doc, source: "仓库" };
        if (tag === "startup" && localStorage.getItem(PENDING) !== repo.url) {
          if (!availableInDoc(head.doc).some(key => scope.includes(key))) {
            setStatus("没有勾选可拉取的内容");
            return;
          }
          return await restore(target);
        }
        setPending(target);
        return;
      }
      const { plugins, library } = latest.current;
      setProgress({ label: "正在比对设置、插件和封面", percent: 15 });
      const doc = await collectSettings(scope, plugins, library);
      if (head) doc.exportedAt = Math.max(doc.exportedAt, head.doc.exportedAt + 1);
      const pushed = await pushToRepo(repo, head, doc, plugins, library);
      if (pushed || newer) {
        const next = pushed
          ? { ...repo, lastSyncAt: Date.now(), lastPushAt: doc.exportedAt }
          : { ...repo, appliedAt: head!.doc.exportedAt };
        await saveRepo(next);
        setRepo(next);
      }
      clearQueue();
      setPending(null);
      setStatus(pushed ? "已同步" : "已是最新");
    } catch (error) {
      applying.current = false;
      setFailure({ tag, message: pluginError(error) });
    } finally {
      if (!applying.current) {
        running.current = false;
        setBusy("");
        setProgress(null);
      }
    }
  }

  // 启动只检查一次。有中断的本地修改时走上传前的版本检查，避免先被远端覆盖。
  useEffect(() => {
    if (!ready || !loaded || started.current) return;
    started.current = true;
    const resume = sessionStorage.getItem(RESUME);
    if (resume) {
      sessionStorage.removeItem(RESUME);
      setStatus(resume === "仓库" ? "已从仓库恢复" : "已导入设置");
    } else if (automatic && !queued) void run("startup");
  }, [loaded, ready]);
  const runRef = useRef(run);
  runRef.current = run;
  useEffect(() => {
    if (!ready || !loaded || !automatic || !queued || busy || failure || pending) return;
    const timer = window.setTimeout(() => void runRef.current("auto"), DELAY);
    return () => window.clearTimeout(timer);
  }, [ready, loaded, automatic, queued, busy, failure, pending, repo.url, repo.token]);

  return {
    repo, scope, updateRepo, toggle, busy, status, failure, progress, pending, run,
    waiting: automatic && !!queued, ready: ready && loaded,
    cancel: () => {
      if (queued && pending?.source === "仓库") {
        setQueued(0);
        setStatus("已暂停上传，请选择同步方向");
      }
      setPending(null);
      setFailure(null);
    },
  };
}

const SyncContext = createContext<ReturnType<typeof useSyncController> | null>(null);
export const useSettingsSync = () => useContext(SyncContext)!;

export default function SettingsAutoSync({ children }: { children: ReactNode }) {
  return <SyncContext.Provider value={useSyncController()}>{children}</SyncContext.Provider>;
}

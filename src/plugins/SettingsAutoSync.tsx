import { useEffect, useRef } from "react";
import { useStore } from "../store";
import { useHost } from "./HostContext";
import {
  applySettings,
  availableInDoc,
  collectSettings,
  loadRepo,
  pullFromRepo,
  pushToRepo,
  readRepo,
  readScope,
  saveRepo,
} from "./settingsTransfer";

/** 本会话是否已经因为自动同步重载过，避免两台设备互相拉取造成重载循环。 */
const RELOAD_GUARD = "hghub.sync.autoApplied";
/** 自动同步重载前记住当前页签，重载后回到原处，不要把人弹回启动页。 */
const RESUME_TAB = "hghub.sync.resumeTab";

/**
 * 自动同步：挂在应用根部，不依赖设置页是否打开。
 * - 启动后拉取一次仓库，只有远端比本机上次推送更新时才覆盖并重载；
 * - 设置改动 30 秒后自动推送。
 */
export default function SettingsAutoSync() {
  const app = useStore();
  const host = useHost();
  const plugins = useRef(host.plugins);
  plugins.current = host.plugins;
  const library = useRef(host.library);
  library.current = host.library;
  const coversReady = useRef(host.coversReady);
  coversReady.current = host.coversReady;
  const pushing = useRef(false);

  // 启动时拉取
  useEffect(() => {
    if (sessionStorage.getItem(RELOAD_GUARD)) return;
    let live = true;
    let retry: number | undefined;
    const timer = window.setTimeout(() => {
      const pull = async () => {
        try {
          /* 启动时的收藏封面重建还没完成：此时回灌仓库会先把旧封面写回来，
             等 HostContext 报到 coversReady 再拉取。 */
          if (!coversReady.current) {
            if (live) retry = window.setTimeout(() => void pull(), 500);
            return;
          }
          // 走带副本兜底的读取：leveldb 尾部损坏时 localStorage 里可能没有地址
          const repo = await loadRepo();
          if (!repo.auto || !repo.url.trim() || !repo.token.trim() || !live) return;
          const pulled = await pullFromRepo(repo.url.trim(), repo.token.trim());
          if (!pulled || !live) return;
          // 远端就是本机上次推上去的内容时什么都不做
          if (!pulled.doc.exportedAt || pulled.doc.exportedAt <= (repo.lastPushAt || 0)) return;
          /* sessionStorage 的 guard 只活到本次关窗，进程重启后又是一张白纸 ——
             于是「远端那份文档」每次启动都被当成新内容，应用后整页重载。
             这里再按文档的 exportedAt 记一个持久标记：同一份文档只自动应用一次。 */
          if (pulled.doc.exportedAt <= Number(localStorage.getItem("hghub.sync.autoAppliedAt") || 0)) return;
          const chosen = availableInDoc(pulled.doc);
          if (!chosen.length) return;
          const result = await applySettings(pulled.doc, chosen, plugins.current, library.current, pulled.codes, pulled.covers);
          /* 关键：应用完必须把「远端这份文档就是本机现在的状态」记下来。
             以前只记了 RELOAD_GUARD，lastPushAt 一直是 0，于是每次启动都会
             重新判定「远端更新」→ 应用 → 重载，启动四五秒后整页刷新一次，
             用户点去别的页也会被弹回启动页。 */
          await saveRepo({
            ...repo,
            ...(result.applied.length ? {} : { lastPushAt: pulled.doc.exportedAt }),
            lastSyncAt: Date.now(),
          });
          if (!result.applied.length) return;
          localStorage.setItem("hghub.sync.autoAppliedAt", String(pulled.doc.exportedAt));
          sessionStorage.setItem(RELOAD_GUARD, "1");
          sessionStorage.setItem(RESUME_TAB, app.tab);
          window.location.reload();
        } catch {
          /* 自动同步失败保持静默，用户可以在设置页手动同步看具体报错 */
        }
      };
      void pull();
    }, 3000);
    return () => {
      live = false;
      window.clearTimeout(timer);
      if (retry) window.clearTimeout(retry);
    };
  }, []);

  // 设置改动 30 秒后推送
  const signature = JSON.stringify([
    app.theme,
    app.startPage,
    app.muteOnStartup,
    app.volume,
    host.prefs,
    // 收藏变化和封面重建都要触发同步，但不把观看进度算进签名
    host.library
      .filter((entry) => entry.favorite)
      .map((entry) => `${entry.pluginId}:${entry.mediaId}:${entry.customCover?.length || 0}`)
      .sort()
      .join("|"),
    /* 插件安装/升级/启停也要触发自动上传：以前只盯设置项，电脑升级了插件不会推到仓库，
       手机同步时拉到的还是旧版源码（MissAV 0.6.26 检索修复传不过去）。 */
    host.plugins
      .map((plugin) => `${plugin.meta.id}:${plugin.meta.version}:${plugin.enabled ? 1 : 0}`)
      .sort()
      .join("|"),
  ]);
  const baseline = useRef<string | null>(null);
  useEffect(() => {
    /* 首次渲染时片库和插件还是空数组，等宿主与旧封面重建都完成后，
       才能把当前状态记为基线；否则启动加载本身会被误判成一次设置改动。 */
    if (!host.ready || !host.coversReady) return;
    if (baseline.current === null) {
      baseline.current = signature;
      return;
    }
    if (baseline.current === signature) return;
    baseline.current = signature;
    const repo = readRepo();
    if (!repo.auto || !repo.url.trim() || !repo.token.trim()) return;
    const timer = window.setTimeout(() => {
      if (pushing.current) return;
      pushing.current = true;
      void (async () => {
        try {
          const scope = readScope();
          if (!scope.length) return;
          const doc = await collectSettings(scope, plugins.current, library.current);
          await pushToRepo(repo.url.trim(), repo.token.trim(), doc, plugins.current, library.current);
          await saveRepo({ ...repo, lastSyncAt: Date.now(), lastPushAt: doc.exportedAt });
        } catch {
          /* 静默失败，手动同步时会给出原因 */
        } finally {
          pushing.current = false;
        }
      })();
    }, 30_000);
    return () => window.clearTimeout(timer);
  }, [host.ready, host.coversReady, signature]);

  return null;
}

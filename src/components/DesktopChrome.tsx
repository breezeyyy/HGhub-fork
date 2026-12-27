import { useEffect, useState, type ReactNode } from "react";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { isTauri } from "@tauri-apps/api/core";
import { useStore, type Tab } from "../store";
import { useHost } from "../plugins/HostContext";
import { APP_VERSION } from "../environment";
import {
  IPin, IClose, IGrid, IGridF, IHome, IHomeF, IMinus, IMoon, IRestore, ISearch, ISettings, ISidebar, ICpu,
  ISquare, ISun, IUser, IUserF, Logo,
} from "../icons";

const appWindow = () => getCurrentWindow();

export function PlaybackWindowActions() {
  const { platform, stack, pop } = useStore();
  const [pinned, setPinned] = useState(false), [pending, setPending] = useState(false), [error, setError] = useState("");
  useEffect(() => { let live = true; void appWindow().isAlwaysOnTop().then(v => { if(live) setPinned(v); }).catch(()=>{}); return()=>{live=false;}; }, []);
  const togglePin = async () => { setPending(true); setError(""); try { await appWindow().setAlwaysOnTop(!pinned); setPinned(!pinned); } catch { setError("窗口置顶设置失败，请重试"); } finally { setPending(false); } };
  const inPlayback = stack[stack.length - 1]?.kind === "media";
  // 播放时右上角的 X 先关播放回到上一页；只有不在播放才真正关窗口。
  const close = () => { if (inPlayback) { pop(); return; } appWindow().close().catch(() => {}); };
  return <div className="win-caption-buttons hg-watch-window-actions">
    {error&&<span role="status" className="hg-window-error">{error}</span>}
    <button aria-label={pinned?"取消窗口置顶":"窗口置顶"} aria-pressed={pinned} disabled={pending} onClick={()=>void togglePin()}><IPin size={17}/></button>
    {platform !== "macos" && <>
    <button aria-label="最小化" onClick={() => appWindow().minimize().catch(() => {})}><IMinus size={16}/></button>
    <button aria-label="最大化或还原" onClick={() => appWindow().toggleMaximize().catch(() => {})}><ISquare size={14}/></button>
    <button className="win-close" aria-label={inPlayback ? "关闭播放" : "关闭窗口"} onClick={close}><IClose size={17}/></button></>}
  </div>;
}



export function DesktopTitleBar({ collapsed, onToggle }: { collapsed: boolean; onToggle: () => void }) {
  const { theme, setTab, platform } = useStore();
  const { setPrefs } = useHost();
  const [maxed, setMaxed] = useState(false);
  /* macOS 原生全屏：红绿灯被系统隐藏，标题栏左侧 84px 让位要收回（见 index.css） */
  const [nativeFs, setNativeFs] = useState(false);

  useEffect(() => {
    if (!isTauri()) return;
    let disposed = false;
    let un: (() => void) | undefined;
    const sync = () => {
      appWindow().isMaximized().then(v => { if (!disposed) setMaxed(v); }).catch(() => {});
      appWindow().isFullscreen().then(v => { if (!disposed) setNativeFs(v); }).catch(() => {});
    };
    sync();
    appWindow().onResized(sync)
      .then((f: () => void) => { if (disposed) f(); else un = f; }).catch(() => {});
    return () => { disposed = true; un?.(); };
  }, []);

  return (
    <header className={`win-titlebar ${nativeFs ? "is-native-fs" : ""}`} data-tauri-drag-region
      onDoubleClick={(e) => { if (isTauri() && !(e.target as HTMLElement).closest("button")) appWindow().toggleMaximize().catch(() => {}); }}>
      <div className="win-wordmark" data-tauri-drag-region>
        <Logo size={24} />
        <span>HG<span className="win-wordmark-light">hub</span></span>
      </div>
      <button className="win-caption-tool" aria-expanded={!collapsed} aria-label={collapsed ? "展开侧栏" : "收起侧栏"} onClick={onToggle}>
        <ISidebar size={17} strokeWidth={1.7} />
      </button>
      <div className="win-drag-region" data-tauri-drag-region />
      <button className="win-caption-tool" aria-label="切换外观" onClick={() => setPrefs({ themeMode: theme === "dark" ? "light" : "dark" })}>
        {theme === "dark" ? <ISun size={17} strokeWidth={1.7} /> : <IMoon size={17} strokeWidth={1.7} />}
      </button>
      <button className="win-caption-tool" aria-label="搜索" onClick={() => setTab("search")}>
        <ISearch size={17} strokeWidth={1.7} />
      </button>
      {/* macOS 用系统自带的红绿灯（titleBarStyle: Overlay），不画自绘按钮 */}
      {isTauri() && platform !== "macos" && (
        <div className="win-caption-buttons">
          <button aria-label="最小化" onClick={() => appWindow().minimize().catch(() => {})}><IMinus size={15} strokeWidth={1.5} /></button>
          <button aria-label={maxed ? "还原" : "最大化"} onClick={() => appWindow().toggleMaximize().catch(() => {})}>
            {maxed ? <IRestore size={14} strokeWidth={1.5} /> : <ISquare size={14} strokeWidth={1.5} />}
          </button>
          <button className="win-close" aria-label="关闭" onClick={() => appWindow().close().catch(() => {})}><IClose size={16} strokeWidth={1.5} /></button>
        </div>
      )}
    </header>
  );
}

export function DesktopRail({ collapsed, extra }: { collapsed: boolean; extra?: ReactNode }) {
  const { tab, setTab, push, platform, stack } = useStore();
  const { prefs } = useHost();
  /* 从侧栏进入的栈页（排行榜 / 设置）接管高亮，否则「我的」会一直亮着，看起来不像独立页面 */
  const top = stack[stack.length - 1];
  const railPage = top?.kind === "settings" ? "settings" : top?.kind === "plugins" ? "plugins" : null;
  const onTab = (key: Tab | "search") => !railPage && tab === key;
  /* 侧栏只渲染设置里可配置的四个按钮（首页/分类/插件中心/设置）；「搜索」固定在顶部、「我的片库」固定在底部 */
  const desktopOrder = prefs.shortcutOrder.filter((id): id is "home" | "category" | "plugins" | "settings" =>
    (id === "home" || id === "category" || id === "plugins" || id === "settings") && !prefs.shortcutHiddenDesktop.includes(id));
  const order: ("home" | "category" | "plugins" | "settings")[] = desktopOrder.length ? desktopOrder : ["home", "category", "plugins", "settings"];
  return (
    <nav className={`win-sidebar ${collapsed ? "is-compact" : ""}`} aria-label="主导航">
      <div className="win-sidebar-inner">
        <button className={`win-search-launch ${onTab("search") ? "is-selected" : ""}`}
          onClick={() => setTab("search")} aria-label="搜索" aria-keyshortcuts="/" aria-current={onTab("search") ? "page" : undefined} title="搜索 (/)">
          <ISearch size={19} strokeWidth={1.7} />
          <span className="win-nav-copy">搜索作品</span>
          <kbd className="win-nav-key">/</kbd>
        </button>
        <div className="win-nav-items">
          {order.map(id => {
            if (id === "home" || id === "category") {
              const label = id === "home" ? "首页" : "分类";
              const Icon = id === "home" ? IHome : IGrid, Filled = id === "home" ? IHomeF : IGridF;
              return (
                <button key={id} aria-label={label} title={collapsed ? label : undefined} aria-current={onTab(id) ? "page" : undefined}
                  className={`win-nav-item ${onTab(id) ? "is-selected" : ""}`}
                  onClick={() => setTab(id)}>
                  <span className="win-nav-symbol">{onTab(id) ? <Filled size={21} /> : <Icon size={21} strokeWidth={1.7} />}</span>
                  <span className="win-nav-copy">{label}</span>
                </button>
              );
            }
            const isPlugins = id === "plugins";
            return (
              <button key={id} aria-label={isPlugins ? "插件中心" : "设置"} title={collapsed ? (isPlugins ? "插件中心" : "设置") : undefined} className={`win-nav-item ${railPage === id ? "is-selected" : ""}`}
                aria-current={railPage === id ? "page" : undefined}
                onClick={() => { if (railPage !== id) push({ kind: id }); }}>
                <span className="win-nav-symbol">{isPlugins ? <ICpu size={21} strokeWidth={1.7} /> : <ISettings size={21} strokeWidth={1.7} />}</span>
                <span className="win-nav-copy">{isPlugins ? "插件中心" : "设置"}</span>
              </button>
            );
          })}
        </div>
        {extra && <div className="win-sidebar-extra">{extra}</div>}
        <div className="win-sidebar-bottom">
          <button aria-label="我的" title="我的片库" className={`win-account ${onTab("profile") ? "is-selected" : ""}`} aria-current={onTab("profile") ? "page" : undefined} onClick={() => setTab("profile")}>
            <IUser size={25}/>
            <span className="win-account-copy">
              <strong>我的片库</strong>
              <small>收藏与观看进度</small>
            </span>
          </button>
          <span className="win-sidebar-version">HGhub for {platform === "macos" ? "macOS" : platform === "linux" ? "Linux" : "Windows"} {APP_VERSION}</span>
        </div>
      </div>
    </nav>
  );
}

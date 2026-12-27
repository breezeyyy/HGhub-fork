import { createContext, useCallback, useContext, useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { platform } from "./environment";
import type { SourceStart } from "./plugins/sourceMatching";
import type { ImageRef } from "./plugins/protocol";
export type Tab = "home" | "category" | "search" | "profile";
export type Theme = "dark" | "light";
export type PageInput = { kind: "plugins"; focusId?: string } | { kind: "settings" } | { kind: "detail"; pluginId: string; mediaId: string; playlistId?: string; cover?: ImageRef } | { kind: "media"; pluginId: string; mediaId: string; start?: SourceStart; autoPlay?: boolean } | { kind: "section"; pluginId: string; sectionId: string; title?: string } | { kind: "live"; pluginId: string } | { kind: "articles"; pluginId: string } | { kind: "article"; pluginId: string; articleId: string } | { kind: "feed"; pluginId: string } | { kind: "recommendations"; pluginId: string };
export type Page = PageInput & { key: string };
function read<T>(key: string, fallback: T): T { try { return JSON.parse(localStorage.getItem(key) || "null") ?? fallback; } catch { return fallback; } }
/** 自动模式下的卡片最小宽度（px），决定 4K 屏上一行能放几张。 */
export const CARD_SIZES = [160, 220, 280, 340];
export const CARD_SIZE_LABEL: Record<number, string> = { 160: "紧凑", 220: "标准", 280: "大", 340: "特大" };
function useApplication() {
  const [theme, setTheme] = useState<Theme>(() => read<string>("hpp.theme", "dark") === "light" ? "light" : "dark");
  const [startPage, setStartPage] = useState<Tab>(() => { const value = read<string>("hpp.startPage", "home"); return ["home", "search", "category", "profile"].includes(value) ? value as Tab : "home"; });
  const [cardSize, setCardSize] = useState<number>(() => { const value = read<number>("hpp.cardSize", 220); return CARD_SIZES.includes(value) ? value : 220; });
  const [tab, setTabRaw] = useState<Tab>(startPage), [stack, setStack] = useState<Page[]>([]);
  /** 分类页当前分组与片源，放在全局 store 里，方便桌面侧栏树和内容区共用。 */
  const [categoryGroup, setCategoryGroup] = useState<string | null>(null), [categorySource, setCategorySource] = useState("");
  /** 检索页当前结果来源（"all" 或插件 ID），放在全局 store 里，桌面左侧树和内容区共用。 */
  const [searchSource, setSearchSource] = useState("all");
  /** 前进栈：pop 时把出栈页面存起来，鼠标前进键 / Alt+→ 可以再走回去。 */
  const forwardStack = useRef<Page[]>([]), stackRef = useRef<Page[]>(stack);
  stackRef.current = stack;
  const [muteOnStartup, setMuteOnStartup] = useState(() => read<boolean>("hpp.startMuted", true) !== false);
  const [volume, setVolume] = useState(() => { const v = read("hpp.volume", 0.7); return typeof v === "number" && Number.isFinite(v) ? Math.min(1, Math.max(0, v)) : 0.7; });
  const [watching, setWatching] = useState(false);
  const [muted, setMuted] = useState(muteOnStartup);
  /* 手机端静音时按音量加：原生层会派发 hghub:volume-up（部分 WebView 还会补 keydown），
     自动取消静音；如果应用内音量本身是 0，顺手抬到可听见的水平。 */
  useEffect(() => {
    if (platform !== "android") return;
    const unmute = () => {
      setMuted(false);
      setVolume(current => current > 0.01 ? current : 0.5);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "AudioVolumeUp" || event.key === "VolumeUp") unmute();
    };
    window.addEventListener("hghub:volume-up", unmute);
    window.addEventListener("keydown", onKey);
    return () => { window.removeEventListener("hghub:volume-up", unmute); window.removeEventListener("keydown", onKey); };
  }, []);
  const [theater, setTheater] = useState(false), [fs, setFs] = useState(false), [clean, setClean] = useState(false);
  const [strictSecurity, setStrict] = useState(true), [strictSecurityReady, setSecurityReady] = useState(false), [securityPending, setPending] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => {
    document.documentElement.classList.toggle("theme-light", theme === "light"); document.documentElement.style.colorScheme = theme;
    try { localStorage.setItem("hpp.theme", JSON.stringify(theme)); localStorage.setItem("hpp.startMuted", JSON.stringify(muteOnStartup)); localStorage.setItem("hpp.volume", JSON.stringify(volume)); } catch { setError("无法保存应用偏好"); }
  }, [theme, muteOnStartup, volume]);
  useEffect(() => {
    try { localStorage.setItem("hpp.startPage", JSON.stringify(startPage)); localStorage.setItem("hpp.cardSize", JSON.stringify(cardSize)); }
    catch { setError("无法保存应用偏好"); }
  }, [startPage, cardSize]);
  useEffect(() => { void invoke<{strict_security:boolean}>("app_boot").then(v => { setStrict(v.strict_security); setSecurityReady(true); }).catch(() => setError("无法读取网络设置")); }, []);
  const setStrictSecurity = useCallback(async (strict: boolean) => { setPending(true); try { setStrict(await invoke<boolean>("security_set", { strict })); window.dispatchEvent(new CustomEvent("hpp.sync.changed", { detail: "network" })); } finally { setPending(false); } }, []);
  /* 切页/出栈时同步收掉播放态。留给播放页卸载时的 effect 清理会晚一帧：
     那一帧里侧栏还没挂载，用户会看到「先回到上一页、侧栏再突然弹出来」。 */
  const leavePlaybackState = () => { setWatching(false); setTheater(false); setClean(false); };
  const setTab = useCallback((tab: Tab) => { setTabRaw(tab); setStack([]); forwardStack.current = []; setWatching(false); setTheater(false); setClean(false); }, []);
  const push = useCallback((p: PageInput) => { forwardStack.current = []; setStack(old => [...old, { ...p, key: crypto.randomUUID() }]); }, []);
  const replace = useCallback((p: PageInput) => { forwardStack.current = []; setStack(old => [...old.slice(0, -1), { ...p, key: crypto.randomUUID() }]); }, []);
  const pop = useCallback(() => {
    const old = stackRef.current;
    if (!old.length) return;
    const last = old[old.length - 1];
    forwardStack.current = [...forwardStack.current, last];
    if (last.kind === "media") leavePlaybackState();
    setStack(old.slice(0, -1));
  }, []);
  const forward = useCallback(() => {
    const pending = forwardStack.current;
    if (!pending.length) return;
    const next = pending[pending.length - 1];
    forwardStack.current = pending.slice(0, -1);
    setStack(old => [...old, next]);
  }, []);
  const canForward = useCallback(() => forwardStack.current.length > 0, []);
  return { watching, setWatching, platform, theme, setTheme, startPage, setStartPage, cardSize, setCardSize, tab, setTab, stack, push, replace, pop, forward, canForward, categoryGroup, setCategoryGroup, categorySource, setCategorySource, searchSource, setSearchSource, muteOnStartup, setMuteOnStartup, volume, setVolume, muted, setMuted, theater, setTheater, fs, setFs, clean, setClean, strictSecurity, strictSecurityReady, securityPending, setStrictSecurity, error };
}
const Context = createContext<ReturnType<typeof useApplication>>(null!);
export const useStore = () => useContext(Context);
export function AppProvider({children}: {children: React.ReactNode}) { const value = useApplication(); return <Context.Provider value={value}>{children}</Context.Provider>; }

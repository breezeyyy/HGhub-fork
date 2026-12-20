import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { onPluginAuthFailure, onPluginAuthSuccess, pluginCommand, pluginError, reportTiming, type InstalledPlugin } from "./client";
import type { MediaItem } from "./protocol";
import type { EpisodeProgress, WatchCatalogue } from "./watchStatus";
import { clearMetadataCache } from './metadataCache';
import { emptyUpdateState, pendingUpdates, tickPluginUpdates, type UpdateState } from "./updateClient";

export interface LocalProgress { pluginId: string; mediaId: string; playlistId?: string; episodeId: string; positionSec: number; durationSec?: number; at: number }
export interface LibraryEntry {
  pluginId: string; mediaId: string; item: MediaItem;
  /** 入库时留下的封面快照（顶层单独存一份，不会被后续 item 覆盖）。 */
  cover?: MediaItem["cover"];
  /** 用户指定的本地封面（data URI），优先于来源封面，随收藏一起同步。 */
  customCover?: string;
  favorite: boolean; tracking: boolean; updatedAt: number; favoritedAt?: number; lastProgress?: LocalProgress; latestLabel?: string;
  /** 本地保存的每一集进度，用来在卡片上判断「看过 / 已看完」。 */
  episodeProgress?: EpisodeProgress[];
}
interface WatchMetadata { count: number; catalogue?: WatchCatalogue; at: number }
/** 观看缓存只留最近 300 部 / 约 900KB：localStorage 通常只有 5MB，写满会静默失败。 */
const WATCH_META_MAX_ITEMS = 300;
const WATCH_META_MAX_CHARS = 900_000;
export interface PluginGroup { id: string; name: string; pluginIds: string[] }
/** 卡片封面比例：默认横版 16:9，专门做竖版封面的源可以单独调成 3:4 或海报原生的 2:3。 */
export type CardRatio = "16:9" | "3:4" | "2:3";
export const CARD_RATIOS: CardRatio[] = ["16:9", "3:4", "2:3"];
export const CARD_RATIO_LABEL: Record<CardRatio, string> = {
  "16:9": "16:9 横版",
  "3:4": "3:4 竖版",
  "2:3": "2:3 竖版",
};
/** 转成 CSS 能直接用的写法（`16 / 9`）。 */
export const ratioCss = (ratio: CardRatio) =>
  ratio === "16:9" ? "16 / 9" : ratio === "2:3" ? "2 / 3" : "3 / 4";
/**
 * 卡片最小宽度。16:9 横版比竖版矮一半多，同样宽度看起来会「小一圈」，
 * 所以横版按 1.62 倍放大：标准档 220 → 356，和竖版的大卡观感接近。
 */
export function cardMinFor(size: number, ratio: CardRatio) {
  return Math.round(size * (ratio === "16:9" ? 1.62 : 1));
}
/**
 * 封面填充方式。海报原生比例大多是 2:3，塞进 3:4 的框里用 cover 会上下各裁掉 5% 以上，
 * 看起来就是「没显示全」；竖版一律改成 contain 完整显示，空隙由同一张图放大虚化垫底。
 * 16:9 横版继续用 cover 铺满（横版封面本来就是为它准备的）。
 */
export const coverFitFor = (ratio: CardRatio): "cover" | "contain" => ratio === "16:9" ? "cover" : "contain";
/** 某个源的卡片比例：自己设了就用自己，否则跟随全局默认。 */
export function cardRatioFor(prefs: Preferences, pluginId?: string): CardRatio {
  const own = pluginId ? prefs.cardRatioBySource[pluginId] : undefined;
  return own && own !== "auto" ? own : prefs.cardRatio;
}
export const palettes = { 蓝: "#327be8", 青绿: "#009981", 紫: "#8655df", 橙: "#ed791b", 粉: "#dc488c" };
export type NavShortcutId = "home" | "search" | "category" | "plugins" | "profile" | "settings";
/** 可排序/显隐的快捷按钮。电脑端「搜索」固定在顶部、「我的片库」固定在底部，不参与设置。 */
export const NAV_SHORTCUTS: { id: NavShortcutId; label: string }[] = [
  { id: "home", label: "首页" },
  { id: "search", label: "搜索" },
  { id: "category", label: "分类" },
  { id: "plugins", label: "插件中心" },
  { id: "profile", label: "我的片库" },
  { id: "settings", label: "设置" },
];
export const NAV_SHORTCUT_IDS = NAV_SHORTCUTS.map(item => item.id);
export const DEFAULT_SHORTCUT_ORDER: NavShortcutId[] = ["home", "search", "category", "plugins", "profile", "settings"];
export const DEFAULT_HIDDEN_MOBILE: NavShortcutId[] = ["plugins", "settings"];
export const DEFAULT_HIDDEN_DESKTOP: NavShortcutId[] = [];

export interface Preferences {
  themeMode: "system" | "dark" | "light";
  colorSource: "dynamic" | "preset" | "custom";
  palette: keyof typeof palettes;
  dynamicColor: string;
  customColor: string;
  glass: "off" | "light" | "medium" | "strong";
  autoHideTabBar: boolean;
  /** 电脑端收藏页手动拖动后的卡片顺序（libraryKey 列表），空表示按收藏时间倒序。 */
  favoriteOrder: string[];
  /** 快捷按钮顺序（手机底栏与电脑侧栏共用）；隐藏项按平台分开存，避免设置同步后把另一端的按钮隐藏掉。 */
  shortcutOrder: NavShortcutId[];
  shortcutHiddenMobile: NavShortcutId[];
  shortcutHiddenDesktop: NavShortcutId[];
  homeMode: "all" | "single" | "multiple"; homeIds: string[]; order: string[]; hiddenHomeIds: string[]; hiddenSections: string[]; sectionOrder: Record<string, string[]>; searchMode: "all" | "single" | "multiple"; searchIds: string[]; searchGroupId: string; mature: boolean; playbackFallback: boolean; autoNext: boolean; homeAutoPlay: boolean; groups: PluginGroup[]; chipOrder: string[]; sourceOrder: string[]; blacklist: string[]; cardRatio: CardRatio; cardRatioBySource: Record<string, CardRatio | "auto"> }
const defaults: Preferences = {
  themeMode: "dark", colorSource: "preset", palette: "蓝", dynamicColor: palettes.蓝,
  customColor: palettes.蓝, glass: "medium", autoHideTabBar: true, favoriteOrder: [],
  shortcutOrder: DEFAULT_SHORTCUT_ORDER, shortcutHiddenMobile: DEFAULT_HIDDEN_MOBILE, shortcutHiddenDesktop: DEFAULT_HIDDEN_DESKTOP,
  homeMode: "all", homeIds: [], order: [], hiddenHomeIds: [], hiddenSections: [], sectionOrder: {}, searchMode: "all", searchIds: [], searchGroupId: "", mature: false, playbackFallback: true, autoNext: true, homeAutoPlay: true, groups: [], chipOrder: [], sourceOrder: [], blacklist: [], cardRatio: "16:9", cardRatioBySource: {} };
function readPreferences(): Preferences {
  try {
    const raw = JSON.parse(localStorage.getItem("hpp.preferences") || "{}"), p = { ...defaults };
    p.themeMode = ["system", "dark", "light"].includes(raw.themeMode) ? raw.themeMode :
      localStorage.getItem("hpp.theme") === '"light"' ? "light" : "dark";
    if (["dynamic", "preset", "custom"].includes(raw.colorSource)) p.colorSource = raw.colorSource;
    if (typeof raw.palette === "string" && Object.prototype.hasOwnProperty.call(palettes, raw.palette)) p.palette = raw.palette as keyof typeof palettes;
    for (const key of ["dynamicColor", "customColor"] as const)
      if (typeof raw[key] === "string" && /^#[0-9a-f]{6}$/i.test(raw[key])) p[key] = raw[key];
    if (["off", "light", "medium", "strong"].includes(raw.glass)) p.glass = raw.glass;
    p.autoHideTabBar = raw.autoHideTabBar !== false;
    if (Array.isArray(raw.favoriteOrder)) p.favoriteOrder = [...new Set<string>(raw.favoriteOrder.filter((v: unknown) => typeof v === "string"))];
    const navIds = new Set<string>(NAV_SHORTCUT_IDS);
    if (Array.isArray(raw.shortcutOrder)) {
      const list = raw.shortcutOrder.filter((v: unknown): v is NavShortcutId => typeof v === "string" && navIds.has(v));
      p.shortcutOrder = [...new Set([...list, ...DEFAULT_SHORTCUT_ORDER.filter(id => !list.includes(id))])];
    }
    for (const key of ["shortcutHiddenMobile", "shortcutHiddenDesktop"] as const) {
      if (Array.isArray(raw[key])) p[key] = [...new Set<string>(raw[key].filter((v: unknown) => typeof v === "string" && navIds.has(v)))] as NavShortcutId[];
    }
    for (const key of ["homeMode", "searchMode"] as const) if (["all", "single", "multiple"].includes(raw[key])) p[key] = raw[key];
    for (const key of ["homeIds", "searchIds", "order", "hiddenHomeIds", "hiddenSections", "chipOrder", "sourceOrder", "blacklist"] as const) if (Array.isArray(raw[key])) p[key] = [...new Set<string>(raw[key].filter((v: unknown) => typeof v === "string"))];
    if (raw.sectionOrder && typeof raw.sectionOrder === "object" && !Array.isArray(raw.sectionOrder)) p.sectionOrder = Object.fromEntries(Object.entries(raw.sectionOrder).filter(([,v]) => Array.isArray(v)).map(([id,v]) => [id, [...new Set((v as unknown[]).filter((id): id is string => typeof id === "string"))]]));
    if (typeof raw.searchGroupId === "string") p.searchGroupId = raw.searchGroupId;
    if (raw.cardRatio === "3:4" || raw.cardRatio === "16:9" || raw.cardRatio === "2:3") p.cardRatio = raw.cardRatio;
    if (raw.cardRatioBySource && typeof raw.cardRatioBySource === "object" && !Array.isArray(raw.cardRatioBySource)) {
      p.cardRatioBySource = Object.fromEntries(Object.entries(raw.cardRatioBySource)
        .filter(([, v]) => v === "16:9" || v === "3:4" || v === "2:3" || v === "auto") as [string, CardRatio | "auto"][]);
    }
    p.mature = raw.mature === true; p.playbackFallback = raw.playbackFallback !== false; p.autoNext = raw.autoNext !== false; p.homeAutoPlay = raw.homeAutoPlay !== false;
    if (Array.isArray(raw.groups)) p.groups = raw.groups
      .filter((g: unknown): g is PluginGroup => !!g && typeof g === "object" && typeof (g as PluginGroup).id === "string" && typeof (g as PluginGroup).name === "string")
      .map((g: PluginGroup) => ({ id: g.id, name: g.name, pluginIds: Array.isArray(g.pluginIds) ? [...new Set<string>(g.pluginIds.filter((v: unknown) => typeof v === "string"))] : [] }));
    return p;
  } catch { return defaults; }
}
/** 冷启动先用上次的插件列表把界面画出来，`list` 在后台重新校验。 */
function readCachedPlugins(): InstalledPlugin[] {
  try {
    const raw = JSON.parse(localStorage.getItem("hpp.plugins") || "[]");
    return Array.isArray(raw) ? raw.filter(p => p && typeof p === "object" && p.meta?.id) : [];
  } catch { return []; }
}
const Ctx = createContext<{
  watchMetadata: Record<string, WatchMetadata>;
  observeWatchMetadata: (items: { pluginId: string; item: MediaItem; catalogue?: WatchCatalogue }[]) => void;
  plugins: InstalledPlugin[]; sources: InstalledPlugin[]; library: LibraryEntry[]; error: string; ready: boolean;
  reload: () => Promise<void>; refreshLibrary: () => Promise<void>; prefs: Preferences; setPrefs: (p: Partial<Preferences>) => void;
  put: (pluginId: string, item: MediaItem, changes?: { favorite?: boolean; tracking?: boolean; latestLabel?: string; customCover?: string }) => Promise<void>;
  authPrompt: { id: string; message: string } | null; clearAuth: () => void;
  updates: UpdateState; refreshUpdates: () => Promise<void>;
}>(null!);
export const useHost = () => useContext(Ctx);
export const libraryKey = (pluginId: string, mediaId: string) => JSON.stringify([pluginId, mediaId]);
export function HostProvider({ children }: { children: React.ReactNode }) {
  const [cached] = useState(readCachedPlugins);
  const [plugins, setPlugins] = useState<InstalledPlugin[]>(cached), [library, setLibrary] = useState<LibraryEntry[]>([]), [error, setError] = useState("");
  // 缓存可以先画，但首页要等真正的 list() 回来才能起播，否则会拿过期片源去请求。
  const [ready, setReady] = useState(false);
  const [authPrompt, setAuthPrompt] = useState<{ id: string; message: string } | null>(null);
  const [updates, setUpdates] = useState(emptyUpdateState), startup = useRef<Promise<UpdateState> | null>(null), updateBusy = useRef(false);
  const refreshUpdates = useCallback(async () => { setUpdates(await pluginCommand<UpdateState>("updates.state")); }, []);
  useEffect(() => {
    let live = true;
    // StrictMode can subscribe twice; one host startup operation belongs to this app lifetime.
    if (!startup.current) startup.current = pluginCommand<UpdateState>("updates.startup", { requestId: crypto.randomUUID() });
    void startup.current.then(state => { if (live) setUpdates(state); }).catch(e => { if (live) setError(pluginError(e)); });
    const changed = () => { void refreshUpdates().catch(e => setError(pluginError(e))); };
    window.addEventListener("hpp.updates.changed", changed);
    return () => { live = false; window.removeEventListener("hpp.updates.changed", changed); };
  }, [refreshUpdates]);
  useEffect(() => {
    if (!updates.policy.autoInstall || !pendingUpdates(updates).length) return;
    let live = true;
    const tick = async () => {
      if (updateBusy.current) return; updateBusy.current = true;
      try { const state = await tickPluginUpdates(); if (live) setUpdates(state); }
      catch (e) { if (live) setError(pluginError(e)); } finally { updateBusy.current = false; }
    };
    const timer = window.setInterval(() => void tick(), 5000);
    const idle = () => { void tick(); };
    window.addEventListener("hpp.playback.idle", idle);
    return () => { live = false; clearInterval(timer); window.removeEventListener("hpp.playback.idle", idle); };
  }, [updates.policy.autoInstall, updates.items.map(i => `${i.id}:${i.status}:${i.version}`).join("|")]);
  const [prefs, setPreferences] = useState<Preferences>(readPreferences);
  const setPrefs = useCallback((p: Partial<Preferences>) => setPreferences(old => ({ ...old, ...p })), []);
  useEffect(() => { try { localStorage.setItem("hpp.preferences", JSON.stringify(prefs)); } catch { setError("无法保存显示偏好"); } }, [prefs]);
  const libraryRevision = useRef(0);
  const refreshLibrary = useCallback(async () => {
    const revision = ++libraryRevision.current;
    const updated = await pluginCommand<LibraryEntry[]>("library.list");
    // 片库刷新可能并发（播放中 5 秒一次保存 + 收藏操作），只用最后一次的结果。
    if (revision === libraryRevision.current) setLibrary(updated);
  }, []);
  const [watchMetadata, setWatchMetadata] = useState<Record<string, WatchMetadata>>(() => {
    try { return JSON.parse(localStorage.getItem("hpp.watchMetadata.v1") || "{}") || {}; }
    catch { return {}; }
  });
  /** 卡片只拿到 episodeCount，选集和完成度要等详情回来。这里顺手把已知的集数/目录记住，
      下次打开列表页就能直接判断「已看完」，不用再拉一次详情。 */
  const observeWatchMetadata = useCallback((items: { pluginId: string; item: MediaItem; catalogue?: WatchCatalogue }[]) => {
    setWatchMetadata(old => {
      let next = old;
      for (const { pluginId, item, catalogue } of items) {
        const key = libraryKey(pluginId, item.id);
        const previous = next[key];
        const count = Math.max(previous?.count || 0, item.episodeCount || 0,
          catalogue?.numbered.length ?? 0, ...(catalogue?.routes.map(route => route.keys.length) ?? []));
        /* 超长目录只记集数，目录随时能从详情重算，没必要为它占掉缓存。 */
        const tooBig = !!catalogue && catalogue.routes.reduce((sum, route) => sum + route.keys.length, 0) > 1000;
        const savedCatalogue = tooBig ? undefined : (catalogue ?? previous?.catalogue);
        const same = previous?.count === count
          && JSON.stringify(previous?.catalogue ?? null) === JSON.stringify(savedCatalogue ?? null);
        if ((!count && !savedCatalogue) || same) continue;
        const current: WatchMetadata = { count, catalogue: savedCatalogue, at: Date.now() };
        if (next === old) next = { ...old };
        next[key] = current;
      }
      return next;
    });
  }, []);
  useEffect(() => {
    /* 内存里保留全量，落盘时按最近访问裁剪：界面不受影响，缓存也不会撑爆配额。 */
    let keys = Object.keys(watchMetadata).sort((a, b) => (watchMetadata[b].at || 0) - (watchMetadata[a].at || 0));
    if (keys.length > WATCH_META_MAX_ITEMS) keys = keys.slice(0, WATCH_META_MAX_ITEMS);
    const serialize = () => JSON.stringify(Object.fromEntries(keys.map(key => [key, watchMetadata[key]])));
    let payload = serialize();
    while (payload.length > WATCH_META_MAX_CHARS && keys.length > 20) {
      keys = keys.slice(0, Math.floor(keys.length * 0.7));
      payload = serialize();
    }
    try { localStorage.setItem("hpp.watchMetadata.v1", payload); } catch { /* 只是缓存，存不下就算了 */ }
  }, [watchMetadata]);
  const reload = useCallback(async () => {
    const started = performance.now();
    try {
      const list = await pluginCommand<InstalledPlugin[]>("list");
      setPlugins(list); setError("");
      // 缓存整份列表，下次冷启动先画这个，再等这次校验。
      try { localStorage.setItem("hpp.plugins", JSON.stringify(list)); } catch { /* 存不下就算了 */ }
      reportTiming("perf", `插件列表 ${Math.round(performance.now() - started)}ms / ${list.length} 个`);
    }
    catch (e) {
      setError(pluginError(e));
      // list 失败时不能让过期缓存继续冒充可用片源。
      try { localStorage.removeItem("hpp.plugins"); } catch { /* ignore */ }
      setPlugins([]);
    } finally { setReady(true); }
  }, []);
  useEffect(() => {
    void reload(); void refreshLibrary().catch(e => setError(pluginError(e)));
    const changed = () => { clearMetadataCache(); void reload(); void refreshLibrary().catch(e => setError(pluginError(e))); };
    window.addEventListener("hpp.changed", changed); return () => window.removeEventListener("hpp.changed", changed);
  }, [reload, refreshLibrary]);
  useEffect(() => onPluginAuthFailure(f => { clearMetadataCache(); if (!f.silent) setAuthPrompt(f); }), []);
  useEffect(() => onPluginAuthSuccess(id => { clearMetadataCache(); setAuthPrompt(old => old?.id === id ? null : old); }), []);
  /* 黑名单里的源一律不参与任何浏览/搜索；即使它因为订阅刷新被重新装回来也看不见。
     真正“移除”是在加入黑名单时调用 remove，连本地存储一起清掉。 */
  const sources = useMemo(() => plugins.filter(p => p.enabled && p.meta.kind !== "resolver" && !prefs.blacklist.includes(p.meta.id) && ["ready", "unloaded"].includes(p.status) && (prefs.mature || !p.meta.mature)).sort((a,b) => {
    const index = (id: string) => { const n=prefs.order.indexOf(id);return n<0?10000:n; }; return index(a.meta.id)-index(b.meta.id);
  }), [plugins, prefs]);
  const put = useCallback(async (pluginId: string, item: MediaItem, changes: { favorite?: boolean; tracking?: boolean; latestLabel?: string; customCover?: string } = {}) => { await pluginCommand("library.put", { pluginId, item, ...changes }); await refreshLibrary(); }, [refreshLibrary]);
  return <Ctx.Provider value={{ watchMetadata, observeWatchMetadata, plugins, sources, library, error, ready, reload, refreshLibrary, prefs, setPrefs, put, authPrompt, clearAuth: () => setAuthPrompt(null), updates, refreshUpdates }}>{children}</Ctx.Provider>;
}

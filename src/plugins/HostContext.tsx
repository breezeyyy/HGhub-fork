import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { onPluginAuthFailure, onPluginAuthSuccess, pluginCommand, pluginError, reportTiming, type InstalledPlugin } from "./client";
import type { MediaItem } from "./protocol";
import { clearMetadataCache } from './metadataCache';
import { emptyUpdateState, pendingUpdates, tickPluginUpdates, type UpdateState } from "./updateClient";

export interface LocalProgress { pluginId: string; mediaId: string; playlistId?: string; episodeId: string; positionSec: number; durationSec?: number; at: number }
export interface LibraryEntry {
  pluginId: string; mediaId: string; item: MediaItem;
  /** 入库时留下的封面快照（顶层单独存一份，不会被后续 item 覆盖）。 */
  cover?: MediaItem["cover"];
  /** 用户指定的本地封面（data URI），优先于来源封面，随收藏一起同步。 */
  customCover?: string;
  favorite: boolean; tracking: boolean; updatedAt: number; lastProgress?: LocalProgress; latestLabel?: string;
}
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
export interface Preferences { homeMode: "all" | "single" | "multiple"; homeIds: string[]; order: string[]; hiddenHomeIds: string[]; hiddenSections: string[]; sectionOrder: Record<string, string[]>; searchMode: "all" | "single" | "multiple"; searchIds: string[]; searchGroupId: string; mature: boolean; playbackFallback: boolean; autoNext: boolean; homeAutoPlay: boolean; groups: PluginGroup[]; chipOrder: string[]; sourceOrder: string[]; blacklist: string[]; cardRatio: CardRatio; cardRatioBySource: Record<string, CardRatio | "auto"> }
const defaults: Preferences = { homeMode: "all", homeIds: [], order: [], hiddenHomeIds: [], hiddenSections: [], sectionOrder: {}, searchMode: "all", searchIds: [], searchGroupId: "", mature: false, playbackFallback: true, autoNext: true, homeAutoPlay: true, groups: [], chipOrder: [], sourceOrder: [], blacklist: [], cardRatio: "16:9", cardRatioBySource: {} };
function readPreferences(): Preferences {
  try {
    const raw = JSON.parse(localStorage.getItem("hpp.preferences") || "{}"), p = { ...defaults };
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
const Ctx = createContext<{
  plugins: InstalledPlugin[]; sources: InstalledPlugin[]; library: LibraryEntry[]; error: string; ready: boolean;
  reload: () => Promise<void>; refreshLibrary: () => Promise<void>; prefs: Preferences; setPrefs: (p: Partial<Preferences>) => void;
  put: (pluginId: string, item: MediaItem, changes?: { favorite?: boolean; tracking?: boolean; latestLabel?: string; customCover?: string }) => Promise<void>;
  authPrompt: { id: string; message: string } | null; clearAuth: () => void;
  updates: UpdateState; refreshUpdates: () => Promise<void>;
}>(null!);
export const useHost = () => useContext(Ctx);
export const libraryKey = (pluginId: string, mediaId: string) => JSON.stringify([pluginId, mediaId]);
export function HostProvider({ children }: { children: React.ReactNode }) {
  const [plugins, setPlugins] = useState<InstalledPlugin[]>([]), [library, setLibrary] = useState<LibraryEntry[]>([]), [error, setError] = useState(""), [ready, setReady] = useState(false);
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
  const refreshLibrary = useCallback(async () => { setLibrary(await pluginCommand<LibraryEntry[]>("library.list")); }, []);
  const reload = useCallback(async () => {
    const started = performance.now();
    try {
      const list = await pluginCommand<InstalledPlugin[]>("list");
      setPlugins(list); setError("");
      reportTiming("perf", `插件列表 ${Math.round(performance.now() - started)}ms / ${list.length} 个`);
    }
    catch (e) { setError(pluginError(e)); } finally { setReady(true); }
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
  return <Ctx.Provider value={{ plugins, sources, library, error, ready, reload, refreshLibrary, prefs, setPrefs, put, authPrompt, clearAuth: () => setAuthPrompt(null), updates, refreshUpdates }}>{children}</Ctx.Provider>;
}

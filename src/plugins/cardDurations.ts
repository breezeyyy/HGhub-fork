import { useSyncExternalStore } from "react";

/** 预览揭示的视频时长：列表没带 durationSec 的源，预览拿到后记住，卡片继续显示。 */
const STORAGE_KEY = "hpp.cardDurations.v1";
const LIMIT = 256;
const listeners = new Set<() => void>();
let cache: Record<string, number> | null = null;
let persistTimer: number | undefined;

function load() {
  if (cache) return cache;
  try {
    const raw = JSON.parse(localStorage.getItem(STORAGE_KEY) || "{}");
    cache = raw && typeof raw === "object" && !Array.isArray(raw)
      ? Object.fromEntries(Object.entries(raw).filter((entry): entry is [string, number] =>
        typeof entry[0] === "string" && typeof entry[1] === "number" && Number.isFinite(entry[1]) && entry[1] > 0))
      : {};
  } catch { cache = {}; }
  return cache;
}

function persist() {
  if (persistTimer !== undefined) window.clearTimeout(persistTimer);
  persistTimer = window.setTimeout(() => {
    persistTimer = undefined;
    try { localStorage.setItem(STORAGE_KEY, JSON.stringify(load())); } catch { /* 配额满时只保留本次会话 */ }
  }, 400);
}

export const cardDurationKey = (pluginId: string, mediaId: string, episodeId?: string) =>
  episodeId ? `${pluginId}|${mediaId}|${episodeId}` : `${pluginId}|${mediaId}`;

export function rememberCardDuration(key: string, seconds: number) {
  if (!Number.isFinite(seconds) || seconds <= 0) return;
  const value = Math.round(seconds), map = load();
  if (map[key] === value) return;
  map[key] = value;
  const keys = Object.keys(map);
  if (keys.length > LIMIT) for (const stale of keys.slice(0, keys.length - LIMIT)) delete map[stale];
  for (const listener of listeners) listener();
  persist();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function useRememberedDuration(key?: string) {
  return useSyncExternalStore(subscribe, () => key ? load()[key] : undefined, () => undefined);
}

import { releaseMedia, type PreparedMedia } from "./client";
import { STOP_PREVIEWS } from "./previewBus";

/** 预览的 media.prepare 结果短期缓存：重复点同一张卡不必再解析一次。
 *  会话由缓存持有，到期、切换页面/进播放页（STOP_PREVIEWS）或插件变化时统一释放。 */
const TTL_MS = 45_000;
const MAX_ENTRIES = 8;
type Entry = { prepared: PreparedMedia; expiresAt: number; timer: number };
const entries = new Map<string, Entry>();

function release(key: string) {
  const entry = entries.get(key);
  if (!entry) return;
  entries.delete(key);
  window.clearTimeout(entry.timer);
  releaseMedia(entry.prepared.sessionId);
}

export function previewPrepareKey(pluginId: string, revision: string | undefined, mediaId: string, episodeId: string | undefined, playlistId: string | undefined, maxHeight?: number) {
  return [pluginId, revision || "", mediaId, episodeId || "", playlistId || "", maxHeight ?? ""].join("|");
}

export function getPreparedPreview(key: string): PreparedMedia | null {
  const entry = entries.get(key);
  if (!entry) return null;
  if (Date.now() >= entry.expiresAt) {
    release(key);
    return null;
  }
  return entry.prepared;
}

export function storePreparedPreview(key: string, prepared: PreparedMedia) {
  release(key);
  while (entries.size >= MAX_ENTRIES) {
    const oldest = entries.keys().next().value;
    if (oldest === undefined) break;
    release(oldest);
  }
  const now = Date.now();
  const expiresAt = Math.min(now + TTL_MS, prepared.playback?.expiresAt && prepared.playback.expiresAt > now ? prepared.playback.expiresAt : Number.POSITIVE_INFINITY);
  const timer = window.setTimeout(() => release(key), Math.max(1000, expiresAt - now));
  entries.set(key, { prepared, expiresAt, timer });
}

export function clearPreparedPreviews() {
  for (const key of [...entries.keys()]) release(key);
}

if (typeof window !== "undefined") {
  window.addEventListener(STOP_PREVIEWS, clearPreparedPreviews);
  window.addEventListener("hpp.changed", clearPreparedPreviews);
}

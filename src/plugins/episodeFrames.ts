import Hls from "hls.js";
import workerPath from "hls.js/dist/hls.worker.js?url";
import { pluginCommand, releaseMedia, type PreparedMedia } from "./client";
import { hlsPlaybackPath } from "./mediaCapabilities";

/**
 * 分集封面兜底：有些源的分集只有标题没有 thumbnail（例如 51吃瓜 单篇文章多段视频），
 * 详情页每集都只能显示同一张主封面。这里在卡片滚进视口时，静默准备一次播放会话、
 * 离屏拉一帧画面画进 canvas 转成 dataURL 当分集封面。
 *
 * 约束：
 * - 只在分集卡片可见时排队，同时最多 2 个任务；截完立刻 release 媒体会话；
 * - 同一集只试一次，失败就继续用主封面兜底，不循环重试；
 * - 结果按 LRU 存 localStorage（最多 48 张），下次进详情页直接显示，不再重新拉流。
 */

const STORAGE_KEY = "hpp.episodeFrames.v1";
const MAX_CACHED = 48;
const CONCURRENCY = 2;
const FRAME_WIDTH = 400;

type FrameRecord = { url: string; at: number };
type Listener = (url: string) => void;

let cache: Map<string, FrameRecord> | null = null;
let saveTimer: number | undefined;

function loadCache(): Map<string, FrameRecord> {
  if (cache) return cache;
  cache = new Map();
  try {
    const raw = JSON.parse(localStorage.getItem(STORAGE_KEY) || "{}");
    if (raw && typeof raw === "object") {
      for (const [key, value] of Object.entries(raw)) {
        const record = value as FrameRecord;
        if (record && typeof record.url === "string" && record.url.startsWith("data:image/")) {
          cache.set(key, { url: record.url, at: Number(record.at) || 0 });
        }
      }
    }
  } catch { /* 缓存损坏就当空的 */ }
  return cache;
}

function persist() {
  if (saveTimer !== undefined) return;
  saveTimer = window.setTimeout(() => {
    saveTimer = undefined;
    let map = loadCache();
    if (map.size > MAX_CACHED) {
      map = new Map([...map.entries()].sort((a, b) => b[1].at - a[1].at).slice(0, MAX_CACHED));
      cache = map;
    }
    try { localStorage.setItem(STORAGE_KEY, JSON.stringify(Object.fromEntries(map))); }
    catch { /* 配额不足时只是不持久化，本次会话内仍可用 */ }
  }, 600);
}

const waiters = new Map<string, Set<Listener>>();
const loaders = new Map<string, () => Promise<string | null>>();
const queue: string[] = [];
const failed = new Set<string>();
const running = new Set<string>();
let activeCount = 0;

export const episodeFrameKey = (pluginId: string, mediaId: string, episodeId: string) => `${pluginId}|${mediaId}|${episodeId}`;

export function peekEpisodeFrame(key: string): string | null {
  return loadCache().get(key)?.url || null;
}

function pump() {
  while (activeCount < CONCURRENCY && queue.length) {
    const key = queue.shift()!;
    const load = loaders.get(key);
    if (!load || running.has(key)) continue;
    running.add(key); activeCount += 1;
    void (async () => {
      let url: string | null = null;
      try { url = await load(); } catch { url = null; }
      running.delete(key); activeCount -= 1;
      if (url) {
        loadCache().set(key, { url, at: Date.now() });
        persist();
        const set = waiters.get(key);
        waiters.delete(key); loaders.delete(key);
        set?.forEach(listener => { try { listener(url); } catch { /* 组件已卸载 */ } });
      } else {
        failed.add(key);
        waiters.delete(key); loaders.delete(key);
      }
      pump();
    })();
  }
}

/** 订阅某一集的动态封面：命中缓存立即回调；否则等卡片可见时再排队截帧。 */
export function watchEpisodeFrame(key: string, load: () => Promise<string | null>, listener: Listener): () => void {
  const hit = peekEpisodeFrame(key);
  if (hit) { listener(hit); return () => {}; }
  if (failed.has(key)) return () => {};
  let set = waiters.get(key);
  if (!set) {
    set = new Set();
    waiters.set(key, set);
    loaders.set(key, load);
    queue.push(key);
    pump();
  }
  set.add(listener);
  return () => {
    const current = waiters.get(key);
    if (!current) return;
    current.delete(listener);
    if (current.size) return;
    waiters.delete(key); loaders.delete(key);
    const index = queue.indexOf(key);
    if (index >= 0) queue.splice(index, 1);
  };
}

const sleep = (ms: number) => new Promise<void>(resolve => { window.setTimeout(resolve, ms); });
async function waitFor(check: () => boolean, timeout: number) {
  const until = performance.now() + timeout;
  while (performance.now() < until) {
    if (check()) return true;
    await sleep(60);
  }
  return check();
}

async function prepareEpisode(pluginId: string, mediaId: string, playlistId: string | undefined, episodeId: string): Promise<PreparedMedia> {
  const args = { mediaId, episodeId, playlistId, reason: "preload" };
  try {
    return await pluginCommand<PreparedMedia>("media.prepare", { id: pluginId, args, requestId: crypto.randomUUID() });
  } catch (error) {
    if ((error as { code?: string })?.code === "CANCELLED") throw error;
    return pluginCommand<PreparedMedia>("media.prepare", { id: pluginId, args: { ...args, reason: "play" }, requestId: crypto.randomUUID() });
  }
}

async function grabFrame(prepared: PreparedMedia): Promise<string> {
  const video = document.createElement("video");
  video.muted = true; video.playsInline = true; video.preload = "auto"; video.crossOrigin = "anonymous";
  video.setAttribute("aria-hidden", "true");
  video.style.cssText = "position:fixed;left:-10000px;top:0;width:320px;height:180px;opacity:0;pointer-events:none";
  document.body.appendChild(video);
  let hls: Hls | null = null;
  try {
    if (prepared.format === "hls" && hlsPlaybackPath(video) === "mse") {
      const engine = new Hls({
        enableWorker: true, workerPath, autoStartLoad: false,
        backBufferLength: 0, maxBufferLength: 4,
        interstitialsController: undefined, contentSteeringController: undefined, enableInterstitialPlayback: false,
      });
      hls = engine;
      const manifest = new Promise<void>((resolve, reject) => {
        engine.on(Hls.Events.MANIFEST_PARSED, () => resolve());
        engine.on(Hls.Events.ERROR, (_event, data) => { if (data.fatal) reject(new Error("frame")); });
      });
      engine.loadSource(prepared.url);
      engine.attachMedia(video);
      await manifest;
    } else {
      await new Promise<void>((resolve, reject) => {
        video.addEventListener("loadedmetadata", () => resolve(), { once: true });
        video.addEventListener("error", () => reject(new Error("frame")), { once: true });
        video.src = prepared.url;
      });
    }
    await waitFor(() => Number.isFinite(video.duration) && video.duration > 0, 5000);
    const duration = Number.isFinite(video.duration) ? video.duration : 0;
    /* 避开片头黑场：长片取约 10%（最多 8 秒），短片取 20% */
    const target = duration > 10 ? Math.min(duration * 0.1, 8) : Math.max(0, duration * 0.2);
    hls?.startLoad(Math.max(0, target - 1));
    if (!(await waitFor(() => video.readyState >= 2 && video.videoWidth > 0, 9000))) throw new Error("frame");
    if (Math.abs(video.currentTime - target) > 0.15) {
      try { video.currentTime = target; } catch { /* 目标超出可跳转范围时就用当前帧 */ }
      await waitFor(() => video.readyState >= 2 && Math.abs(video.currentTime - target) < 0.6, 4000);
    }
    /* 等一帧真正可绘制，否则抓到的可能是 seek 之前的旧画面 */
    await Promise.race([
      new Promise<void>(resolve => {
        if (video.requestVideoFrameCallback) video.requestVideoFrameCallback(() => resolve());
        else resolve();
      }),
      sleep(300),
    ]);
    const width = FRAME_WIDTH;
    const height = Math.max(1, Math.round(((video.videoHeight || 9) / (video.videoWidth || 16)) * width));
    const canvas = document.createElement("canvas");
    canvas.width = width; canvas.height = height;
    const context = canvas.getContext("2d");
    if (!context) throw new Error("frame");
    context.drawImage(video, 0, 0, width, height);
    return canvas.toDataURL("image/jpeg", 0.7);
  } finally {
    try { hls?.destroy(); } catch { /* ignore */ }
    video.removeAttribute("src");
    try { video.load(); } catch { /* ignore */ }
    video.remove();
  }
}

/** 准备一集并截一帧；失败返回 null（调用方继续用主封面兜底）。 */
export async function captureEpisodeFrame(pluginId: string, mediaId: string, playlistId: string | undefined, episodeId: string): Promise<string | null> {
  let prepared: PreparedMedia | null = null;
  try {
    prepared = await prepareEpisode(pluginId, mediaId, playlistId, episodeId);
    return await grabFrame(prepared);
  } catch {
    return null;
  } finally {
    if (prepared) releaseMedia(prepared.sessionId);
  }
}

import { useCallback, useEffect, useRef, useState } from "react";
import Hls from "hls.js";
import workerPath from "hls.js/dist/hls.worker.js?url";

export interface SeekPreviewSource { url: string; format: string }
export interface SeekHover { ratio: number; time: number; image: string }

/** 预览帧缓存：2 秒一档，最多 60 档。够来回扫一条进度条，又不会把内存吃满。 */
const BUCKET = 2, CACHE_LIMIT = 60, IDLE_RELEASE = 20_000, MAX_FAILURES = 2;

const sleep = (ms: number) => new Promise<void>(resolve => { window.setTimeout(resolve, ms); });
async function waitFor(check: () => boolean, timeout: number) {
  const until = performance.now() + timeout;
  while (performance.now() < until) { if (check()) return true; await sleep(50); }
  return check();
}

interface Grabber {
  video: HTMLVideoElement; hls: Hls | null;
  canvas: HTMLCanvasElement; ctx: CanvasRenderingContext2D | null;
  cache: Map<number, string>; ready: Promise<void>;
  failures: number; busy: boolean; latest: number | null; released: boolean;
}

/**
 * 进度条悬浮预览：用一个离屏 video（HLS 再挂一路 hls.js）按需 seek 到目标时间，
 * 抓到帧就画进 canvas 转成 dataURL 缓存起来。
 *
 * 只在鼠标第一次悬浮时才建，停手 20 秒自动销毁 —— 不然会一直挂着第二路请求。
 * 任何一步失败都只是「这次没图」，绝不抛给播放器，也不重试超过两次。
 */
export function useSeekThumbnail(source: SeekPreviewSource | null, duration: number) {
  const [hover, setHover] = useState<SeekHover | null>(null);
  const grabber = useRef<Grabber | null>(null);
  const idle = useRef<number | undefined>(undefined);
  const sourceRef = useRef(source); sourceRef.current = source;
  const durationRef = useRef(duration); durationRef.current = duration;

  const release = useCallback(() => {
    window.clearTimeout(idle.current);
    const g = grabber.current;
    grabber.current = null;
    if (!g) return;
    g.released = true;
    try { g.hls?.destroy(); } catch { /* 预览引擎销毁失败不影响播放 */ }
    g.video.removeAttribute("src");
    try { g.video.load(); } catch { /* ignore */ }
    g.video.remove();
  }, []);

  /* 换片或播放器卸载：立刻收掉预览引擎，避免留着上一部的会话。 */
  useEffect(() => () => release(), [source?.url, release]);

  const ensure = () => {
    if (grabber.current) return grabber.current;
    const src = sourceRef.current;
    if (!src?.url) return null;
    const video = document.createElement("video");
    video.muted = true; video.playsInline = true; video.preload = "auto"; video.crossOrigin = "anonymous";
    video.setAttribute("aria-hidden", "true");
    video.style.cssText = "position:fixed;left:-10000px;top:0;width:320px;height:180px;opacity:0;pointer-events:none";
    document.body.appendChild(video);
    const canvas = document.createElement("canvas");
    const g: Grabber = {
      video, hls: null, canvas, ctx: canvas.getContext("2d"), cache: new Map(),
      ready: Promise.resolve(), failures: 0, busy: false, latest: null, released: false,
    };
    if (src.format === "hls") {
      const engine = new Hls({
        enableWorker: true, workerPath, autoStartLoad: false,
        backBufferLength: 0, maxBufferLength: 4,
        interstitialsController: undefined, contentSteeringController: undefined, enableInterstitialPlayback: false,
      });
      g.hls = engine;
      g.ready = new Promise<void>((resolve, reject) => {
        engine.on(Hls.Events.MANIFEST_PARSED, () => resolve());
        engine.on(Hls.Events.ERROR, (_event, data) => { if (data.fatal) reject(new Error("preview")); });
      });
      engine.loadSource(src.url);
      engine.attachMedia(video);
    } else {
      g.ready = new Promise<void>((resolve, reject) => {
        video.addEventListener("loadedmetadata", () => resolve(), { once: true });
        video.addEventListener("error", () => reject(new Error("preview")), { once: true });
      });
      video.src = src.url;
    }
    grabber.current = g;
    return g;
  };

  const grab = async (g: Grabber, time: number) => {
    await g.ready;
    const v = g.video;
    /* 先让引擎按目标位置起播：离屏 video 没有画面输出，靠事件等第一帧会一直等不到，
       所以这里统一用轮询 readyState，最后再精确 seek 到目标时间。 */
    g.hls?.startLoad(Math.max(0, time - 1));
    if (!(await waitFor(() => v.readyState >= 2 && v.videoWidth > 0, 9000))) throw new Error("nodata");
    if (Math.abs(v.currentTime - time) > 0.08) {
      try { v.currentTime = time; } catch { /* 目标超出可跳转范围时就用当前帧 */ }
      await waitFor(() => v.readyState >= 2 && Math.abs(v.currentTime - time) < 0.4, 4000);
    }
    /* 等一帧真正可绘制，否则抓到的可能是 seek 之前的旧画面；离屏元素不一定有帧回调，超时就继续 */
    await Promise.race([
      new Promise<void>(resolve => {
        if (v.requestVideoFrameCallback) v.requestVideoFrameCallback(() => resolve());
        else resolve();
      }),
      new Promise<void>(resolve => { window.setTimeout(resolve, 250); }),
    ]);
    const width = 320;
    const height = Math.max(1, Math.round(((v.videoHeight || 9) / (v.videoWidth || 16)) * width));
    g.canvas.width = width; g.canvas.height = height;
    g.ctx?.drawImage(v, 0, 0, width, height);
    return g.canvas.toDataURL("image/jpeg", 0.72);
  };

  const request = async (g: Grabber, time: number) => {
    const cached = g.cache.get(Math.round(time / BUCKET));
    if (cached) { setHover(old => (old ? { ...old, image: cached } : old)); return; }
    g.latest = time;
    if (g.busy || g.released || g.failures >= MAX_FAILURES) return;
    g.busy = true;
    try {
      /* 鼠标快速滑动时只追最后一次目标，中间的直接跳过 */
      while (g.latest !== null && !g.released && g.failures < MAX_FAILURES) {
        const target = g.latest;
        g.latest = null;
        const bucket = Math.round(target / BUCKET);
        const image = await grab(g, target);
        if (g.released) return;
        if (g.cache.size >= CACHE_LIMIT) {
          const oldest = g.cache.keys().next();
          if (!oldest.done) g.cache.delete(oldest.value);
        }
        g.cache.set(bucket, image);
        setHover(old => (old && Math.round(old.time / BUCKET) === bucket ? { ...old, image } : old));
      }
    } catch {
      g.failures += 1;
    } finally {
      g.busy = false;
    }
  };

  const arm = () => {
    window.clearTimeout(idle.current);
    idle.current = window.setTimeout(release, IDLE_RELEASE);
  };

  const move = (ratio: number) => {
    const total = durationRef.current;
    if (!sourceRef.current?.url || !Number.isFinite(total) || total <= 0) return;
    const time = Math.min(Math.max(0, total - 0.1), Math.max(0, ratio * total));
    setHover(old => ({ ratio, time, image: old?.image ?? "" }));
    arm();
    const g = ensure();
    if (g) void request(g, time);
  };

  const leave = () => { setHover(null); arm(); };

  return { hover, move, leave };
}

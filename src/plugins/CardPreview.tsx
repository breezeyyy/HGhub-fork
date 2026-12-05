import Hls from "hls.js";
import workerPath from "hls.js/dist/hls.worker.js?url";
import { useEffect, useRef, useState } from "react";
import { pluginCommand, releaseMedia, type PreparedMedia } from "./client";
import { readMetadata } from "./metadataCache";
import { useHost } from "./HostContext";
import { hlsPlaybackPath } from "./mediaCapabilities";
import type { MediaDetail } from "./protocol";

/** 每段预览的时长（毫秒）。 */
const SEGMENT_MS = 1500;
/** 段数上限，避免长片循环太久。 */
const MAX_SEGMENTS = 14;

/**
 * 把片长切成几段随机的起点：避开片头 10%（通常是台标/黑场），
 * 每次随机抖动一点，同一排卡片不会同时跳到同一个位置。
 */
function planSegments(duration: number): number[] | null {
  if (!Number.isFinite(duration) || duration < 14) return null;
  // 片子越长取越多段，预览覆盖得更全：10 分钟约 4 段，半小时以上到 9 段封顶。
  const count = Math.max(4, Math.min(MAX_SEGMENTS, Math.round(duration / 90)));
  const lo = duration * 0.08, hi = duration * 0.92;
  const span = (hi - lo) / count;
  return Array.from({ length: count }, (_, i) => {
    const base = lo + span * i;
    const jitter = (Math.random() - 0.5) * span * 0.7;
    return Math.max(0, Math.min(duration - 6, base + jitter));
  });
}

/**
 * 卡片封面上的静音片段预览：点一次在封面原位播，再点一次才进播放页。
 * 多张卡片可以同时预览，各自持有独立的播放会话，卸载时释放。
 */
export default function CardPreview({
  pluginId,
  mediaId,
  onNotSingle,
}: {
  pluginId: string;
  mediaId: string;
  /** 详情显示不是单集（或拿不到可播地址）时，交回给卡片走原来的详情页。 */
  onNotSingle: () => void;
}) {
  const host = useHost();
  const plugin = host.plugins.find((p) => p.meta.id === pluginId);
  const pluginRef = useRef(plugin);
  pluginRef.current = plugin;
  const videoRef = useRef<HTMLVideoElement>(null);
  const wrapRef = useRef<HTMLDivElement>(null);
  const [phase, setPhase] = useState<"loading" | "playing">("loading");
  // 提示延迟出现：多集作品会在几百毫秒内交回详情页，不该闪一句「预览准备中」
  const [showHint, setShowHint] = useState(false);
  const observerRef = useRef<IntersectionObserver | null>(null);
  useEffect(() => {
    if (phase !== "loading") { setShowHint(false); return; }
    const timer = window.setTimeout(() => setShowHint(true), 600);
    return () => window.clearTimeout(timer);
  }, [phase]);
  const failed = useRef(onNotSingle);
  failed.current = onNotSingle;

  useEffect(() => {
    let disposed = false;
    let session: string | null = null;
    let hls: Hls | null = null;
    let timer: number | null = null;
    const requestIds: string[] = [];

    const call = async <T,>(action: string, params: Record<string, unknown>): Promise<T> => {
      const requestId = crypto.randomUUID();
      requestIds.push(requestId);
      return pluginCommand<T>(action, { ...params, requestId });
    };

    const stop = () => {
      if (timer !== null) { window.clearInterval(timer); timer = null; }
      const video = videoRef.current;
      if (video) { video.pause(); video.removeAttribute("src"); video.load(); }
      observerRef.current?.disconnect(); observerRef.current = null;
      hls?.destroy(); hls = null;
      if (session) { releaseMedia(session); session = null; }
    };

    void (async () => {
      try {
        // 走 metadata 缓存：预览拿到的详情详情页可以直接复用，不会重复请求
        const detail = pluginRef.current
          ? await readMetadata<MediaDetail>(pluginRef.current, "media.getDetail", { id: mediaId })
          : await call<MediaDetail>("call", { id: pluginId, method: "media.getDetail", args: { id: mediaId } });
        if (disposed) return;
        const list = detail?.playlists?.find((p) => p.episodes.some((e) => !e.locked));
        const episode = list?.episodes.find((e) => !e.locked);
        // 详情里不止一集就交回详情页，避免给多集作品做预览
        const single = !!detail?.playlists?.length
          && detail.playlists.every((p) => !p.next && p.episodes.length <= 1);
        if (!episode || !single) { failed.current(); return; }

        const prepare = (reason: string) => call<PreparedMedia>("media.prepare", {
          id: pluginId,
          args: { mediaId, episodeId: episode.id, playlistId: list?.id, reason },
        });
        // 先按 preload 要地址（不当作一次播放）；有些源只认 play，再兜一次。
        let prepared: PreparedMedia;
        try {
          prepared = await prepare("preload");
        } catch {
          if (disposed) return;
          prepared = await prepare("play");
        }
        if (disposed) { releaseMedia(prepared.sessionId); return; }
        session = prepared.sessionId;

        const video = videoRef.current;
        if (!video) return;
        video.muted = true;
        video.volume = 0;
        if (prepared.format === "hls" && hlsPlaybackPath(video) === "mse") {
          const engine = new Hls({
            enableWorker: true,
            workerPath,
            autoStartLoad: true,
            maxBufferLength: 8,
            backBufferLength: 8,
          });
          hls = engine;
          engine.on(Hls.Events.ERROR, (_, data) => {
            if (data.fatal && !disposed) failed.current();
          });
          engine.loadSource(prepared.url);
          engine.attachMedia(video);
        } else {
          video.src = prepared.url;
        }

        let offsets: number[] | null = null;
        let index = 0;
        let segmentStart = 0;
        let started = false;

        // 滚出视口或切到别的标签页时暂停，别在后台继续拉流
        const host = wrapRef.current;
        let visible = true;
        const observer = host ? new IntersectionObserver((entries) => {
          const next = entries.some((entry) => entry.isIntersecting);
          if (next === visible) return;
          visible = next;
          if (next) { if (started) void video.play().catch(() => {}); }
          else video.pause();
        }) : null;
        observerRef.current = observer;
        observer?.observe(host!);

        const advance = () => {
          if (!offsets || disposed) return;
          index = (index + 1) % offsets.length;
          segmentStart = performance.now();
          try { video.currentTime = offsets[index]; } catch { /* 不支持跳转时保持连续播放 */ }
          void video.play().catch(() => {});
        };

        const start = () => {
          if (started || disposed) return;
          started = true;
          const duration = video.duration;
          offsets = planSegments(duration);
          // 太短的片子没法跳切，直接从头循环
          if (!offsets) {
            video.loop = true;
            video.currentTime = 0;
            void video.play().catch(() => {});
            setPhase("playing");
            return;
          }
          index = 0;
          segmentStart = performance.now();
          try { video.currentTime = offsets[0]; } catch { /* 同上 */ }
          void video.play().catch(() => {});
          setPhase("playing");
          if (timer !== null) window.clearInterval(timer);
          timer = window.setInterval(() => {
            if (disposed || video.paused) return;
            if (performance.now() - segmentStart >= SEGMENT_MS) advance();
          }, 250);
        };

        video.addEventListener("loadedmetadata", start, { once: true });
        video.addEventListener("error", () => { if (!disposed) failed.current(); }, { once: true });
        // 元数据可能已经就绪（progressive 源很快），这里兜一次
        if (video.readyState >= 1) start();
      } catch {
        if (!disposed) failed.current();
      }
    })();

    return () => {
      disposed = true;
      for (const requestId of requestIds) void pluginCommand("cancel", { requestId }).catch(() => {});
      stop();
    };
  }, [pluginId, mediaId]);

  return (
    <div className="hg-card-preview" aria-hidden="true" ref={wrapRef}>
      <video ref={videoRef} muted playsInline preload="auto" className="hg-card-preview-video" />
      {phase === "loading" && showHint && <span className="hg-card-preview-hint">预览准备中</span>}
    </div>
  );
}

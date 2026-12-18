import Hls from "hls.js";
import workerPath from "hls.js/dist/hls.worker.js?url";
import { useEffect, useRef, useState } from "react";
import { pluginCommand, releaseMedia, type PreparedMedia } from "./client";
import { readMetadata } from "./metadataCache";
import { useHost } from "./HostContext";
import { hlsPlaybackPath } from "./mediaCapabilities";
import { cardDurationKey, rememberCardDuration } from "./cardDurations";
import { PAUSE_PREVIEWS, STOP_PREVIEWS, registerPreview } from "./previewBus";
import { getPreparedPreview, previewPrepareKey, storePreparedPreview } from "./previewCache";
import { isMobile } from "../environment";
import type { ImageRef, MediaDetail } from "./protocol";

/** 预览只看个大概，强制压到低清晰度：卡片很小，低码率起播和跳段都快得多。 */
const PREVIEW_MAX_HEIGHT = 360;
/** 每段预览的时长（毫秒）。手机上跳段要重新拉流，段太短会一直在「缓冲→播放→缓冲」。 */
const SEGMENT_MS = isMobile ? 5000 : 1500;
/** 段数上限，避免长片循环太久。 */
const MAX_SEGMENTS = isMobile ? 5 : 14;
/** 跳段后多久还没出画面就放弃这一跳，继续顺着播，避免卡在缓冲上不动。 */
const SEEK_TIMEOUT_MS = 2500;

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
  episodeId,
  playlistId,
  preview,
  onNotSingle,
  onFail,
  onKind,
}: {
  pluginId: string;
  mediaId: string;
  /** 指定集预览：详情页的分集卡片会传，普通作品卡片留空（播第一集）。 */
  episodeId?: string;
  playlistId?: string;
  /** 条目自带的预览短片（如官网的 preview.mp4）；有它时直接循环播放，失败再退回原逻辑。 */
  preview?: ImageRef;
  /** 详情里一个可播的剧集都没有时，交回给卡片走原来的详情页。 */
  onNotSingle: () => void;
  /** 预览本身播不出来（解码失败、拉流失败）时只收起预览，**不要**跳播放页。 */
  onFail?: () => void;
  /** 告诉卡片这作品是不是多集：第二次点击决定「直接播」还是「回详情页选集」。 */
  onKind?: (multi: boolean) => void;
}) {
  const host = useHost();
  const plugin = host.plugins.find((p) => p.meta.id === pluginId);
  const pluginRef = useRef(plugin);
  pluginRef.current = plugin;
  const previewRef = useRef(preview);
  previewRef.current = preview;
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
  /* 「详情不是单集」和「预览播不出来」是两回事：
     前者该交给详情页，后者只是这个源在这台设备上放不了，跳进播放页同样放不了，
     还会把用户困在播放页里（手机上看到的就是「媒体会话数量超限」）。 */
  const broken = useRef<() => void>(() => {});
  broken.current = onFail || (() => {});
  const kind = useRef<(multi: boolean) => void>(() => {});
  kind.current = onKind || (() => {});
  const requested = useRef({ episodeId, playlistId });
  requested.current = { episodeId, playlistId };

  useEffect(() => {
    let disposed = false;
    let session: string | null = null;
    let hls: Hls | null = null;
    let timer: number | null = null;
    let seekTimer: number | null = null;
    const requestIds: string[] = [];
    const durationKey = cardDurationKey(pluginId, mediaId, requested.current.episodeId);

    /* 预览的「该不该出声」统一由这两处决定：是否在视口里、窗口是否在前台。
       任何一处变成否就暂停并停掉拉流（手机上滚动浏览时这点流量很实际），
       两处都恢复后自己接着播，不需要用户再点一次。 */
    let visible = true, pageHidden = document.hidden, started = false, loadStopped = false;
    /* 官方自带预览短片（progressive mp4）：直接循环整段，不跳段、不写作品时长。 */
    let official = false, officialTried = false, legacyRunning = false;
    /* 播放器拿到第一帧（playing）才盖住封面；之前一直用封面占位，不闪黑。 */
    const initialVideo = videoRef.current;
    const markPlaying = () => { if (!disposed) setPhase("playing"); };
    initialVideo?.addEventListener("playing", markPlaying);
    /* 每次预览都登记到全局队列：手机同时只保留 1 个、桌面最多 2 个。 */
    let unregisterPreview: (() => void) | null = null;
    /* 来自 previewCache 的结果由缓存持有会话，停止预览时不立即释放，45 秒内再点可复用。 */
    let cacheOwned = false;
    const hold = () => {
      videoRef.current?.pause();
      if (hls && !loadStopped) { hls.stopLoad(); loadStopped = true; }
    };
    const unhold = () => {
      if (disposed || !started || !visible || pageHidden) return;
      if (hls && loadStopped) { hls.startLoad(); loadStopped = false; }
      void videoRef.current?.play().catch(() => {});
    };
    const sync = () => { if (visible && !pageHidden) unhold(); else hold(); };
    const onPauseAll = () => hold();
    const onVisibility = () => { pageHidden = document.hidden; sync(); };
    window.addEventListener(PAUSE_PREVIEWS, onPauseAll);
    document.addEventListener("visibilitychange", onVisibility);

    const call = async <T,>(action: string, params: Record<string, unknown>): Promise<T> => {
      const requestId = crypto.randomUUID();
      requestIds.push(requestId);
      return pluginCommand<T>(action, { ...params, requestId });
    };

    const stop = () => {
      if (timer !== null) { window.clearInterval(timer); timer = null; }
      if (seekTimer !== null) { window.clearTimeout(seekTimer); seekTimer = null; }
      const video = videoRef.current;
      if (video) { video.pause(); video.removeAttribute("src"); video.load(); }
      observerRef.current?.disconnect(); observerRef.current = null;
      hls?.destroy(); hls = null;
      if (session) { if (!cacheOwned) releaseMedia(session); session = null; }
    };

    /* 进播放页前所有预览一起收手：预览占着媒体会话，不收的话播放器会被拒。 */
    const onStopAll = () => { stop(); setPhase("loading"); };
    window.addEventListener(STOP_PREVIEWS, onStopAll);
    unregisterPreview = registerPreview(
      { pluginId, mediaId, episodeId: requested.current.episodeId },
      stop,
    );

    let offsets: number[] | null = null;
    let index = 0;
    let segmentStart = 0;
    let seeking = false;

    /* 滚出视口或切到别的标签页时暂停，别在后台继续拉流 */
    const setupVisibilityObserver = () => {
      const wrapper = wrapRef.current;
      const observer = wrapper && typeof IntersectionObserver !== "undefined" ? new IntersectionObserver((entries) => {
        const next = entries.some((entry) => entry.isIntersecting);
        if (next === visible) return;
        visible = next;
        sync();
      }) : null;
      observerRef.current = observer;
      if (observer) observer.observe(wrapper!);
    };

    /* 跳段要重新拉流：跳过去到出画面之间的时间是空的。以前按固定间隔跳，
       网慢的时候会「跳→缓冲→刚出画面又跳」，看起来就是一段一卡。
       现在等 seeked 再重新计时，超时就放弃这一跳顺着播，不会连续卡在同一处。 */
    const jumpTo = (target: number) => {
      if (disposed) return;
      seeking = true;
      const done = () => {
        if (!seeking) return;
        seeking = false;
        if (seekTimer !== null) { window.clearTimeout(seekTimer); seekTimer = null; }
        segmentStart = performance.now();
        unhold();
      };
      videoRef.current?.addEventListener("seeked", done, { once: true });
      seekTimer = window.setTimeout(done, SEEK_TIMEOUT_MS);
      try { if (videoRef.current) videoRef.current.currentTime = target; } catch { /* 不支持跳转时保持连续播放 */ done(); }
      unhold();
    };

    const advance = () => {
      if (!offsets || disposed || seeking) return;
      index = (index + 1) % offsets.length;
      jumpTo(offsets[index]);
    };

    const start = () => {
      const video = videoRef.current;
      if (started || disposed || !video) return;
      started = true;
      const duration = video.duration;
      if (official) {
        video.loop = true;
        try { video.currentTime = 0; } catch { /* 刚就绪时跳转失败忽略 */ }
        unhold();
        return;
      }
      if (Number.isFinite(duration) && duration > 0) rememberCardDuration(durationKey, duration);
      offsets = planSegments(duration);
      // 太短的片子没法跳切，直接从头循环
      if (!offsets) {
        video.loop = true;
        video.currentTime = 0;
        unhold();
        return;
      }
      index = 0;
      jumpTo(offsets[0]);
      if (timer !== null) window.clearInterval(timer);
      timer = window.setInterval(() => {
        if (disposed || video.paused || seeking) return;
        if (performance.now() - segmentStart >= SEGMENT_MS) advance();
      }, 250);
    };

    let runLegacy: () => Promise<void> = async () => {};

    const onLegacyError = () => { if (!disposed) broken.current(); };
    const onOfficialError = () => {
      if (disposed || !official) return;
      /* 自带预览加载/解码失败：释放预览会话，退回原来的「详情 + 播放地址截段」逻辑 */
      official = false;
      started = false;
      loadStopped = false;
      if (timer !== null) { window.clearInterval(timer); timer = null; }
      observerRef.current?.disconnect(); observerRef.current = null;
      if (session) { releaseMedia(session); session = null; }
      const video = videoRef.current;
      if (video) { video.pause(); video.removeAttribute("src"); video.load(); }
      void runLegacy();
    };

    const tryOfficialPreview = async (asset: ImageRef): Promise<boolean> => {
      if (officialTried || disposed) return false;
      officialTried = true;
      let prepared: { sessionId: string; url: string };
      try {
        prepared = await call<{ sessionId: string; url: string }>("media.preview", { id: pluginId, asset });
      } catch {
        return false;
      }
      if (disposed) { releaseMedia(prepared.sessionId); return false; }
      const video = videoRef.current;
      if (!video) { releaseMedia(prepared.sessionId); return false; }
      if (session) { releaseMedia(session); session = null; }
      session = prepared.sessionId;
      official = true;
      video.muted = true;
      video.volume = 0;
      video.loop = true;
      video.addEventListener("error", onOfficialError, { once: true });
      video.addEventListener("loadedmetadata", start, { once: true });
      video.src = prepared.url;
      // 元数据可能已经就绪（progressive 源很快），这里兜一次
      if (video.readyState >= 1) start();
      setupVisibilityObserver();
      return true;
    };

    runLegacy = async () => {
      if (disposed || legacyRunning) return;
      legacyRunning = true;
      try {
        // 走 metadata 缓存：预览拿到的详情详情页可以直接复用，不会重复请求
        const detail = pluginRef.current
          ? await readMetadata<MediaDetail>(pluginRef.current, "media.getDetail", { id: mediaId })
          : await call<MediaDetail>("call", { id: pluginId, method: "media.getDetail", args: { id: mediaId } });
        if (disposed) return;
        /* 列表没带 preview、但详情返回了自带预览短片时，也优先播官网的预览 */
        if (!officialTried && detail?.preview) {
          if (await tryOfficialPreview(detail.preview)) return;
          if (disposed) return;
        }
        const wanted = requested.current;
        const target = wanted.episodeId
          ? detail?.playlists?.find(p => p.id === wanted.playlistId && p.episodes.some(e => e.id === wanted.episodeId))
            || detail?.playlists?.find(p => p.episodes.some(e => e.id === wanted.episodeId))
          : undefined;
        const list = target || detail?.playlists?.find((p) => p.episodes.some((e) => !e.locked));
        const episode = wanted.episodeId
          ? list?.episodes.find((e) => e.id === wanted.episodeId && !e.locked)
          : list?.episodes.find((e) => !e.locked);
        /* 多集作品也先播第一集的片段：以前这里要求「全站只有一集」才肯预览，
           结果大部分剧集/长视频源点一下就直接跳走，看不到片段。
           现在只要有可播的这一集就预览；真的拿不到才交回卡片走详情页。 */
        if (!episode) { failed.current(); return; }
        /* 详情/分集可能直接带片长（例如 51吃瓜 页面里的 VideoObject duration），
           比等视频元数据更快，也让没带时长的列表卡在预览期间就有角标。 */
        const detailDuration = episode.durationSec ?? (wanted.episodeId ? undefined : detail?.durationSec);
        if (detailDuration) rememberCardDuration(durationKey, detailDuration);
        kind.current(!!detail?.playlists?.some(pl => pl.next || pl.episodes.length > 1));

        const cacheKey = previewPrepareKey(pluginId, pluginRef.current?.revision, mediaId, episode.id, list?.id, PREVIEW_MAX_HEIGHT);
        const cached = getPreparedPreview(cacheKey);
        let prepared: PreparedMedia;
        if (cached) {
          prepared = cached;
        } else {
          const prepare = (reason: string) => call<PreparedMedia>("media.prepare", {
            id: pluginId,
            args: { mediaId, episodeId: episode.id, playlistId: list?.id, reason, maxHeight: PREVIEW_MAX_HEIGHT },
          });
          // 先按 preload 要地址（不当作一次播放）；有些源只认 play，再兜一次。
          try {
            prepared = await prepare("preload");
          } catch {
            if (disposed) return;
            prepared = await prepare("play");
          }
          if (disposed) { releaseMedia(prepared.sessionId); return; }
          storePreparedPreview(cacheKey, prepared);
        }
        if (disposed) return;
        cacheOwned = true;
        session = prepared.sessionId;
        const preparedDuration = prepared.playback.durationSec;
        if (preparedDuration) rememberCardDuration(durationKey, preparedDuration);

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
            /* 预览不看高画质：从最低档起播，并把自动档位封顶在 ≤360p（档位列表按高度从低到高排序）。 */
            startLevel: 0,
            testBandwidth: false,
          });
          hls = engine;
          engine.on(Hls.Events.MANIFEST_PARSED, () => {
            const levels = engine.levels || [];
            if (!levels.length) return;
            let cap = 0;
            for (let i = 0; i < levels.length; i++) {
              const height = levels[i].height || 0;
              if (height > 0 && height <= PREVIEW_MAX_HEIGHT) cap = i;
              if (height > PREVIEW_MAX_HEIGHT) break;
            }
            engine.autoLevelCapping = cap;
          });
          engine.on(Hls.Events.ERROR, (_, data) => {
            if (data.fatal && !disposed) broken.current();
          });
          engine.loadSource(prepared.url);
          engine.attachMedia(video);
        } else {
          video.src = prepared.url;
        }

        offsets = null;
        index = 0;
        segmentStart = 0;

        setupVisibilityObserver();

        video.addEventListener("loadedmetadata", start, { once: true });
        video.addEventListener("error", onLegacyError, { once: true });
        // 元数据可能已经就绪（progressive 源很快），这里兜一次
        if (video.readyState >= 1) start();
      } catch {
        /* 详情/拉流失败（例如上游返回「沒有影片播放源」）不是「该走详情页」，
           只是这个源这次预览不了。跳过去同样播不了，还会把人困在播放页。
           收起预览即可；卡片会把这次失败记下来，下一次点击才打开详情页。 */
        if (!disposed) broken.current();
      } finally {
        legacyRunning = false;
      }
    };

    void (async () => {
      const preset = previewRef.current;
      if (preset) {
        if (await tryOfficialPreview(preset)) return;
        if (disposed) return;
      }
      await runLegacy();
    })();

    return () => {
      disposed = true;
      unregisterPreview?.();
      initialVideo?.removeEventListener("playing", markPlaying);
      window.removeEventListener(STOP_PREVIEWS, onStopAll);
      window.removeEventListener(PAUSE_PREVIEWS, onPauseAll);
      document.removeEventListener("visibilitychange", onVisibility);
      for (const requestId of requestIds) void pluginCommand("cancel", { requestId }).catch(() => {});
      stop();
    };
  }, [pluginId, mediaId, episodeId, playlistId]);

  return (
    <div className={`hg-card-preview${phase === "playing" ? " is-ready" : ""}`} aria-hidden="true" ref={wrapRef}>
      <video ref={videoRef} muted playsInline preload="auto" className="hg-card-preview-video" />
      {phase === "loading" && showHint && <span className="hg-card-preview-hint">预览准备中</span>}
    </div>
  );
}

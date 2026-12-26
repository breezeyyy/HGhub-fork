import Dropdown from "./Dropdown";
import React, { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { setMobileOrientation } from "../orientation";
import { getScreenBrightness, hasNativeScreenBrightness, resetScreenBrightness, setScreenBrightness } from "../brightness";
import { isMobile } from "../environment";
import { fmtTime } from "../format";
import { useStore } from "../store";
import { PlaybackWindowActions } from "./DesktopChrome";
import { Sheet } from "./ui";
import VideoSurface, { type VideoHandle, type HlsLevel } from "./VideoSurface";
import PlayerControls from "./PlayerControls";
import type { QualityOption, LineOption } from "./QualityMenu";
import PlaybackLock from "./PlaybackLock";
import { registerBackHandler } from "../back";
import { useVerticalSwipe } from './useVerticalSwipe';
import type { PreparedMedia } from "../plugins/client";
import { IInfo, ISun, IMore, IHeart, IHeartF, IPip, IBack, IBoltF, IChevR, IChevronDown, IChevronUp, IClose, ICommentF, ICompress, IExpand, IList, ILockF, IPauseF, IPlayF, ISearch, ISettings, IVol, IVolMute } from "../icons";

export type PlayerPanel = "detail" | "episodes" | "comments" | "playback";
type SurfacePanel = PlayerPanel | "more";
export interface FeedPresentation {
  playIntent?: number; mode?: "preview" | "full"; onOpenDetail?: () => void;
  /** 预览页标题下的小角标（例如「已看完」）。 */
  previewBadge?: ReactNode;
  title?: string; author?: string; description?: string; score?: number; poster?: string;
  episodeLabel?: string; episodeTitle?: string; qualityLabel?: string; qualityBadge?: string; episodeCount?: number; favorite?: boolean; onFavorite?: () => void;
  panels?: Partial<Record<PlayerPanel, ReactNode>>; social?: ReactNode;
  /** 画质面板：HLS 多档优先级更高；HLS 没多档时用插件返回的播放流。 */
  qualityChoices?: QualityOption[]; qualitySelected?: number | "auto"; onQualitySelect?: (index: number | "auto") => void;
  lineChoices?: LineOption[]; lineSelected?: string; onLineSelect?: (id: string) => void;
  onPanelChange?: (panel: PlayerPanel) => void;
  onBack?: () => void; onNext?: () => void; onPrevious?: () => void; onNextEpisode?: () => void; onPreviousEpisode?: () => void;
  queueIndex?: number; total?: number; autoNext?: boolean;
  previousPreview?: { title: string; poster?: string }; nextPreview?: { title: string; poster?: string };
}
export interface FeedProps extends FeedPresentation {
  media: PreparedMedia | null; position: number; active?: boolean; preparing?: boolean; error?: string; onRetry?: () => void;
  onPosition: (t: number, duration?: number) => void; onFailure: () => void;
  onPlaying?: () => void; onStopped?: () => void; onEnded?: () => void;
  onBuffer?: (seconds: number) => void; onWaiting?: () => void;
}
/** Restored from 5f88442 Feed: shared desktop chrome and mobile gestures.
 * Plugin adapters own metadata, sessions and persistence; this component owns presentation. */
export default function Feed({media, position, active=true, preparing=false, error="", onRetry, onPosition, onFailure, onPlaying, onStopped, onEnded, onBuffer, onWaiting,
 title="", author="", description="", score, poster:posterUrl, episodeLabel="", episodeTitle="", qualityLabel, qualityBadge, episodeCount=0, favorite=false, onFavorite, previewBadge,
 playIntent=0, mode="full", onOpenDetail, panels={}, social, qualityChoices, qualitySelected, onQualitySelect, lineChoices, lineSelected, onLineSelect, onPanelChange, onBack, onNext, onPrevious, onNextEpisode, onPreviousEpisode, queueIndex=0, total=1, autoNext, previousPreview, nextPreview}: FeedProps) {
  const store=useStore(), {muted,setMuted,volume,setVolume}=store;
  const activeRef = useRef(active); activeRef.current = active;
  const isDesktop=!isMobile, preview=mode==="preview";
  const boxRef=useRef<HTMLDivElement>(null), videoRef=useRef<VideoHandle>(null);
  const lastWheel=useRef(0);
  const playKey=media ? `${media.sessionId}:${media.version}` : "pending", playUrl=media?.url;
  /* 合集里播放单集时优先显示这一集自己的标题；纯集号（第 2 集 / EP02 / 2）或空标题仍回退作品名。 */
  const meaningfulEpisodeTitle = episodeTitle && !/^\s*(第\s*\d+\s*[集话期]|EP?\s*\d+|第?\s*\d+)\s*$/i.test(episodeTitle) ? episodeTitle.trim() : "";
  const displayTitle = meaningfulEpisodeTitle || title;
  const [hint,setHint]=useState("");
  const toast=(message:string,_kind?:string)=>setHint(message);
  useEffect(()=>{if(!hint)return;const t=window.setTimeout(()=>setHint(""),2200);return()=>window.clearTimeout(t);},[hint]);
  const [subtitle,setSubtitle]=useState(-1);
  useEffect(()=>setSubtitle(media?.playback.subtitles?.filter(t=>t.format==="vtt").findIndex(t=>t.default)??-1),[playKey]);
  const [time, setTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [vsize, setVsize] = useState({ w: 0, h: 0 });
  const [bufferedRanges, setBufferedRanges] = useState<[number, number][]>([]);
  useEffect(() => { setBufferedRanges([]); }, [playKey]);
  const [playback, setPlayback] = useState<{ key: string; phase: 'loading' | 'playing' | 'paused' }>({ key: playKey, phase: 'loading' });
  const phase = preparing || playback.key !== playKey ? 'loading' : playback.phase;
  const paused = phase === 'paused', waiting = phase === 'loading';
  const setPhase = (phase: typeof playback.phase) => setPlayback({ key: playKey, phase });
  const [controlsLocked, setControlsLocked] = useState(false);
  const [rate, setRate] = useState(1);
  const [err, setErr] = useState("");
  /* 取播放地址失败后手动重试：递增即重新触发拉取 */
  const [panel, setPanel] = useState<SurfacePanel | null>(null);
  useEffect(() => { if (panel && panel !== "more") onPanelChange?.(panel); }, [panel, onPanelChange]);
  /* hls.js 的 master playlist 档位只有它自己知道，收到后并进画质面板 */
  const [hlsLevels, setHlsLevels] = useState<HlsLevel[]>([]), [hlsLevel, setHlsLevel] = useState(-1);
  useEffect(() => { setHlsLevels([]); setHlsLevel(-1); }, [playKey]);
  const resumeAfterOverlay = useRef(false);
  useEffect(() => {
    if (!active) resumeAfterOverlay.current = !paused;
    else if (resumeAfterOverlay.current) { resumeAfterOverlay.current = false; videoRef.current?.play(); }
  }, [active]);
  useEffect(() => { if (playIntent && active) videoRef.current?.play(); }, [playIntent]);
  useEffect(() => { setPanel(null); if (active) store.setClean(false); wake(); }, [mode]);
  /* 选集面板里点完一集要自己收起来：面板开着时键盘快捷键（方向键快进/空格等）是让位给面板的，
     以前切集后面板一直开着，用户再按方向键就完全没反应。 */
  useEffect(() => { if (playIntent) setPanel(null); }, [playIntent]);
  useEffect(() => { setPanel(p => (p === "episodes" || p === "detail") ? null : p); }, [playKey]);
  /* 续播：拿到时长后再 seek 一次（只对进入时那一条生效） */
  const theater = store.theater;
  const setTheater = store.setTheater;
  const fs = store.fs;
  const setFs = store.setFs;
  const clean = store.clean;
  const setClean = store.setClean;

  /* 追踪手机视口是否已处于物理/系统横屏状态（window.innerWidth > window.innerHeight） */
  const [vpLandscape, setVpLandscape] = useState(
    () => typeof window !== "undefined" && window.innerWidth > window.innerHeight,
  );

  /* 单击清屏 vs 双击暂停计时器 */
  const lastTapRef = useRef<{ time: number; timer: number | null }>({ time: 0, timer: null });
  const clearTapTimer = () => {
    if (lastTapRef.current.timer) {
      window.clearTimeout(lastTapRef.current.timer);
      lastTapRef.current.timer = null;
    }
  };

  /* 桌面：鼠标闲置 2.8s 自动隐藏播放器 UI（沉浸） */
  const [rotation, setRotation] = useState(0);
  useEffect(() => { setRotation(0); }, [playKey]); // 换片时回正
  const [idle, setIdle] = useState(false);
  const idleRef = useRef(false), idleTimer = useRef<number | undefined>(undefined);
  const setIdleState = (v: boolean) => { idleRef.current = v; setIdle(v); };
  const wake = useCallback(() => {
    /* 只有真的从闲置态切回来才 setState，避免快速划过时反复触发 0→1 的淡入动画 */
    if (idleRef.current) setIdleState(false);
    window.clearTimeout(idleTimer.current);
    idleTimer.current = window.setTimeout(() => setIdleState(true), 2800);
  }, []);
  useEffect(() => {
    if (!isDesktop || preview) return undefined;
    /* 挂在 window 上而不是靠播放器根节点冒泡：慢加载/自动换线路期间，
       某些浮层会截走 pointermove，鼠标在画面上移动就唤不醒控制条；
       只有碰到仍有 pointer-events 的进度条那一行才恢复。捕获阶段监听可绕开。 */
    let last = 0;
    const onMove = (e: PointerEvent) => {
      if (!e.movementX && !e.movementY) return;
      const now = performance.now();
      if (now - last < 80) return;
      last = now;
      wake();
    };
    const onDown = () => wake();
    window.addEventListener("pointermove", onMove, true);
    window.addEventListener("pointerdown", onDown, true);
    window.addEventListener("wheel", onDown, { capture: true, passive: true });
    wake();
    return () => {
      window.removeEventListener("pointermove", onMove, true);
      window.removeEventListener("pointerdown", onDown, true);
      window.removeEventListener("wheel", onDown, true);
      window.clearTimeout(idleTimer.current);
      idleRef.current = false;
    };
  }, [isDesktop, preview, wake]);
  /* 换片/自动换线路后，上一路留下的闲置态别带过来 */
  useEffect(() => { wake(); }, [playKey, wake]);
  useEffect(() => {
    if (paused) { setIdleState(false); window.clearTimeout(idleTimer.current); }
  }, [paused]);
  const [fullscreen, setFullscreen] = useState(false);

  /* —— 移动端手势 & 竖屏横片缩放 —— */
  const [holdSpeed, setHoldSpeed] = useState(false);
  const [speedLock, setSpeedLock] = useState(false);
  const holdRef = useRef(false);
  const [scrub, setScrub] = useState<{ pct: number; target: number } | null>(null);
  const scrubTarget = useRef<number | null>(null);
  /* 竖屏下横屏视频适应模式 + 双指无级缩放/平移 */
  const [portraitFit, setPortraitFit] = useState<"contain" | "cover">("contain");
  const [zoom, setZoom] = useState({ scale: 1, x: 0, y: 0, gesturing: false });
  const swipe = useVerticalSwipe(!isDesktop && !fs && active && !controlsLocked && !panel && zoom.scale <= 1.05, preview ? onPrevious : onPreviousEpisode, preview ? onNext : onNextEpisode);
  const pinchRef = useRef<{
    dist0: number; midX0: number; midY0: number; scale0: number; x0: number; y0: number;
  } | null>(null);
  /* 进度条拖动 */
  const barScrub = useRef(false);
  const [barPct, setBarPct] = useState<number | null>(null);
  /* 画面比例：auto 沿用原来的按视频方向自适应；其余三档由用户手动指定（适应/铺满/拉伸）。 */
  const [fitOverride, setFitOverride] = useState<"auto" | "contain" | "cover" | "fill">("auto");
  const scrubbing = !!scrub || barPct !== null;
  /* 加载圆环延迟 750ms 才出现，避免很快起播或短暂缓冲时闪一下；拖动进度条时不显示。 */
  const [showSpinner, setShowSpinner] = useState(false);
  useEffect(() => {
    if (!waiting || paused || !!err || scrubbing) { setShowSpinner(false); return; }
    const timer = window.setTimeout(() => setShowSpinner(true), 750);
    return () => window.clearTimeout(timer);
  }, [waiting, paused, err, scrubbing, playKey]);
  /* 跳转/片尾恢复后个别 WebView 不再补发 playing，用连续两次时间推进兜底结束加载态。 */
  const loadingAdvances = useRef({ at: 0, count: 0 });
  useEffect(() => { loadingAdvances.current = { at: 0, count: 0 }; }, [playKey]);
  /* 全屏手势：左侧上下滑调亮度、右侧上下滑调音量 */
  const [brightness, setBrightness] = useState(1);
  const brightnessRef = useRef(1), lastBrightnessNative = useRef(0);
  /* 亮度上限 100%；Android 全屏时同步调真实屏幕亮度，不再叠加 CSS 提亮。 */
  const applyBrightness = useCallback((value: number, force = false) => {
    const next = Math.max(0.05, Math.min(1, value));
    brightnessRef.current = next;
    setBrightness(next);
    if (!hasNativeScreenBrightness) return;
    const now = performance.now();
    if (!force && now - lastBrightnessNative.current < 45) return;
    lastBrightnessNative.current = now;
    void setScreenBrightness(next).catch(() => {});
  }, []);
  useEffect(() => {
    if (isDesktop || preview || !active || !fs || !hasNativeScreenBrightness) return;
    let live = true;
    void getScreenBrightness().then(value => {
      if (live && value !== null) { brightnessRef.current = value; setBrightness(value); }
    });
    return () => { live = false; };
  }, [isDesktop, preview, active, fs]);
  useEffect(() => {
    if (!hasNativeScreenBrightness) return;
    if (!fs || preview || !active) { void resetScreenBrightness(); return; }
    return () => { void resetScreenBrightness(); };
  }, [fs, preview, active]);
  const [levelHud, setLevelHud] = useState<{ kind: "bright" | "volume"; value: number } | null>(null);
  /* 横拖定位时按节流去 seek，让画面跟着手指走；松开再从这一帧接着播 */
  const lastScrubSeek = useRef(0);
  /* 全屏拖进度条时也要「画面跟着手指」：记一下拖动前是否在播，松手恢复 */
  const barWasPlaying = useRef(false);
  const gesture = useRef<{
    x: number; y: number; startX: number; startY: number; t: number; timer: number | null;
    mode: "idle" | "hold" | "scrub" | "pan" | "level"; base: number; width: number; playing: boolean;
    side?: "bright" | "volume"; baseLevel?: number;
  } | null>(null);

  /* 倍速：长按 / 锁定 → 2.0x，否则用基准倍速 */
  const effRate = holdSpeed || speedLock ? 2 : rate;
  /* 进度条显示百分比（拖动时用拖动值） */
  const barProgress = barPct ?? (duration ? time / duration : 0);
  /* 是否为横屏视频（16:9 等宽大于高） */
  const isLandscapeVideo = vsize.w > vsize.h && vsize.h > 0;

  /* 借鉴 stclock1988/hghub-ios (PlayerView.swift keepPlayingThroughTransition)：
     iOS 在横竖屏几何旋转或全屏视图层级切换期间，系统底层 AVPlayer / WebKit 视频层可能被短暂挂起暂停。
     在过渡窗口期内分批重申 play()，确保旋转/全屏切换不中断播放。 */
  const keepPlayingTimers = useRef<number[]>([]);
  const keepPlayingThroughTransition = useCallback(() => {
    keepPlayingTimers.current.forEach((id) => window.clearTimeout(id));
    keepPlayingTimers.current = [];
    const handle = videoRef.current;
    const shouldPlay = handle ? !handle.paused() : !paused;
    if (!shouldPlay) return;
    for (const delay of [50, 150, 300, 500, 800, 1200]) {
      const tid = window.setTimeout(() => {
        const h = videoRef.current;
        if (h && h.paused() && !h.el()?.ended) {
          h.play();
        }
      }, delay);
      keepPlayingTimers.current.push(tid);
    }
  }, [paused]);

  useEffect(() => () => {
    keepPlayingTimers.current.forEach((id) => window.clearTimeout(id));
  }, []);

  /* 监听手机屏幕横竖屏变化：物理横置手机时自动进入全屏，竖回时自动退出全屏 */
  useEffect(() => {
    if (isDesktop) return undefined;
    const onViewportChange = () => {
      const isLand = window.innerWidth > window.innerHeight;
      setVpLandscape((prev) => {
        if (prev !== isLand && active && !preview) {
          setFs(isLand);
          keepPlayingThroughTransition();
        }
        return isLand;
      });
    };
    window.addEventListener("resize", onViewportChange);
    window.addEventListener("orientationchange", onViewportChange);
    return () => {
      window.removeEventListener("resize", onViewportChange);
      window.removeEventListener("orientationchange", onViewportChange);
    };
  }, [isDesktop, active, preview, setFs, keepPlayingThroughTransition]);

  /* 进入 / 退出全屏：对横屏视频直接调用原生屏幕方向切换，让手机系统界面真正横过来 */
  const enterFs = useCallback(() => {
    keepPlayingThroughTransition();
    setClean(false);
    setFs(true);
  }, [setClean, setFs, keepPlayingThroughTransition]);

  const exitFs = useCallback(() => {
    keepPlayingThroughTransition();
    setClean(false);
    setFs(false);
  }, [setClean, setFs, keepPlayingThroughTransition]);

  /* Keep Activity orientation and immersive system bars in step with playback. */
  useEffect(() => {
    if (isDesktop || preview || !active || !fs || !isLandscapeVideo) return;
    let live = true;
    void setMobileOrientation(true).catch(() => { if (live) setHint("无法切换屏幕方向，请重试"); });
    return () => { live = false; void setMobileOrientation(false).catch(() => {}); };
  }, [isDesktop, preview, active, fs, isLandscapeVideo]);


  const go=(delta:number)=>{ if(!active || controlsLocked || panel) return; if(preview) delta>0 ? onNext?.() : onPrevious?.(); else delta>0 ? onNextEpisode?.() : onPreviousEpisode?.(); };
  const onTimeTick=(t:number)=>{
    if(!barScrub.current && gesture.current?.mode!=="scrub")setTime(t);
    const d=videoRef.current?.duration()||0; onPosition(t,d>0?d:undefined);
    if(phase==="loading" && !err && videoRef.current && !videoRef.current.paused()){
      const state=loadingAdvances.current;
      if(t>state.at+.04){ state.count+=1; state.at=t; if(state.count>=2 && !videoRef.current.paused()) setPhase("playing"); }
      else if(t<state.at-.5){ state.at=t; state.count=0; }
    }
  };
  const onDurationTick=(d:number)=>setDuration(d);
  useEffect(()=>{setTime(position);setDuration(0);setVsize({w:0,h:0});setErr("");setZoom({scale:1,x:0,y:0,gesturing:false});},[playKey]);
  useEffect(()=>()=>{clearTapTimer();if(activeRef.current){store.setClean(false);store.setFs(false);}},[]);
  useEffect(()=>{videoRef.current?.rate(effRate);},[effRate,playKey]);
  useEffect(()=>{if(!panel || !active)return;return registerBackHandler(()=>{setPanel(null);return true;},10);},[panel,active]);
  useEffect(()=>{const sync=()=>setFullscreen(!!document.fullscreenElement);document.addEventListener("fullscreenchange",sync);return()=>document.removeEventListener("fullscreenchange",sync);},[]);
  const toggleFull=()=>{const el=boxRef.current?.parentElement?.parentElement;if(document.fullscreenElement)void document.exitFullscreen();else void el?.requestFullscreen().catch(()=>toast("当前环境无法进入全屏"));};
  useEffect(()=>{
    if(!active || controlsLocked)return;
    const key=(e:KeyboardEvent)=>{
      if(e.altKey || e.ctrlKey || e.metaKey)return;
      const el=e.target as HTMLElement;
      const onSeekBar=!!el.matches?.('input[aria-label="播放进度"]');
      // 按钮不该挡住播放快捷键（点过播放/全屏后焦点会留在按钮上）；
      // 进度条本身也不能挡，否则点完进度条方向键就失灵。
      if(e.defaultPrevented || document.querySelector("dialog[open]") || (!onSeekBar && el.closest("input,textarea,select,[contenteditable=true]")))return;
      // 注意：这里刻意不调用 wake()。键盘快进不该把自动隐藏的控制条唤出来，
      // 只有鼠标点击/移动才唤醒。
      if(panel){if(e.key==="Escape"){e.preventDefault();setPanel(null);}return;}
      switch(e.key.toLowerCase()){
        case "arrowdown":e.preventDefault();go(1);break;case "arrowup":e.preventDefault();go(-1);break;
        case " ":e.preventDefault();videoRef.current?.toggle();break;
        case "arrowleft":e.preventDefault();videoRef.current?.seek(time-5);break;case "arrowright":e.preventDefault();videoRef.current?.seek(time+5);break;
        case "pageup":if(!preview){e.preventDefault();onPreviousEpisode?.();}break;case "pagedown":if(!preview){e.preventDefault();onNextEpisode?.();}break;
        case "m":setMuted(v=>!v);break;case "t":break;case "f":isDesktop?toggleFull():(fs?exitFs():enterFs());break;
        case "c":if(panels.comments)setPanel("comments");break;case "e":if(preview)onOpenDetail?.();else if(panels.episodes)setPanel("episodes");break;
        case "r":setRotation(r=>(r+90)%360);break;
      }
    };window.addEventListener("keydown",key);return()=>window.removeEventListener("keydown",key);
  },[active,controlsLocked,panel,time,onNext,onPrevious,fs,preview,onNextEpisode,onPreviousEpisode]);
  const showDetails = () => { if (!isDesktop && fs) { setPanel('detail'); return; } setPanel(null); if (onOpenDetail) onOpenDetail(); else setPanel("detail"); };
  /* hls 多档优先；否则用插件返回的播放流；都没有就把当前清晰度列出来但不可点。 */
  const qualityList: QualityOption[] = hlsLevels.length > 1
    ? [{ key: "auto", label: "自动", hint: "按网速选择" }, ...hlsLevels.map(l => ({
        key: String(l.index), label: l.label,
        hint: l.bitrate ? `${Math.round(l.bitrate / 1000)} kbps` : undefined,
      }))]
    : qualityChoices || [];
  const qualityCurrent = hlsLevels.length > 1 ? (hlsLevel < 0 ? "auto" : String(hlsLevel)) : String(qualitySelected ?? 0);
  const lineList: LineOption[] = lineChoices?.length ? lineChoices : [{ id: "default", label: "主线" }];
  const lineCurrent = lineChoices?.length ? (lineSelected || lineChoices[0].id) : "default";
  const qualityNote = qualityList.length <= 1 ? "当前片源未提供多档清晰度，可在插件设置里切换线路或换源。" : undefined;
  /* 控制条和小窗共用同一个「当前清晰度」文字，别一处显示 480P、一处显示「默认」 */
  const qualityBadgeText = hlsLevels.length
    ? (hlsLevels.length > 1 && hlsLevel < 0 ? "自动"
      : (hlsLevels[Math.max(0, hlsLevel)]?.height ? `${hlsLevels[Math.max(0, hlsLevel)]!.height}P` : hlsLevels[Math.max(0, hlsLevel)]?.label))
    : (vsize.w && vsize.h ? `${Math.min(vsize.w, vsize.h)}P` : qualityBadge || qualityLabel || "原画");
  const displayQualityList = qualityList.length === 1 && qualityChoices?.length === 1
    ? [{ ...qualityList[0], label: qualityBadgeText }] : qualityList;
  const chooseQuality = (key: number | "auto") => {
    if (hlsLevels.length > 1) { videoRef.current?.setLevel(key); return; }
    if (key !== "auto") onQualitySelect?.(key);
  };
  const panelContent=panel && <><header className="legacy-panel-heading"><h2>{{detail:"作品详情",episodes:"选集",comments:"评论",playback:"画质与线路",more:"更多播放选项"}[panel]}</h2><button aria-label="关闭面板" onClick={()=>setPanel(null)}><IClose size={18}/></button></header><div className="legacy-panel-body">
    {panel === "more" ? <div className="hg-more-menu">
      <div className="hg-more-shortcuts">
        <button onClick={showDetails}><IList size={22}/>作品详情</button>
        {onFavorite && <button onClick={onFavorite} aria-label={favorite?"取消本地收藏":"本地收藏"} aria-pressed={favorite}>{favorite ? <IHeartF size={22}/> : <IHeart size={22}/>}收藏</button>}
        {panels.playback && <button onClick={()=>setPanel("playback")}><ISettings size={22}/>画质与线路</button>}
        {panels.comments && <button onClick={()=>setPanel("comments")}><ICommentF size={22}/>评论</button>}
      </div>
      <label>播放速度<Dropdown label="播放速度" value={rate} onChange={setRate}
        options={[.5,.75,1,1.25,1.5,2].map(value => ({value, label:value+"×"+(value===1?" · 正常":"")}))}/></label>
      <label>音量<input aria-label="音量" type="range" min="0" max="1" step=".01" value={muted?0:volume} onChange={e=>{setMuted(false);setVolume(Number(e.target.value));}}/></label>
      <div className="hg-fit-row"><span>画面比例</span><div className="hg-fit-options" role="group" aria-label="画面比例">
        {([["auto","自适应"],["contain","适应"],["cover","铺满"],["fill","拉伸"]] as const).map(([value,label])=>(
          <button key={value} type="button" aria-pressed={fitOverride===value} className={fitOverride===value?"selected":""} onClick={()=>setFitOverride(value)}>{label}</button>
        ))}
      </div></div>
      <button onClick={()=>{setPanel(null);void togglePip();}}><IPip size={19}/>画中画</button>
      <button onClick={()=>{setPanel(null);lockControls();}}><ILockF size={18}/>锁定播放控制</button>
      <details><summary>操作说明</summary><p>{isDesktop ? "空格 播放/暂停 · ← → 快退/快进 · M 静音 · F 全屏 · E 选集" : "单击显示/隐藏控制 · 双击播放/暂停 · 横滑调整进度 · 长按临时倍速 · 双指缩放画面"}</p></details>
      {onBack&&<button onClick={onBack}><IBack size={19}/>退出播放</button>}
    </div> : panel === "playback" ? <>
      <details className="hg-quality-advanced" open><summary>画质与线路（更多播放选择）</summary>{panels.playback}</details>
    </> : panels[panel]}
    {panel==="playback"&&media?.playback.subtitles?.some(t=>t.format==="vtt")&&<label className="flex flex-col gap-2 mt-4">字幕<Dropdown label="字幕" value={subtitle} onChange={n => {setSubtitle(n);videoRef.current?.selectSubtitle(n);}}
      options={[{value:-1,label:"字幕关闭"}, ...media.playback.subtitles.filter(t=>t.format==="vtt").map((t,i) => ({value:i, label:t.label || t.language || "字幕 "+(i+1)}))]}/></label>}
  </div></>;
  /* —— 双指捏合缩放 & 平移（Pinch-to-Zoom & Pan） —— */
  const cancelSingleGesture = () => {
    swipe.cancel();
    clearTapTimer();
    const g = gesture.current;
    if (g?.timer) window.clearTimeout(g.timer);
    gesture.current = null;
    if (holdRef.current) {
      holdRef.current = false;
      setHoldSpeed(false);
    }
    setScrub(null);
    scrubTarget.current = null;
  };

  const onTouchStart = (e: React.TouchEvent<HTMLDivElement>) => {
    if (isDesktop || controlsLocked || panel) return;
    if (e.touches.length === 2) {
      cancelSingleGesture();
      const t0 = e.touches[0];
      const t1 = e.touches[1];
      const dist0 = Math.max(12, Math.hypot(t1.clientX - t0.clientX, t1.clientY - t0.clientY));
      const midX0 = (t0.clientX + t1.clientX) / 2;
      const midY0 = (t0.clientY + t1.clientY) / 2;
      pinchRef.current = {
        dist0,
        midX0,
        midY0,
        scale0: zoom.scale,
        x0: zoom.x,
        y0: zoom.y,
      };
    }
  };

  const onTouchMove = (e: React.TouchEvent<HTMLDivElement>) => {
    if (isDesktop || controlsLocked) return;
    if (e.touches.length === 2 && pinchRef.current) {
      const p = pinchRef.current;
      const t0 = e.touches[0];
      const t1 = e.touches[1];
      const dist = Math.max(12, Math.hypot(t1.clientX - t0.clientX, t1.clientY - t0.clientY));
      const midX = (t0.clientX + t1.clientX) / 2;
      const midY = (t0.clientY + t1.clientY) / 2;
      const nextScale = Math.max(0.85, Math.min(3.5, p.scale0 * (dist / p.dist0)));
      const rawDx = midX - p.midX0;
      const rawDy = midY - p.midY0;
      const dx = rawDx;
      const dy = rawDy;
      const maxX = Math.max(0, (nextScale - 1) * window.innerWidth * 0.55);
      const maxY = Math.max(0, (nextScale - 1) * window.innerHeight * 0.55);
      const nextX = Math.max(-maxX, Math.min(maxX, p.x0 + dx));
      const nextY = Math.max(-maxY, Math.min(maxY, p.y0 + dy));
      setZoom({ scale: nextScale, x: nextX, y: nextY, gesturing: true });
    }
  };

  const onTouchEnd = (e: React.TouchEvent<HTMLDivElement>) => {
    if (isDesktop) return;
    if (pinchRef.current && e.touches.length < 2) {
      pinchRef.current = null;
      setZoom((prev) =>
        prev.scale < 1.08
          ? { scale: 1, x: 0, y: 0, gesturing: false }
          : { ...prev, gesturing: false },
      );
    }
  };

  /* —— 长按 2x（上滑锁定） / 横拖定位 / 单击清屏 / 双击暂停 —— */
  const onDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (isDesktop || controlsLocked || !active || panel || swipe.locked.current || !e.isPrimary || pinchRef.current || gesture.current || e.button !== 0) return;
    if ((e.target as HTMLElement).closest('button,a,input,select,textarea,[role=dialog]')) return;
    const el = e.currentTarget;
    const span = el.clientWidth || 1;
    try { el.setPointerCapture(e.pointerId); } catch { /* ignore */ }
    const g = {
      x: e.clientX, y: e.clientY, startX: e.clientX, startY: e.clientY,
      t: Date.now(), base: time, width: span,
      playing: videoRef.current ? !videoRef.current.paused() : false,
      mode: "idle" as "idle" | "hold" | "scrub" | "pan" | "level",
      side: (fs && !preview ? (e.clientX < (el.clientWidth || 1) / 2 ? "bright" : "volume") : undefined) as "bright" | "volume" | undefined,
      baseLevel: fs && !preview ? (e.clientX < (el.clientWidth || 1) / 2 ? brightnessRef.current : volume) : undefined,
      timer: window.setTimeout(() => {
        const cur = gesture.current;
        if (!cur || cur.mode !== "idle" || pinchRef.current) return;
        clearTapTimer();
        cur.mode = "hold";
        holdRef.current = true;
        setHoldSpeed(true);
        try { navigator.vibrate?.(25); } catch { /* ignore */ }
      }, 380) as unknown as number,
    };
    gesture.current = g;
  };

  const onMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (pinchRef.current) {
      cancelSingleGesture();
      return;
    }
    const g = gesture.current;
    if (!g || isDesktop || !e.isPrimary) return;
    const rawDx = e.clientX - g.x;
    const rawDy = e.clientY - g.y;
    const dx = rawDx;
    const dy = rawDy;

    /* 长按中不做任何事：上滑锁定倍速已经去掉（手机上很容易误触），
       长按只保留「按住 2x，松开恢复」。 */
    if (g.mode === "hold") return;

    if (g.mode === "idle") {
      /* 全屏：左右半屏上下滑 = 亮度 / 音量。竖向优先，避免和横拖定位打架。 */
      if (g.side && Math.abs(dy) > 12 && Math.abs(dy) > Math.abs(dx)) {
        clearTapTimer();
        if (g.timer) window.clearTimeout(g.timer);
        g.mode = "level";
      } else if (Math.abs(dx) > 16 && Math.abs(dx) > Math.abs(dy) * 1.2) {
        clearTapTimer();
        if (g.timer) window.clearTimeout(g.timer);
        g.mode = "scrub";
      } else if (Math.abs(dy) > 16) {
        clearTapTimer();
        if (g.timer) window.clearTimeout(g.timer);
        g.mode = "pan";
        swipe.move(dy, boxRef.current?.clientHeight || window.innerHeight);
      }
      return;
    }

    if (g.mode === "level") {
      const span = boxRef.current?.clientHeight || window.innerHeight;
      const delta = (g.startY - e.clientY) / span; // 上滑为正
      if (g.side === "bright") {
        applyBrightness((g.baseLevel ?? brightnessRef.current) + delta * 1.6);
        setLevelHud({ kind: "bright", value: brightnessRef.current });
      } else {
        const value = Math.max(0, Math.min(1, (g.baseLevel ?? volume) + delta * 1.6));
        /* 静音时向上滑增加音量：自动取消静音，不用再去找静音按钮。 */
        if (delta > 0 && muted) setMuted(false);
        setVolume(value); setLevelHud({ kind: "volume", value });
      }
      return;
    }
    if (g.mode === 'pan') swipe.move(dy, boxRef.current?.clientHeight || window.innerHeight);
    if (g.mode === "scrub") {
      const total = duration || 0;
      if (!total) return;
      const target = Math.max(0, Math.min(total - 0.2, g.base + (dx / g.width) * total));
      scrubTarget.current = target;
      const pct = target / total;
      setScrub({ pct: pct * 100, target });
      /* 底部进度条、左下角时间都跟着手指走 */
      setBarPct(pct);
      /* 画面停在手指指向的那一帧：先暂停，再节流 seek（每 140ms 一次，避免拉流风暴） */
      const handle = videoRef.current;
      if (handle) {
        if (!handle.paused()) handle.pause();
        const now = performance.now();
        if (now - lastScrubSeek.current > 140) {
          lastScrubSeek.current = now;
          handle.seek(target, "mobile_gesture");
        }
      }
    }
  };

  const onUp = (e?: React.PointerEvent<HTMLDivElement>, cancelled = false) => {
    if (pinchRef.current) return;
    const g = gesture.current;
    gesture.current = null;
    if (!g) return;
    if (g.timer) window.clearTimeout(g.timer);

    if (g.mode === "hold") {
      holdRef.current = false;
      setHoldSpeed(false);
      return;
    }
    if (g.mode === "level") {
      if (g.side === "bright") applyBrightness(brightnessRef.current, true);
      setLevelHud(null);
      return;
    }
    if (g.mode === "scrub") {
      const target = scrubTarget.current;
      setScrub(null);
      setBarPct(null);
      scrubTarget.current = null;
      if (!cancelled && target != null) {
        setErr("");
        setTime(target);
        videoRef.current?.seek(target, "mobile_gesture");
      }
      /* 拖动时是暂停的，松手从这一帧接着播 */
      if (g.playing && active) videoRef.current?.play();
      return;
    }

    if (g.mode === 'pan') {
      if (!cancelled && e) swipe.finish(e.clientY - g.startY, Date.now() - g.t, boxRef.current?.clientHeight || window.innerHeight);
      else swipe.cancel();
      return;
    }
    if (cancelled || g.mode !== "idle") return;
    const moveDist = e ? Math.hypot(e.clientX - g.x, e.clientY - g.y) : 0;
    if (Date.now() - g.t < 260 && moveDist < 16) {
      const now = Date.now();
      if (now - lastTapRef.current.time < 280) {
        // 双击屏幕：切换暂停 / 播放
        clearTapTimer();
        lastTapRef.current.time = 0;
        videoRef.current?.toggle();
      } else {
        // 单击屏幕：切换清屏模式（消除或恢复所有界面控件，只显示视频内容）
        lastTapRef.current.time = now;
        clearTapTimer();
        lastTapRef.current.timer = window.setTimeout(() => {
          lastTapRef.current.timer = null;
          setClean((c) => !c);
        }, 250) as unknown as number;
      }
    }
  };

  useEffect(() => {
    if (!active || controlsLocked) onUp(undefined, true);
    // Cancel pending gestures when the page is hidden or controls are locked.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active, controlsLocked]);

  useEffect(() => () => {
    if (gesture.current?.timer) window.clearTimeout(gesture.current.timer);
    gesture.current = null;
  }, [playKey]);

  const lockControls = () => { setPanel(null); setControlsLocked(true); };

  /* 长按倍速 / 双指缩放 / 全屏期间禁止外层列表原生滚动 */
  useEffect(() => {
    if (isDesktop) return undefined;
    const el = boxRef.current;
    if (!el) return undefined;
    const fn = (e: TouchEvent) => {
      if ((e.target as HTMLElement).closest('[role=dialog]')) return;
      if (holdRef.current || pinchRef.current || fs || e.touches.length >= 2) {
        e.preventDefault();
      }
    };
    el.addEventListener("touchmove", fn, { passive: false });
    return () => el.removeEventListener("touchmove", fn);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isDesktop, fs]);

  /* —— 进度条拖动：系统旋转后的视口仍直接使用 X 轴坐标 —— */
  const barPctAt = (barEl: HTMLElement | null, clientX: number, _clientY: number) => {
    const r = barEl?.getBoundingClientRect();
    if (!r) return null;
    const span = r.width;
    if (!span) return null;
    const raw = (clientX - r.left) / span;
    return Math.max(0, Math.min(1, raw));
  };
  const barSeekTo = (barEl: HTMLElement | null, clientX: number, clientY: number) => {
    const pct = barPctAt(barEl, clientX, clientY);
    if (pct == null) return null;
    setBarPct(pct);
    /* 全屏进度条：拖动过程中先暂停、节流 seek，画面就停在手指指向的那一帧 */
    const total = duration || 0;
    if (total > 0) {
      const handle = videoRef.current;
      if (handle) {
        if (!handle.paused()) handle.pause();
        const now = performance.now();
        if (now - lastScrubSeek.current > 140) {
          lastScrubSeek.current = now;
          handle.seek(pct * total, "mobile_bar");
        }
      }
    }
    return pct;
  };
  const onBarDown = (e: React.PointerEvent<HTMLDivElement>) => {
    e.stopPropagation();
    wake();
    barScrub.current = true;
    barWasPlaying.current = videoRef.current ? !videoRef.current.paused() : false;
    const el = e.currentTarget as HTMLElement;
    try { el.setPointerCapture(e.pointerId); } catch { /* ignore */ }
    barSeekTo(el, e.clientX, e.clientY);
  };
  const onBarMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!barScrub.current) return;
    e.stopPropagation();
    barSeekTo(e.currentTarget as HTMLElement, e.clientX, e.clientY);
  };
  const onBarUp = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!barScrub.current) return;
    barScrub.current = false;
    e.stopPropagation();
    const pct = barPctAt(e.currentTarget as HTMLElement, e.clientX, e.clientY) ?? barPct;
    setBarPct(null);
    if (pct != null && duration > 0) {
      const target = Math.max(0, Math.min(duration - 0.15, pct * duration));
      setErr("");
      setTime(target);
      videoRef.current?.seek(target, "mobile_bar");
    }
    /* 拖动时是暂停的，松手从这一帧接着播 */
    if (barWasPlaying.current) videoRef.current?.play();
    barWasPlaying.current = false;
  };

  const togglePip = async () => {
    try {
      const v = videoRef.current?.el();
      if (document.pictureInPictureElement) await document.exitPictureInPicture();
      else if (v && document.pictureInPictureEnabled) await v.requestPictureInPicture();
      else toast("当前环境不支持画中画", "info");
    } catch { toast("画中画开启失败", "info"); }
  };

  /* 视频尺寸未知时先按 contain 摆封面，别让封面先被竖屏 cover 放大、加载完再缩回横屏。 */
  const autoFit: "contain" | "cover" = isDesktop
    ? "contain"
    : !vsize.h
      ? "contain"
      : isLandscapeVideo
        ? (fs || vpLandscape ? "contain" : portraitFit)
        : (vpLandscape ? "contain" : "cover");
  const effectiveFit: "contain" | "cover" | "fill" = fitOverride === "auto" ? autoFit : fitOverride;

  return (
    <div className="hg-swipe-viewport absolute inset-0 overflow-hidden bg-black">
      {!isDesktop && swipe.offset !== 0 && [previousPreview, nextPreview].map((item, i) => <div key={i} aria-hidden="true" className="hg-swipe-neighbor" style={{transform:'translate3d(0,' + (swipe.offset + (i ? swipe.height : -swipe.height)) + 'px,0)',transition:swipe.settling?'transform 220ms cubic-bezier(.2,.7,.2,1)':'none'}}>
        {(item?.poster || posterUrl) && <img src={item?.poster || posterUrl} alt=""/>}<strong>{item?.title || (i ? '加载下一条…' : '上一条')}</strong>
      </div>)}
    <div
      style={{touchAction:!isDesktop&&!panel?'none':undefined,transform:swipe.offset ? 'translate3d(0,' + swipe.offset + 'px,0)' : undefined,transition:swipe.settling?'transform 220ms cubic-bezier(.2,.7,.2,1)':'none'}}
      className={`hg-player-ui mode-${mode} absolute inset-0 overflow-hidden bg-black player-root ${controlsLocked ? "is-locked" : ""} ${isDesktop ? "player-surface" : ""} ${theater ? "is-theater" : ""} ${!preview && isDesktop && idle && !paused && !panel ? "is-idle" : ""}`}
      onTouchStart={onTouchStart} onTouchMove={onTouchMove} onTouchEnd={onTouchEnd} onTouchCancel={onTouchEnd}
      onPointerDown={onDown} onPointerMove={e => { if (!isDesktop) onMove(e); }}
      onPointerUp={e=>onUp(e,false)} onPointerCancel={e=>onUp(e,true)} onLostPointerCapture={e=>onUp(e,true)}>
      <div className="absolute inset-0" inert={controlsLocked}>
      {/* 氛围背景（全屏时隐藏，避免透出封面底图） */}
      {preview && !fs && (
        <div className="hg-native-atmo absolute inset-0 scale-110 blur-3xl opacity-25 pointer-events-none">
          {posterUrl && <img src={posterUrl} alt="" className="w-full h-full object-cover" />}
        </div>
      )}

      <div ref={boxRef} onWheel={e=>{
        if(!preview || !isDesktop || controlsLocked || panel || fs || Math.abs(e.deltaY)<35 || Date.now()-lastWheel.current<700 || (e.target as HTMLElement).closest("button,input,select"))return;
        lastWheel.current=Date.now();go(e.deltaY>0?1:-1);
      }}
        className="absolute inset-y-0 left-0 overflow-hidden"
        style={{ right: isDesktop && panel ? 372 : 0, transition: "right .3s cubic-bezier(.2,0,0,1)" }}>
        {[playKey].map((vid) => {
          const isActive = true;
          return (
            <section
              key="surface"
              style={!isActive && fs ? { display: "none" } : undefined}
              className={`relative w-full h-full snap-start snap-always ${fs && isActive ? "" : "overflow-hidden"}`}>
              {isActive && playUrl ? (
                <div className={!isDesktop && fs ? "fs-immersive" : "absolute inset-0"}>
                  <div
                    className="absolute inset-0 overflow-hidden"
                    style={{ touchAction: "none", filter: !hasNativeScreenBrightness && brightness !== 1 ? `brightness(${brightness})` : undefined }}>
                    <VideoSurface
                      ref={videoRef}
                      media={media!} position={position}
                      poster={fs ? undefined : posterUrl}
                      autoPlay
                      active={active}
                      
                      muted={muted}
                      volume={volume}
                      rate={effRate}
                      onLevelsChange={(lv, cur) => { setHlsLevels(lv); setHlsLevel(cur); }}
                      fit={effectiveFit}
                      scale={zoom.scale}
                      panX={zoom.x}
                      panY={zoom.y}
                      isGesturing={zoom.gesturing}
                      rotation={rotation}
                      subtitle={subtitle}
                      onClick={() => { if (isDesktop) videoRef.current?.toggle(); }}
                      onTime={onTimeTick}
                      onDuration={onDurationTick}
                      onSize={(w, h) => setVsize({ w, h })}
                      onPlaying={() => { loadingAdvances.current = { at: 0, count: 0 }; setPhase('playing'); setErr(""); onPlaying?.(); }}
                      onPause={() => { setPhase('paused'); onStopped?.(); }}
                      onWaiting={() => { loadingAdvances.current = { at: 0, count: 0 }; setPhase('loading'); onWaiting?.(); }}
                      onEnded={onEnded} onBuffered={(_fraction, ranges) => setBufferedRanges(ranges)}
                      onBuffer={onBuffer}
                      onError={() => { setErr("播放失败"); onFailure(); }}
                    />
                  </div>

                  {/* 横拖定位浮层：目标时间 + 进度条 + 总时长，滑块跟着手指 */}
                  {!isDesktop && scrub && (
                    <div className="absolute inset-0 z-30 flex flex-col items-center justify-center pointer-events-none" style={{ background: "rgba(0,0,0,.28)" }}>
                      <div className="flex items-baseline gap-1.5">
                        <span className="text-[27px] font-bold hg-ink tabular-nums hg-ov-shadow">{fmtTime(scrub.target)}</span>
                        <span className="text-[12px] hg-ink-4 tabular-nums hg-ov-shadow">/ {fmtTime(duration)}</span>
                      </div>
                      <div className="relative mt-4 w-[62%] h-[4px] rounded-full" style={{ background: "rgba(255,255,255,.25)" }}>
                        {bufferedBars(bufferedRanges, duration).map((bar, i) => <span key={i} className="absolute inset-y-0 rounded-full" style={{ left: `${bar.left}%`, width: `${bar.width}%`, background: "rgba(255,255,255,.42)" }} />)}
                        <div className="absolute inset-y-0 left-0 rounded-full bg-white" style={{ width: `${scrub.pct}%` }} />
                        <i className="absolute top-1/2 w-[12px] h-[12px] rounded-full bg-white -translate-y-1/2 -translate-x-1/2"
                          style={{ left: `${scrub.pct}%`, boxShadow: "0 1px 6px rgba(0,0,0,.5)" }} />
                      </div>
                    </div>
                  )}

                  {/* 全屏手势 HUD：亮度 / 音量 */}
                  {levelHud && (
                    <div className="absolute z-40 pointer-events-none" style={{ top: "38%", [levelHud.kind === "bright" ? "left" : "right"]: "8%" } as React.CSSProperties}>
                      <div className="hg-level-hud" role="meter" aria-label={levelHud.kind === "bright" ? "亮度" : "音量"} aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(levelHud.value * 100)}>
                        {levelHud.kind === "bright" ? <ISun size={20} className="hg-ink" /> : (levelHud.value === 0 ? <IVolMute size={20} className="hg-ink" /> : <IVol size={20} className="hg-ink" />)}
                        <div className="relative w-[6px] h-[92px] rounded-full overflow-hidden" style={{ background: "rgba(255,255,255,.22)" }}>
                          <div className="absolute inset-x-0 bottom-0 rounded-full" style={{ height: `${Math.round(levelHud.value * 100)}%` }} />
                        </div>
                        <span className="text-[11px] font-bold hg-ink tabular-nums">{Math.round(levelHud.value * 100)}%</span>
                      </div>
                    </div>
                  )}

                  {/* 暂停 / 缓冲 / 报错恢复 */}
                  {paused && !err && (
                    <div className="absolute inset-0 z-10 flex items-center justify-center pointer-events-none">
                      <button aria-label="播放" onClick={()=>videoRef.current?.play()} className="pointer-events-auto w-[66px] h-[66px] rounded-full flex items-center justify-center backdrop-blur-md"
                        style={{ background: "rgba(0,0,0,.55)", boxShadow: "inset 0 0 0 1px rgba(255,255,255,.12)" }}>
                        <IPlayF size={28} className="hg-ink ml-0.5" />
                      </button>
                    </div>
                  )}
                  {showSpinner && !err && !paused && (
                    <div role="status" aria-label="正在加载视频" className="hg-video-wait">
                      <div className="w-9 h-9 spinner" />
                      {time > 0 && <span>正在缓冲…</span>}
                    </div>
                  )}
                  {err && (
                    <div className="absolute inset-0 z-30 flex items-center justify-center pointer-events-none">
                      <div className="hg-video-error" role="alert">
                        <span>视频暂时无法加载</span>
                        <span className="hg-video-message">{error || err}</span>
                        <button className="pressable"
                          onClick={() => { setErr(""); onRetry?.(); }}>
                          重新加载
                        </button>
                      </div>
                    </div>
                  )}

                  {/* 移动端：倍速状态 / 锁定提示 */}
                  {!isDesktop && (!clean || holdSpeed) && (holdSpeed || speedLock || rate !== 1) && (
                    <button
                      onClick={() => {
                        if (speedLock) { setSpeedLock(false); toast("已解除倍速锁定", "info"); }
                        else if (rate !== 1 && !holdSpeed) setRate(1);
                      }}
                      className={`absolute left-1/2 -translate-x-1/2 z-30 flex items-center gap-1.5 px-3.5 h-8 rounded-full backdrop-blur-md text-[12px] font-bold elev-2 pressable ${speedLock ? "bg-primary text-on-primary" : "hg-chip hg-gold"}`}
                      style={{ top: vpLandscape ? 14 : "calc(var(--sat, 0px) + 54px)" }}>
                      <IBoltF size={13} />
                      {effRate}x {speedLock ? "已锁定 · 点按解除" : holdSpeed ? "倍速中 · 松开恢复" : "倍速"}
                    </button>
                  )}

                  {/* 移动端：沉浸全屏控制栏（清屏 clean 模式下隐藏，单击屏幕可呼出/隐藏） */}
                  {!isDesktop && fs && !clean && !controlsLocked && (
                    <>
                      {/* 上下压暗：全屏控件直接压在视频上，没有渐变时按钮和时间会糊在画面里 */}
                      <div className="absolute inset-x-0 top-0 h-[24%] pointer-events-none"
                        style={{ background: "linear-gradient(180deg, rgba(0,0,0,.78) 0, transparent 100%)" }} />
                      <div className="absolute inset-x-0 bottom-0 h-[30%] pointer-events-none"
                        style={{ background: "linear-gradient(0deg, rgba(0,0,0,.8) 0, transparent 100%)" }} />
                      {/* 全屏时左上角常驻标题，不用点开面板也知道在看什么 */}
                      <div className="hg-fs-title absolute z-40" style={{ top: vpLandscape ? 14 : "calc(var(--sat, 0px) + 8px)" }}>
                        <p className="text-[13px] font-semibold hg-ink truncate hg-ov-shadow">{title}</p>
                        {!!episodeLabel && <p className="text-[11px] hg-ink-4 truncate hg-ov-shadow">{/^第/.test(episodeLabel) ? episodeLabel : `第 ${episodeLabel} 集`}</p>}
                      </div>
                      <div className="hg-fs-actions absolute z-40 flex items-center"
                        style={{ top: vpLandscape ? 14 : "calc(var(--sat, 0px) + 8px)" }}>
                        <button onClick={lockControls} aria-label="锁定播放控制" title="锁定播放控制" aria-pressed={false}
                          className="hg-chip-strong w-9 h-9 rounded-full backdrop-blur-md flex items-center justify-center pressable elev-1">
                          <ILockF size={17} />
                        </button>
                        <button aria-label="选集" onClick={()=>setPanel("episodes")} className="hg-chip-strong w-9 h-9 rounded-full flex items-center justify-center"><IList size={18}/></button>
                        <button aria-label="更多" onClick={()=>setPanel("more")} className="hg-chip-strong w-9 h-9 rounded-full flex items-center justify-center"><IMore size={18}/></button>
                        <button onClick={exitFs} aria-label="退出全屏"
                          className="hg-chip-strong w-9 h-9 rounded-full backdrop-blur-md flex items-center justify-center pressable elev-1">
                          <ICompress size={18} />
                        </button>
                      </div>
                      {zoom.scale > 1.05 && (
                        <button
                          onClick={() => setZoom({ scale: 1, x: 0, y: 0, gesturing: false })}
                          className="hg-chip-strong absolute left-4 z-40 px-3 h-8 rounded-full backdrop-blur-md text-[11.5px] font-semibold flex items-center gap-1 pressable elev-1"
                          style={{ top: vpLandscape ? 14 : "calc(var(--sat, 0px) + 8px)" }}>
                          还原缩放 ({zoom.scale.toFixed(1)}x)
                        </button>
                      )}
                      <div className="hg-fs-seek absolute inset-x-0 z-30">
                        <div className="relative h-full" style={{ touchAction: "none" }}
                          onPointerDown={onBarDown} onPointerMove={onBarMove} onPointerUp={onBarUp} onPointerCancel={onBarUp}>
                          <div className={`absolute inset-x-0 bottom-[10px] rounded-full transition-all ${barPct !== null ? "h-[5px]" : "h-[3px]"}`}
                            style={{ background: "rgba(255,255,255,.18)" }}>
                            {bufferedBars(bufferedRanges, duration).map((bar, i) => <span key={i} className="absolute inset-y-0 rounded-full" style={{ left: `${bar.left}%`, width: `${bar.width}%`, background: "rgba(255,255,255,.42)" }} />)}
                            <div className="absolute inset-y-0 left-0 rounded-full bg-white" style={{ width: `${barProgress * 100}%` }} />
                            {/* 全屏进度条也要有滑块，不然不知道自己拖到哪 */}
                            <i className="absolute top-1/2 w-[11px] h-[11px] rounded-full bg-white -translate-y-1/2 -translate-x-1/2"
                              style={{ left: `${barProgress * 100}%`, boxShadow: "0 1px 5px rgba(0,0,0,.45)" }} />
                          </div>
                          {barPct !== null && !scrub && (
                            <div className="absolute -translate-x-1/2 -top-9 px-2.5 py-1 rounded-md hg-chip-strong backdrop-blur-md text-[12px] font-bold tabular-nums whitespace-nowrap"
                              style={{ left: `calc(16px + ${barPct} * (100% - 32px))` }}>
                              {fmtTime(barPct * (duration || 0))} / {fmtTime(duration)}
                            </div>
                          )}
                        </div>
                      </div>
                      <div className="hg-fs-controls absolute inset-x-0 z-40 flex items-center gap-3">
                        <button aria-label={paused ? "播放" : "暂停"} onClick={() => videoRef.current?.toggle()}
                          className="hg-chip shrink-0 w-9 h-9 rounded-full flex items-center justify-center pressable">
                          {paused ? <IPlayF size={18} /> : <IPauseF size={17} />}
                        </button>
                        <span className="shrink-0 text-[11.5px] font-semibold hg-ink-2 tabular-nums">{fmtTime(barPct !== null ? barPct * (duration || 0) : time)}</span>
                        <button
                          onClick={() => {
                            if (speedLock) { setSpeedLock(false); return; }
                            const seq = [1, 1.25, 1.5, 2];
                            const idx = seq.indexOf(rate);
                            setRate(seq[(idx + 1) % seq.length]);
                          }}
                          className={`ml-auto shrink-0 flex items-center gap-1 px-2.5 h-8 rounded-full text-[12px] font-bold pressable ${effRate !== 1 ? "bg-primary text-on-primary" : "hg-chip hg-ink-2"}`}>
                          <IBoltF size={12} />{effRate}x
                        </button>
                        <span className="shrink-0 text-[11.5px] hg-ink-4 tabular-nums">{fmtTime(duration)}</span>
                      </div>
                    </>
                  )}
                </div>
              ) : (
                <div className="absolute inset-0">
                  {posterUrl && <img src={posterUrl} alt="" className="w-full h-full object-contain"/>}{!error && <div className="hg-video-wait" role="status"><span>正在准备播放…</span></div>}
                  <div className="absolute inset-0" style={{ background: "rgba(0,0,0,.25)" }} />
                </div>
              )}

              {/* 取不到播放地址时播放器不会创建，错误提示要放在播放器外面，否则只会停在封面 */}
              {isActive && !playUrl && !!error && (
                <div className="absolute inset-0 z-30 flex items-center justify-center pointer-events-none">
                  <div className="hg-video-error" role="alert">
                    <span>视频暂时无法加载</span>
                    <span className="hg-video-message">{error || err}</span>
                    <button className="pressable"
                      onClick={() => { setErr(""); setPhase('loading'); onRetry?.(); }}>
                      重新加载
                    </button>
                  </div>
                </div>
              )}

              {/* 播放页底部压暗：进度条和时间压在纯视频上，没渐变会看不清 */}
              {!preview && !fs && !clean && (
                <div className="absolute inset-x-0 bottom-0 h-[34%] pointer-events-none"
                  style={{ background: "linear-gradient(0deg, rgba(6,8,12,.78) 0, rgba(6,8,12,.32) 55%, transparent 100%)" }} />
              )}
              {/* 渐变压暗，保证文字可读（清屏模式下不加压暗遮罩，只显示纯视频内容） */}
              {preview && !fs && !clean && (
                <div className="absolute inset-0 pointer-events-none"
                  style={{ background: "linear-gradient(0deg, rgba(8,11,15,.86) 0, rgba(11,14,20,.18) 26%, transparent 48%)" }} />
              )}

              {/* 竖屏下观看横屏视频：快捷「放大铺满 / 完整显示 / 全屏横屏」与双指缩放复位胶囊 */}
              {isActive && !fs && !clean && !isDesktop && ((!preview && isLandscapeVideo) || zoom.scale > 1.05) && (
                <div
                  className="hg-fit-controls absolute left-1/2 -translate-x-1/2 z-20 flex items-center gap-2"
                  style={{ top: preview ? "calc(var(--sat, 0px) + 84px)" : "64%" }}>
                  {!preview && isLandscapeVideo && (
                    <>
                      <button
                        type="button"
                        onClick={() => {
                          if (zoom.scale > 1.05) {
                            setZoom({ scale: 1, x: 0, y: 0, gesturing: false });
                            setPortraitFit("contain");
                            setFitOverride("auto");
                          } else {
                            setFitOverride("auto");
                            setPortraitFit(effectiveFit === "contain" ? "cover" : "contain");
                          }
                        }}
                        className="hg-chip-strong backdrop-blur-md px-3 h-7 rounded-full text-[11.5px] font-semibold flex items-center gap-1.5 pressable elev-1">
                        {zoom.scale > 1.05
                          ? `还原缩放 (${zoom.scale.toFixed(1)}x)`
                          : effectiveFit === "contain"
                            ? "放大铺满"
                            : "完整适应"}
                      </button>
                      <button
                        type="button"
                        onClick={enterFs}
                        className="hg-chip-strong backdrop-blur-md px-3 h-7 rounded-full text-[11.5px] font-semibold flex items-center gap-1 pressable elev-1">
                        <IExpand size={12} />横屏全屏
                      </button>
                    </>
                  )}
                  {(!isLandscapeVideo || preview) && zoom.scale > 1.05 && (
                    <button
                      type="button"
                      onClick={() => setZoom({ scale: 1, x: 0, y: 0, gesturing: false })}
                      className="hg-chip-strong backdrop-blur-md px-3 h-7 rounded-full text-[11.5px] font-semibold flex items-center gap-1 pressable elev-1">
                      还原缩放 ({zoom.scale.toFixed(1)}x)
                    </button>
                  )}
                </div>
              )}

              {preview && !clean && <>
                <header className="hg-preview-heading"><div><span className="hg-preview-selected">为你推荐</span><span className="hg-preview-source">{author}</span></div><button aria-label="搜索" onClick={()=>store.setTab("search")}><ISearch size={21}/></button></header>
                <div className="hg-preview-actions">
                  <button aria-label={muted?"取消静音":"静音"} onClick={()=>setMuted(v=>!v)}><span>{muted?<IVolMute size={24}/>:<IVol size={24}/>}</span><small>{muted?"静音":"声音"}</small></button>
                  {onFavorite&&<button onClick={onFavorite} aria-label={favorite?"取消本地收藏":"本地收藏"} aria-pressed={favorite}><span>{favorite?<IHeartF size={25}/>:<IHeart size={25}/>}</span>{!favorite&&<small>收藏</small>}</button>}
                  <button aria-label="作品详情" onClick={showDetails}><span><IInfo size={25}/></span><small>详情</small></button>
                </div>
                <div className="hg-preview-copy"><h1>{title}</h1><div className="hg-preview-meta"><span>{author}</span>{previewBadge}{score!==undefined&&<strong>评分 {score.toFixed(1)}</strong>}</div><button onClick={showDetails} className="hg-preview-synopsis"><span>{description || "发现下一部值得看的故事"}</span><b>展开</b></button></div>
                <div className="hg-preview-footer"><button className="hg-preview-watch" onClick={showDetails}><IPlayF size={17}/><span>观看完整作品{episodeCount ? ` · 共 ${episodeCount} 集` : ""}</span><IChevR size={20}/></button>
                  <input aria-label="预览进度" type="range" min={0} max={duration||1} step=".1" disabled={!duration} value={Math.min(time,duration||1)} onChange={e=>{videoRef.current?.seek(Number(e.target.value));setTime(Number(e.target.value));}} style={{"--progress":`${barProgress*100}%`} as React.CSSProperties}/>
                </div>
                {isDesktop&&<div className="hg-preview-pager"><button aria-label="上一个" disabled={!onPrevious} onClick={()=>go(-1)}><IChevronUp size={20}/></button><button aria-label="下一个" disabled={!onNext} onClick={()=>go(1)}><IChevronDown size={20}/></button><small>{queueIndex+1} / {total}</small></div>}
              </>}
              {!preview && !clean && !fs && !controlsLocked && (title || onBack) && <header className="hg-watch-heading"
                onMouseDown={e=>{if(isDesktop&&e.button===0&&!(e.target as HTMLElement).closest("button,input,select,a")){e.preventDefault();const win=getCurrentWindow();void (e.detail===2?win.toggleMaximize():win.startDragging()).catch(()=>{});}}}>
                {onBack&&<button aria-label="返回" onClick={onBack}><IBack size={22}/></button>}
                <div className="hg-watch-title"><h1>{displayTitle}</h1><p>{episodeLabel ? `${/^第/.test(episodeLabel)?episodeLabel:`第 ${episodeLabel} 集`}${episodeCount?` / 共 ${episodeCount} 集`:""}` : author}{qualityLabel ? ` · ${qualityLabel}` : ""}</p></div>
                {!isDesktop&&<><button aria-label={muted?"取消静音":"静音"} onClick={()=>setMuted(v=>!v)}>{muted?<IVolMute size={23}/>:<IVol size={23}/>}</button>{panels.episodes&&<button aria-label="选集" onClick={()=>setPanel("episodes")}><IList size={24}/></button>}<button aria-label="更多" onClick={()=>setPanel("more")}><IMore size={24}/></button></>}
                {isDesktop&&store.watching&&<PlaybackWindowActions/>}
              </header>}
            </section>
          );
        })}
      </div>

      {autoNext && !preview && active && onNextEpisode && nextPreview && !clean && !controlsLocked && !panel &&
        phase === "playing" && !err && !error && duration > 12 && duration - time <= 6 && time < duration &&
        <div className="hg-up-next" role="status">即将播放 · {nextPreview.title}</div>}

      {/* 控制条自动隐藏后，底部留一条极细的进度线，不挡画面但能看进度。
          桌面=idle 收起；手机全屏=单击清屏(clean)收起；都保留 已缓冲/已播放/未缓冲 三层颜色。 */}
      {!preview && active && !paused && !panel && !controlsLocked && (isDesktop ? (idle && !clean) : (fs && clean)) && (
        <div className="hg-idle-progress" aria-hidden="true">
          {bufferedBars(bufferedRanges, duration).map((bar, i) => (
            <i key={i} style={{ left: `${bar.left}%`, width: `${bar.width}%` }} />
          ))}
          <span style={{ width: `${Math.max(0, Math.min(1, barProgress)) * 100}%` }} />
        </div>
      )}

      {/* 移动端非全屏：只要一条可拖动的进度条 + 时间，不要一排按钮 */}
      {!preview && !isDesktop && !fs && !clean && active && (
        <MobileSeekBar time={barPct !== null ? barPct * (duration || 0) : time} duration={duration} bufferedRanges={bufferedRanges}
          onPreview={t => videoRef.current?.seek(t, "mobile_bar")}
          onCommit={t => { setTime(t); videoRef.current?.seek(t, "mobile_bar"); }}
          onFullscreen={enterFs} />
      )}

      {/* 桌面控制条 */}
      {!preview && isDesktop && (
        <PlayerControls
          paused={paused} time={time} duration={duration} bufferedRanges={bufferedRanges} rate={rate}
          muted={muted} volume={volume} theater={theater} fullscreen={fullscreen}
          visible={active && (!isDesktop || !idle || paused || !!panel)}
          seekEnabled={active && !controlsLocked}
          seekKey={playKey}
          qualityLabel={qualityBadgeText}
          qualityChoices={displayQualityList} qualitySelected={qualityCurrent} onQualitySelect={chooseQuality}
          lineChoices={lineList} lineSelected={lineCurrent} onLineSelect={id => onLineSelect?.(id)}
          qualityNote={qualityNote}
          preview={media ? { url: media.url, format: media.format } : null}
          nextDisabled={!onNextEpisode}
          nextTitle="下一集"
          onToggle={() => videoRef.current?.toggle()}
          onSeek={(t, source) => { videoRef.current?.seek(t, source); setTime(t); }}
          onRate={(r) => { setRate(r); videoRef.current?.rate(r); }}
          onMute={() => setMuted((m) => !m)}
          onVolume={(v) => setVolume(v)}
          favorite={favorite} onFavorite={onFavorite}
          onPip={togglePip}
          onLock={lockControls}
          rotation={rotation}
          onRotate={() => setRotation((r) => (r + 90) % 360)}
          onTheater={undefined}
          onFullscreen={isDesktop ? toggleFull : enterFs}
          onNext={onNextEpisode} onPrevious={onPreviousEpisode}
          mobile={!isDesktop} onEpisodes={panels.episodes?()=>setPanel("episodes"):undefined} onMore={()=>setPanel("more")}
        />
      )}

      {isDesktop ? <div className={`desktop-dock-panel ${panel ? "is-open" : ""}`}><div className="desktop-dock-inner">{panelContent}</div></div> : <Sheet open={!!panel && active} side={!isDesktop && fs && vpLandscape} z="z-[60]" onClose={() => setPanel(null)}><div role="dialog" aria-modal="true" aria-label="播放面板" className="hg-player-sheet flex flex-col">{panelContent}</div></Sheet>}
      </div>
      {hint&&<div role="status" className="absolute top-1/3 left-1/2 -translate-x-1/2 z-50 px-4 py-2 rounded-full bg-black/70 text-white text-xs pointer-events-none">{hint}</div>}
      {controlsLocked && <PlaybackLock active={active} onUnlock={() => { setControlsLocked(false); wake(); }} />}
    </div>
    </div>
  );
}

function bufferedBars(ranges: [number, number][], duration: number) {
  if (!(duration > 0)) return [] as { left: number; width: number }[];
  return ranges.filter(([start, end]) => end > start).map(([start, end]) => ({
    left: Math.max(0, Math.min(1, start / duration)) * 100,
    width: Math.max(0, Math.min(1, (end - start) / duration)) * 100,
  }));
}

/** 移动端非全屏的进度条：没有按钮，只有一条可拖动的线 + 当前/总时长。
 *  拖动时按 180ms 节流去 seek 视频本身，画面就是「对应时间的预览图」。 */
function MobileSeekBar({ time, duration, bufferedRanges = [], onPreview, onCommit, onFullscreen }: {
  time: number; duration: number; bufferedRanges?: [number, number][];
  onPreview: (t: number) => void; onCommit: (t: number) => void;
  onFullscreen: () => void;
}) {
  const [drag, setDrag] = useState<number | null>(null);
  const barRef = useRef<HTMLDivElement>(null), lastSeek = useRef(0);
  /* 判断「正在拖」必须用 ref：手指快速滑动时 React 还没来得及重渲染，
     用 state 判断会把中间的 move 全丢掉，气泡就停在按下那一下的位置。 */
  const dragging = useRef(false);
  const pctAt = (x: number) => {
    const rect = barRef.current?.getBoundingClientRect();
    if (!rect || !rect.width) return 0;
    return Math.max(0, Math.min(1, (x - rect.left) / rect.width));
  };
  const target = (pct: number) => Math.max(0, Math.min(Math.max(0, duration - 0.2), pct * duration));
  const move = (x: number) => {
    const pct = pctAt(x);
    dragging.current = true;
    setDrag(pct);
    const now = Date.now();
    if (duration > 0 && now - lastSeek.current > 180) { lastSeek.current = now; onPreview(target(pct)); }
  };
  const pct = drag ?? (duration ? time / duration : 0);
  /* 气泡跟着手指走：原来固定在正中，拖到哪儿都对不上。留出左右 28px 余量避免贴边被裁 */
  const bubbleLeft = `calc(28px + ${pct} * (100% - 56px))`;
  return <div className={`hg-mobile-seek${drag !== null ? " is-dragging" : ""}`} style={{ bottom: "calc(var(--sab, 0px) + 12px)" }}>
    {drag !== null && <div className="hg-mobile-seek-bubble" style={{ left: bubbleLeft }}>{fmtTime(target(drag))} / {fmtTime(duration)}</div>}
    <div ref={barRef} className="hg-mobile-seek-track" role="slider" aria-label="播放进度"
      aria-valuemin={0} aria-valuemax={Math.round(duration)} aria-valuenow={Math.round(drag !== null ? target(drag) : time)}
      onPointerDown={e => { e.stopPropagation(); try { e.currentTarget.setPointerCapture(e.pointerId); } catch { /* 合成事件没有真实指针，忽略 */ } move(e.clientX); }}
      onPointerMove={e => { if (dragging.current) { e.stopPropagation(); move(e.clientX); } }}
      onPointerUp={e => { if (dragging.current) { e.stopPropagation(); dragging.current = false; onCommit(target(pctAt(e.clientX))); setDrag(null); } }}
      onPointerCancel={() => { dragging.current = false; setDrag(null); }}>
      <span className="hg-mobile-seek-buffer" aria-hidden="true">
        {bufferedBars(bufferedRanges, duration).map((bar, i) => <i key={i} style={{ left: `${bar.left}%`, width: `${bar.width}%` }} />)}
      </span>
      <span className="hg-mobile-seek-fill" style={{ width: `${pct * 100}%` }} />
      <i className="hg-mobile-seek-knob" style={{ left: `${pct * 100}%` }} />
    </div>
    <div className="hg-mobile-seek-time">
      <span>{fmtTime(drag !== null ? target(drag) : time)}</span>
      <span className="hg-mobile-seek-right">
        {fmtTime(duration)}
        {/* 整排按钮可以省，但全屏入口要留着 */}
        <button type="button" aria-label="进入全屏" onClick={onFullscreen}><IExpand size={15} /></button>
      </span>
    </div>
  </div>;
}

import { forwardRef, useEffect, useImperativeHandle, useRef, useState } from "react";
import Hls from "hls.js";
import workerPath from 'hls.js/dist/hls.worker.js?url';
import { hlsPlaybackPath } from '../plugins/mediaCapabilities';
import { playbackTiming } from '../plugins/playbackTiming';
import { pluginCommand, type PreparedMedia } from "../plugins/client";
import {
  isAndroidApp, nativePlayerControl, nativePlayerOpen, nativePlayerRelease,
  nativePlayerState, nativePlayerSupported, nativePlayerUpdate,
  type NativePlacement, type NativeState,
} from "../plugins/nativePlayer";

export interface HlsLevel { index: number; height?: number; bitrate?: number; label: string }
export interface VideoHandle {
  el: () => HTMLVideoElement | null;
  /** 是否处于暂停状态；原生播放（安卓 Media3）时由宿主状态给出，不依赖 <video>。 */
  paused: () => boolean;
  /** 当前时长（秒）；未知时返回 0。 */
  duration: () => number;
  play: () => void; pause: () => void; toggle: () => void;
  seek: (time: number, source?: string) => void;
  rate: (rate: number) => void; mute: (muted: boolean) => void; volume: (volume: number) => void;
  /** HLS master 里的档位；非 HLS 返回空数组。 */
  levels: () => HlsLevel[];
  /** -1 / "auto" 表示交给 hls.js 自动选档。 */
  setLevel: (index: number | "auto") => void;
  /** 切换 VTT 字幕轨（-1 关闭）。WebView 播放改 <track> 的 mode，原生播放由前端浮层渲染。 */
  selectSubtitle: (index: number) => void;
}
interface Props {
  media: PreparedMedia; position: number; active: boolean; autoPlay?: boolean;
  onLevelsChange?: (levels: HlsLevel[], current: number) => void;
  poster?: string; muted: boolean; volume: number; rate: number; fit: "contain" | "cover" | "fill";
  scale: number; panX: number; panY: number; isGesturing: boolean; rotation?: number;
  /** 当前选中的 VTT 字幕下标，-1 表示关闭；安卓原生播放靠它渲染字幕浮层。 */
  subtitle?: number;
  onClick: () => void; onTime: (t: number) => void; onDuration: (d: number) => void;
  onSize: (w: number,h: number) => void;
  /** 已缓冲区间（秒）与最远缓冲比例；进度条据此画「已播放 / 已缓冲 / 未缓冲」三段。 */
  onBuffered: (fraction: number, ranges: [number, number][]) => void;
  onBuffer?: (seconds: number) => void;
  onPlaying: () => void; onPause: () => void; onWaiting: () => void;
  onEnded?: () => void; onError: () => void;
}

type Cue = { start: number; end: number; text: string };
type BackdropSaved = { el: HTMLElement; bgColor: string; bgColorPrio: string; bgImage: string; bgImagePrio: string };
interface NativeSession {
  id: string;
  lastPlaying: boolean;
  ended: boolean;
  startedAt: number;
  firstFrame: boolean;
  position: number;
  duration: number;
  bufferedStart: number;
  bufferedEnd: number;
  videoWidth: number;
  videoHeight: number;
  timelineAt: number;
  resume: boolean;
  timer: number | null;
  expiryTimer?: number;
  backdrop: BackdropSaved[];
  setActivity: (playing: boolean) => void;
  visibility: () => void;
}

/** 极简 WebVTT 解析：只取时间轴与纯文本，<c>/<v>/时间标签直接剥掉。 */
function parseVtt(source: string): Cue[] {
  const cues: Cue[] = [];
  const lines = source.replace(/^\uFEFF/, "").split(/\r?\n/);
  const time = (raw: string): number => {
    const m = raw.trim().match(/(?:(\d+):)?(\d{1,2}):(\d{2})(?:[.,](\d{1,3}))?/);
    if (!m) return NaN;
    return Number(m[1] || 0) * 3600 + Number(m[2]) * 60 + Number(m[3]) + Number((m[4] || "0").padEnd(3, "0")) / 1000;
  };
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (!line.includes("-->")) { i++; continue; }
    const [left, right] = line.split("-->");
    const start = time(left), end = time((right || "").split(/\s+/)[0] || "");
    i++;
    const text: string[] = [];
    while (i < lines.length && lines[i].trim() !== "") { text.push(lines[i].trim()); i++; }
    const body = text.join("\n")
      .replace(/<[^>]+>/g, "")
      .replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&nbsp;/g, " ")
      .trim();
    if (Number.isFinite(start) && Number.isFinite(end) && end > start && body) cues.push({ start, end, text: body });
  }
  cues.sort((a, b) => a.start - b.start);
  return cues;
}

/* 原生播放时视频画面在 WebView 下方：把页面根链上的底色临时清掉，WebView 透明后才能透出视频。
   只动祖先链和 html/body，退出时逐个还原内联样式。 */
function enterBackdrop(wrap: HTMLElement | null): BackdropSaved[] {
  const saved: BackdropSaved[] = [];
  const nodes = new Set<HTMLElement>();
  nodes.add(document.documentElement);
  if (document.body) nodes.add(document.body);
  let el: HTMLElement | null = wrap;
  while (el) { nodes.add(el); el = el.parentElement; }
  nodes.forEach((node) => {
    saved.push({
      el: node,
      bgColor: node.style.getPropertyValue("background-color"),
      bgColorPrio: node.style.getPropertyPriority("background-color"),
      bgImage: node.style.getPropertyValue("background-image"),
      bgImagePrio: node.style.getPropertyPriority("background-image"),
    });
    node.style.setProperty("background-color", "transparent", "important");
    node.style.setProperty("background-image", "none", "important");
  });
  document.documentElement.classList.add("hg-native-video");
  return saved;
}
function exitBackdrop(saved: BackdropSaved[]) {
  document.documentElement.classList.remove("hg-native-video");
  for (const item of saved) {
    if (item.bgColor) item.el.style.setProperty("background-color", item.bgColor, item.bgColorPrio);
    else item.el.style.removeProperty("background-color");
    if (item.bgImage) item.el.style.setProperty("background-image", item.bgImage, item.bgImagePrio);
    else item.el.style.removeProperty("background-image");
  }
}
function fillsViewport(wrap: HTMLElement | null): boolean {
  if (!wrap) return false;
  const rect = wrap.getBoundingClientRect();
  return Math.abs(rect.left) <= 2 && Math.abs(rect.top) <= 2
    && rect.width >= window.innerWidth - 2 && rect.height >= window.innerHeight - 2;
}

/** Same surface/handle as the original player, loading only host-prepared media URLs.
 *  安卓全屏场景额外走 Media3 原生播放（画面在 WebView 下方，页面控件照旧盖在上面）。 */
export default forwardRef<VideoHandle, Props>(function VideoSurface(props, forwarded) {
  const ref=useRef<HTMLVideoElement>(null), latest=useRef(props), hls=useRef<Hls|null>(null);
  const levelsRef=useRef<HlsLevel[]>([]), currentLevelRef=useRef(-1), onLevels=useRef(props.onLevelsChange);
  onLevels.current=props.onLevelsChange;
  const publishLevels = (current: number) => {
    onLevels.current?.(levelsRef.current, current);
  };
  const wrapRef=useRef<HTMLDivElement>(null), [stage,setStage]=useState({w:0,h:0});
  useEffect(()=>{const el=wrapRef.current;if(!el)return;const measure=()=>setStage({w:el.clientWidth,h:el.clientHeight});measure();const ro=new ResizeObserver(measure);ro.observe(el);return()=>ro.disconnect();},[]);
  const playAttempt=useRef(0), wantsPlay=useRef(props.autoPlay!==false);
  /** 最近一次 seek 的目标落在已缓冲区间内：这次不触发加载态，也不重新拉流。 */
  const bufferedSeek=useRef(false);
  /* 时长还没就绪（加载中/清单未解析）时用户点了进度条：先记下来，元数据到了按它定位，
     别被自动续播位置覆盖回去。 */
  const pendingSeek=useRef<number|null>(null);
  const hlsState=useRef<{ url: string; manifestParsed: boolean; manifestLoading: boolean; stopped: boolean }|null>(null);
  const nativeRef=useRef<NativeSession|null>(null);
  const [nativeOn,setNativeOn]=useState(false);
  const [subtitleCue,setSubtitleCue]=useState("");
  const subtitleCuesRef=useRef<Cue[]>([]), subtitleAbort=useRef<AbortController|null>(null), lastCueRef=useRef("");
  latest.current=props;

  const refreshCue=()=>{
    const n=nativeRef.current, cues=subtitleCuesRef.current;
    if(!n||!cues.length){if(lastCueRef.current){lastCueRef.current="";setSubtitleCue("");}return;}
    let time=n.position;
    if(n.lastPlaying)time+=(performance.now()-n.timelineAt)/1000*(latest.current.rate||1);
    let text="";
    for(const cue of cues){if(time>=cue.start&&time<cue.end){text=cue.text;break;}}
    if(text!==lastCueRef.current){lastCueRef.current=text;setSubtitleCue(text);}
  };
  const applySubtitle=(index:number)=>{
    const tracks=latest.current.media.playback.subtitles?.filter(t=>t.format==="vtt")??[];
    subtitleAbort.current?.abort();subtitleAbort.current=null;
    subtitleCuesRef.current=[];lastCueRef.current="";setSubtitleCue("");
    if(nativeRef.current){
      const track=index>=0?tracks[index]:undefined;
      if(!track)return;
      const controller=new AbortController();subtitleAbort.current=controller;
      void fetch(track.url,{signal:controller.signal})
        .then(response=>{if(!response.ok)throw new Error(`字幕加载失败 ${response.status}`);return response.text();})
        .then(text=>{if(controller.signal.aborted)return;subtitleCuesRef.current=parseVtt(text);refreshCue();})
        .catch(()=>{});
      return;
    }
    const v=ref.current;
    if(v)Array.from(v.textTracks).forEach((t,i)=>{t.mode=i===index?"showing":"disabled";});
  };
  const publishBuffered=(v:HTMLVideoElement)=>{
    const ranges:[number,number][]=[];
    for(let i=0;i<v.buffered.length;i++)ranges.push([v.buffered.start(i),v.buffered.end(i)]);
    const d=Number.isFinite(v.duration)&&v.duration>0?v.duration:0;
    latest.current.onBuffered(d&&ranges.length?ranges[ranges.length-1][1]/d:0,ranges);
    let ahead=0;
    for(let i=0;i<v.buffered.length;i++)if(v.buffered.start(i)<=v.currentTime+.1&&v.buffered.end(i)>v.currentTime)ahead=v.buffered.end(i)-v.currentTime;
    latest.current.onBuffer?.(ahead);
  };
  const inBuffered=(v:HTMLVideoElement,t:number)=>{
    for(let i=0;i<v.buffered.length;i++){
      const start=v.buffered.start(i),end=v.buffered.end(i);
      if(t>=start-.05&&t<=end-.05)return true;
    }
    return false;
  };
  const stopHlsLoad=()=>{
    const engine=hls.current;
    if(!engine)return;
    engine.stopLoad();
    if(hlsState.current){
      hlsState.current.stopped=true;
      if(!hlsState.current.manifestParsed)hlsState.current.manifestLoading=false;
    }
  };
  const resumeHlsLoad=(targetPos?: number)=>{
    const engine=hls.current;
    const st=hlsState.current;
    if(!engine||!st)return;
    const v=ref.current;
    const pos=targetPos??(v&&v.readyState>=1?v.currentTime:Math.max(0,latest.current.position));
    if(!st.manifestParsed){
      if(!st.manifestLoading){
        st.manifestLoading=true;
        st.stopped=false;
        engine.loadSource(st.url);
        engine.startLoad(pos);
      }else if(st.stopped){
        st.stopped=false;
        engine.startLoad(pos);
      }
      return;
    }
    st.stopped=false;
    engine.startLoad(pos);
  };
  const play=()=>{
    const native=nativeRef.current;
    if(native){
      if(!latest.current.active||document.hidden)return;
      wantsPlay.current=true;
      const run=native.ended
        ? (()=>{native.ended=false;return nativePlayerControl(native.id,"seek",0).then(()=>nativePlayerControl(native.id,"play"));})()
        : nativePlayerControl(native.id,"play");
      void run.catch(()=>{});
      return;
    }
    const v=ref.current;
    if(!v || !latest.current.active || document.hidden)return;
    wantsPlay.current=true;
    if(hls.current && hlsState.current && (hlsState.current.stopped || (!hlsState.current.manifestParsed && !hlsState.current.manifestLoading) || !hls.current.loadingEnabled)){
      resumeHlsLoad();
    }
    const attempt=++playAttempt.current, sessionId=latest.current.media.sessionId;
    if((v.paused || v.readyState<3) && !bufferedSeek.current)latest.current.onWaiting();
    void v.play().catch((error:unknown)=>{
      if(attempt!==playAttempt.current || sessionId!==latest.current.media.sessionId || !latest.current.active || document.hidden)return;
      const name=(error as {name?:string})?.name;
      if(name==='AbortError')return; // Source changes and pause interrupt pending play promises.
      if(name==='NotAllowedError'){wantsPlay.current=false;latest.current.onPause();}
      else latest.current.onError();
    });
  };
  const pause=()=>{
    wantsPlay.current=false;playAttempt.current++;
    const native=nativeRef.current;
    if(native){
      void nativePlayerControl(native.id,"pause").catch(()=>{});
      if(native.lastPlaying){native.lastPlaying=false;native.setActivity(false);latest.current.onPause();}
      return;
    }
    const v=ref.current;if(!v)return;const alreadyPaused=v.paused;v.pause();if(alreadyPaused)latest.current.onPause();
  };
  useImperativeHandle(forwarded,()=>({
    el:()=>ref.current, play, pause,
    paused:()=>{const n=nativeRef.current;if(n)return !n.lastPlaying;const v=ref.current;return v?v.paused:true;},
    duration:()=>{const n=nativeRef.current;if(n)return n.duration;const v=ref.current;return v&&Number.isFinite(v.duration)?v.duration:0;},
    toggle:()=>{if(nativeRef.current){if(nativeRef.current.lastPlaying)pause();else play();return;}const v=ref.current;if(v?.paused)play();else pause();},
    seek:(t)=>{
      const native=nativeRef.current;
      if(native){
        if(!Number.isFinite(t))return;
        const total=native.duration>0?native.duration:0;
        const target=Math.max(0,total>0?Math.min(total-.15,t):t);
        /* 目标落在已缓冲区间内：按已缓冲跳转处理，不显示加载态。 */
        const covered=native.bufferedEnd>native.bufferedStart&&target>=native.bufferedStart-.05&&target<=native.bufferedEnd-.05;
        bufferedSeek.current=covered;
        if(covered)window.setTimeout(()=>{bufferedSeek.current=false;},800);
        native.ended=false;
        native.position=target;native.timelineAt=performance.now();
        void nativePlayerControl(native.id,"seek",target).catch(()=>{});
        latest.current.onTime(target);refreshCue();
        return;
      }
      const v=ref.current;if(!v || !Number.isFinite(t))return;
      if(!Number.isFinite(v.duration)||v.duration<=0){pendingSeek.current=t;latest.current.onTime(t);return;}
      pendingSeek.current=null;
      const target=Math.max(0,Math.min(v.duration-.15,t));
      /* 目标已在缓冲区间内：浏览器本地即可解码，不重新拉流、不进加载态。 */
      const covered=inBuffered(v,target);
      bufferedSeek.current=covered;
      if(covered){window.setTimeout(()=>{bufferedSeek.current=false;},800);}
      else resumeHlsLoad(target);
      v.currentTime=target;latest.current.onTime(target);
    },
    rate:(value)=>{const n=nativeRef.current;if(n){void nativePlayerControl(n.id,"rate",value).catch(()=>{});return;}if(ref.current)ref.current.playbackRate=value;},
    mute:(muted)=>{const n=nativeRef.current;if(n){void nativePlayerControl(n.id,"volume",muted?0:latest.current.volume).catch(()=>{});return;}if(ref.current)ref.current.muted=muted;},
    volume:(value)=>{const n=nativeRef.current;if(n){void nativePlayerControl(n.id,"volume",latest.current.muted?0:value).catch(()=>{});return;}if(ref.current)ref.current.volume=value;},
    levels:()=>levelsRef.current,
    setLevel:(index)=>{const target=index==="auto"?-1:index;if(hls.current)hls.current.currentLevel=target;currentLevelRef.current=target;publishLevels(target);},
    selectSubtitle:(index)=>{applySubtitle(index);},
  }),[]);

  useEffect(()=>{
    const media=latest.current.media;
    let disposed=false, cleanup: (()=>void)|null=null;
    levelsRef.current=[];currentLevelRef.current=-1;
    pendingSeek.current=null;
    playAttempt.current++;wantsPlay.current=latest.current.autoPlay!==false;
    const activity=(playing:boolean)=>void pluginCommand("media.activity",{sessionId:media.sessionId,version:media.version,playing}).then(()=>{if(!playing)window.dispatchEvent(new Event("hpp.playback.idle"));}).catch(()=>{});

    const startWeb=():()=>void=>{
      const v=ref.current!;let webDisposed=false,failed=false,resume=false;
      const started=performance.now(); let firstFrame: number | undefined;
      const p=latest.current;
      let ended=false, previousTime=v.currentTime;
      /* 部分 WebView 在跳转恢复后不再补发 playing 事件，只靠 timeupdate 推进；连续两次推进后手动结束等待态。 */
      let seekWait: { at: number; advanced: boolean } | null = null;
      const finish=()=>{if(!webDisposed&&!ended){ended=true;seekWait=null;latest.current.onEnded?.();}};
      const timeUpdate=()=>{
        const time=v.currentTime, advanced=time>previousTime+.01;
        if(time<previousTime-.5)ended=false;
        previousTime=time;
        if(seekWait&&!v.paused&&!v.seeking&&v.readyState>=2){
          if(time>seekWait.at+.05){
            if(seekWait.advanced){seekWait=null;latest.current.onPlaying();}
            else{seekWait.at=time;seekWait.advanced=true;}
          }else if(time<seekWait.at-.5){seekWait.at=time;seekWait.advanced=false;}
        }
        if(advanced&&wantsPlay.current&&latest.current.active&&!document.hidden&&!v.seeking&&Number.isFinite(v.duration)&&v.duration>0&&time>=v.duration-.3)finish();
      };
      const fail=()=>{if(!webDisposed&&!failed){failed=true;latest.current.onError();}};
      const metadata=()=>{
        if(Number.isFinite(v.duration)){
          const max=Math.max(0,v.duration-.15);
          const pending=pendingSeek.current;
          const target=pending!==null?Math.max(0,Math.min(max,pending)):(p.position>0?Math.min(p.position,max):null);
          if(target!==null){v.currentTime=target;previousTime=v.currentTime;publishBuffered(v);latest.current.onTime(target);}
        }
        pendingSeek.current=null;
        publishBuffered(v);if(latest.current.active&&wantsPlay.current)play();
      };
      const seeked=()=>{previousTime=v.currentTime;bufferedSeek.current=false;if(!v.paused&&latest.current.active&&!v.ended)seekWait={at:v.currentTime,advanced:false};publishBuffered(v);};
      const seeking=()=>{seekWait=null;};
      const playing=()=>{if(!webDisposed){seekWait=null;bufferedSeek.current=false;dimensions();activity(true);latest.current.onPlaying();}};
      const paused=()=>{if(!webDisposed&&v.paused){activity(false);latest.current.onTime(v.currentTime);if(!v.ended){if(wantsPlay.current&&latest.current.active&&v.readyState<3)latest.current.onWaiting();else latest.current.onPause();}}};
      const visibility=()=>{
        if(document.hidden){
          resume=wantsPlay.current||!v.paused;
          v.pause();
          stopHlsLoad();
        }else if(latest.current.active){
          const shouldPlay=resume;
          resume=false;
          if(shouldPlay || (hlsState.current?.stopped && v.readyState<1)){
            resumeHlsLoad();
          }
          if(shouldPlay)play();
        }
      };
      v.muted=p.muted;v.volume=p.volume;v.playbackRate=p.rate;
      v.addEventListener("loadedmetadata",metadata);v.addEventListener("durationchange",dimensions);v.addEventListener("error",fail);v.addEventListener("playing",playing);v.addEventListener("pause",paused);v.addEventListener("ended",finish);v.addEventListener("timeupdate",timeUpdate);v.addEventListener("seeked",seeked);v.addEventListener("seeking",seeking);document.addEventListener("visibilitychange",visibility);
      let syncLevelSize = () => {};
      if(p.media.format==="hls"&&hlsPlaybackPath(v)==="mse"){
        const shouldLoad=p.active&&!document.hidden;
        const engine=new Hls({enableWorker:true,workerPath,autoStartLoad:shouldLoad,startPosition:Math.max(0,p.position),backBufferLength:30,interstitialsController:undefined,contentSteeringController:undefined,enableInterstitialPlayback:false});
        hls.current=engine;
        hlsState.current={url:p.media.url,manifestParsed:false,manifestLoading:shouldLoad,stopped:!shouldLoad};
        engine.attachMedia(v);
        if(shouldLoad)engine.loadSource(p.media.url);
        engine.on(Hls.Events.MANIFEST_PARSED,()=>{if(hlsState.current){hlsState.current.manifestParsed=true;hlsState.current.manifestLoading=false;}});
        const collectLevels=()=>{
          levelsRef.current=engine.levels.map((level,i)=>{
            const height=level.height||undefined;
            /* 很多 master m3u8 不写 RESOLUTION，hls.js 只能拿到码率。
               这里按码率给一个大致档位，避免界面出现没意义的「档位 1」。 */
            const bitrate=level.bitrate||undefined;
            const guess=height?`${height}P`:bitrate&&bitrate>=8_000_000?"2160P":bitrate&&bitrate>=4_000_000?"1080P":bitrate&&bitrate>=2_000_000?"720P":bitrate&&bitrate>=1_000_000?"480P":bitrate?"360P":"原画";
            return {index:i,height,bitrate,label:guess};
          });
          currentLevelRef.current=engine.currentLevel??-1;
          publishLevels(currentLevelRef.current);
        };
        /* 当前档真正解出画面后，用实际分辨率把估算值纠正过来（竖屏取短边） */
        const syncLevelSize=()=>{
          const el=ref.current, i=Math.max(0,currentLevelRef.current), level=levelsRef.current[i];
          if(!el||!level||!el.videoWidth||!el.videoHeight)return;
          const h=Math.min(el.videoWidth,el.videoHeight);
          if(h===level.height)return;
          levelsRef.current[i]={...level,height:h,label:`${h}P`};
          publishLevels(currentLevelRef.current);
        };
        v.addEventListener("loadeddata",syncLevelSize);v.addEventListener("resize",syncLevelSize);
        engine.on(Hls.Events.MANIFEST_PARSED,collectLevels);
        engine.on(Hls.Events.LEVELS_UPDATED,collectLevels);
        engine.on(Hls.Events.LEVEL_SWITCHED,(_,data)=>{currentLevelRef.current=data.level;publishLevels(data.level);});
        engine.on(Hls.Events.ERROR,(_,data)=>{if(data.fatal){if(hlsState.current){hlsState.current.stopped=true;hlsState.current.manifestLoading=false;}fail();}});
      }else v.src=p.media.url;
      playbackTiming(p.media.sessionId,'media-load');
      if(v.requestVideoFrameCallback)firstFrame=v.requestVideoFrameCallback(()=>{if(!webDisposed){playbackTiming(p.media.sessionId,'first-frame',started);if(p.media.requestedAt!==undefined)playbackTiming(p.media.sessionId,'intent-to-first-frame',p.media.requestedAt);}});
      const expiry=p.media.playback.expiresAt;
      const timer=expiry?window.setTimeout(fail,Math.max(1000,Math.min(2_147_483_647,expiry-Date.now()-5000))):undefined;
      return()=>{webDisposed=true;playAttempt.current++;if(firstFrame!==undefined)v.cancelVideoFrameCallback(firstFrame);clearTimeout(timer);activity(false);document.removeEventListener("visibilitychange",visibility);v.removeEventListener("loadedmetadata",metadata);v.removeEventListener("durationchange",dimensions);v.removeEventListener("error",fail);v.removeEventListener("playing",playing);v.removeEventListener("pause",paused);v.removeEventListener("ended",finish);v.removeEventListener("timeupdate",timeUpdate);v.removeEventListener("seeked",seeked);v.removeEventListener("seeking",seeking);v.removeEventListener("loadeddata",syncLevelSize);v.removeEventListener("resize",syncLevelSize);hls.current?.destroy();hls.current=null;hlsState.current=null;v.pause();v.removeAttribute("src");v.load();};
    };

    /* 安卓全屏：把同一份 HLS/直链交给 Media3 原生播放，DOM 只保留控件和字幕浮层。
       任何一步失败（插件不可用、打开被拒）都自动回退 WebView 播放。 */
    const beginNative=async():Promise<boolean>=>{
      const wrap=wrapRef.current;
      if(!wrap)return false;
      const id=`np-${Date.now().toString(36)}-${Math.random().toString(36).slice(2,8)}`;
      const rect=wrap.getBoundingClientRect();
      const p=latest.current;
      const placement:NativePlacement={
        rect:{left:rect.left,top:rect.top,width:rect.width,height:rect.height},
        dpr:window.devicePixelRatio||1,
        fit:p.fit,scale:p.scale,panX:p.panX,panY:p.panY,rotation:p.rotation||0,
      };
      const autoPlay=p.autoPlay!==false&&p.active&&!document.hidden;
      const startedAt=performance.now();
      try{
        await nativePlayerOpen({
          id,url:media.url,sessionId:media.sessionId,version:media.version,format:media.format,
          start:Math.max(0,p.position||0),volume:p.muted?0:p.volume,rate:p.rate,autoPlay,...placement,
        });
      }catch{return false;}
      if(disposed){void nativePlayerRelease(id).catch(()=>{});return true;}
      wantsPlay.current=autoPlay;
      const backdrop=enterBackdrop(wrap);
      const session:NativeSession={
        id,lastPlaying:false,ended:false,startedAt,firstFrame:false,position:Math.max(0,p.position||0),duration:0,
        bufferedStart:0,bufferedEnd:0,videoWidth:0,videoHeight:0,timelineAt:performance.now(),resume:false,
        timer:null,backdrop,setActivity:activity,visibility:()=>{},
      };
      session.visibility=()=>{
        const current=nativeRef.current;
        if(!current||disposed)return;
        if(document.hidden){
          current.resume=wantsPlay.current||current.lastPlaying;
          wantsPlay.current=false;
          void nativePlayerControl(current.id,"pause").catch(()=>{});
        }else if(latest.current.active){
          const should=current.resume;current.resume=false;
          if(should){wantsPlay.current=true;void nativePlayerControl(current.id,"play").catch(()=>{});}
        }
      };
      document.addEventListener("visibilitychange",session.visibility);
      nativeRef.current=session;
      setNativeOn(true);
      playbackTiming(media.sessionId,"media-load");
      const expiry=media.playback.expiresAt;
      if(expiry)session.expiryTimer=window.setTimeout(()=>{if(!disposed)latest.current.onError();},Math.max(1000,Math.min(2_147_483_647,expiry-Date.now()-5000)));
      const poll=async()=>{
        const current=nativeRef.current;
        if(disposed||!current||current.id!==id)return;
        let state:NativeState;
        try{state=await nativePlayerState(id);}catch{return;}
        const now=nativeRef.current;
        if(disposed||!now||now.id!==id)return;
        if(!state.exists||state.error){latest.current.onError();return;}
        now.timelineAt=performance.now();
        if(state.duration>0&&Math.abs(state.duration-now.duration)>.01){
          now.duration=state.duration;
          latest.current.onDuration(state.duration);
        }
        if(state.videoWidth&&(state.videoWidth!==now.videoWidth||state.videoHeight!==now.videoHeight)){
          now.videoWidth=state.videoWidth;now.videoHeight=state.videoHeight;
          latest.current.onSize(state.videoWidth,state.videoHeight);
        }
        now.position=state.position;
        now.bufferedStart=state.bufferedStart;now.bufferedEnd=state.bufferedEnd;
        const total=state.duration>0?state.duration:0;
        const ranges:[number,number][]=state.bufferedEnd>state.bufferedStart?[[state.bufferedStart,state.bufferedEnd]]:[];
        latest.current.onBuffered(total>0?Math.min(1,state.bufferedEnd/total):0,ranges);
        latest.current.onBuffer?.(Math.max(0,state.bufferedEnd-state.position));
        latest.current.onTime(state.position);
        if(state.phase==="ended"){
          if(!now.ended){
            now.ended=true;now.lastPlaying=false;now.setActivity(false);latest.current.onEnded?.();
          }
          now.lastPlaying=false;
        }else{
          if(state.position<0.5)now.ended=false;
          if(state.playing){
            if(!now.lastPlaying){
              bufferedSeek.current=false;
              latest.current.onPlaying();
              now.setActivity(true);
              if(!now.firstFrame){now.firstFrame=true;playbackTiming(media.sessionId,"first-frame",now.startedAt);if(media.requestedAt!==undefined)playbackTiming(media.sessionId,"intent-to-first-frame",media.requestedAt);}
            }
            now.lastPlaying=true;
          }else{
            if(now.lastPlaying){
              now.lastPlaying=false;now.setActivity(false);latest.current.onTime(state.position);
              latest.current.onPause();
            }
            if(state.phase==="buffering"&&state.playWhenReady&&!bufferedSeek.current)latest.current.onWaiting();
          }
        }
        refreshCue();
        if(disposed||nativeRef.current!==now)return;
        now.timer=window.setTimeout(()=>{void poll();},200);
      };
      void poll();
      return true;
    };

    const run=()=>{
      if(isAndroidApp()&&fillsViewport(wrapRef.current)){
        void (async()=>{
          const supported=await nativePlayerSupported();
          if(disposed)return;
          if(supported){
            const started=await beginNative();
            if(disposed||started)return;
          }
          cleanup=startWeb();
        })();
      }else{
        cleanup=startWeb();
      }
    };
    run();
    return()=>{
      disposed=true;
      cleanup?.();
      const n=nativeRef.current;
      if(n){
        nativeRef.current=null;
        if(n.timer!==null)clearTimeout(n.timer);
        if(n.expiryTimer!==undefined)clearTimeout(n.expiryTimer);
        document.removeEventListener("visibilitychange",n.visibility);
        void nativePlayerRelease(n.id).catch(()=>{});
        exitBackdrop(n.backdrop);
        subtitleAbort.current?.abort();subtitleAbort.current=null;subtitleCuesRef.current=[];lastCueRef.current="";
        setNativeOn(false);setSubtitleCue("");
      }
    };
  },[props.media.sessionId,props.media.version]);

  useEffect(()=>{const v=ref.current;if(v){v.muted=props.muted;v.volume=props.volume;v.playbackRate=props.rate;}
    const n=nativeRef.current;
    if(n){
      void nativePlayerControl(n.id,"volume",props.muted?0:props.volume).catch(()=>{});
      void nativePlayerControl(n.id,"rate",props.rate).catch(()=>{});
    }
  },[props.muted,props.volume,props.rate]);
  useEffect(()=>{
    if(!props.active||document.hidden){
      ref.current?.pause();stopHlsLoad();
      if(nativeRef.current)pause();
    }else if(hls.current&&hlsState.current&&(hlsState.current.stopped||(!hlsState.current.manifestParsed&&!hlsState.current.manifestLoading))){
      resumeHlsLoad();
    }
  },[props.active,props.media.sessionId,props.media.version]);
  /* 原生播放的字幕：选中轨变化时重新拉取 VTT 并在浮层里渲染 */
  useEffect(()=>{if(nativeOn)applySubtitle(props.subtitle??-1);},[nativeOn,props.subtitle]);
  /* 原生画面尺寸/变换跟播放器当前布局与手势保持同步 */
  useEffect(()=>{
    if(!nativeOn)return;
    const sync=()=>{
      const n=nativeRef.current,wrap=wrapRef.current;
      if(!n||!wrap)return;
      const rect=wrap.getBoundingClientRect();
      void nativePlayerUpdate({
        id:n.id,
        rect:{left:rect.left,top:rect.top,width:rect.width,height:rect.height},
        dpr:window.devicePixelRatio||1,
        fit:props.fit,scale:props.scale,panX:props.panX,panY:props.panY,rotation:props.rotation||0,
      }).catch(()=>{});
    };
    sync();
    const ro=wrapRef.current?new ResizeObserver(sync):null;
    if(ro&&wrapRef.current)ro.observe(wrapRef.current);
    window.addEventListener("resize",sync);window.addEventListener("orientationchange",sync);
    return()=>{ro?.disconnect();window.removeEventListener("resize",sync);window.removeEventListener("orientationchange",sync);};
  },[nativeOn,props.fit,props.scale,props.panX,props.panY,props.rotation]);

  const dimensions=()=>{const v=ref.current!;if(Number.isFinite(v.duration))latest.current.onDuration(v.duration);if(v.videoWidth)latest.current.onSize(v.videoWidth,v.videoHeight);};
  const rotation=props.rotation||0, quarter=rotation===90||rotation===270;
  return <div ref={wrapRef} className="absolute inset-0 overflow-hidden" onClick={props.onClick}>
    <video ref={ref} playsInline preload="auto" autoPlay={props.autoPlay && props.active} crossOrigin="anonymous" poster={props.poster} className="hg-video w-full h-full"
      style={{
        objectFit:props.fit,
        position:quarter?"absolute":undefined,
        left:quarter?"50%":undefined, top:quarter?"50%":undefined,
        width:quarter?stage.h:undefined, height:quarter?stage.w:undefined,
        transform:`${quarter?"translate(-50%, -50%) ":""}translate(${props.panX}px, ${props.panY}px) scale(${props.scale}) rotate(${rotation}deg)`,
        transition:props.isGesturing?"none":"transform .2s ease"
      }}
      onLoadedMetadata={e=>{dimensions();publishBuffered(e.currentTarget);}}
      onLoadedData={e=>{dimensions();publishBuffered(e.currentTarget);}}
      onTimeUpdate={e=>{latest.current.onTime(e.currentTarget.currentTime);publishBuffered(e.currentTarget);}}
      onProgress={e=>publishBuffered(e.currentTarget)}
      onPlay={()=>{if(!ref.current?.paused){wantsPlay.current=true;if(!bufferedSeek.current)latest.current.onWaiting();}}}
      onWaiting={()=>{if(!ref.current?.paused&&!bufferedSeek.current)latest.current.onWaiting();}}
      onSeeking={()=>{if(!ref.current?.paused&&!bufferedSeek.current)latest.current.onWaiting();}}
      onSeeked={()=>{const v=ref.current;if(v&&!v.paused&&v.readyState>=3)latest.current.onPlaying();}}>
      {props.media.playback.subtitles?.filter(t=>t.format==="vtt").map((t,i)=><track key={t.url} kind="subtitles" src={t.url} label={t.label||t.language||`字幕 ${i+1}`} srcLang={t.language} default={t.default}/>)}
    </video>
    {nativeOn&&subtitleCue?<div className="hg-native-subtitle" aria-live="off">{subtitleCue}</div>:null}
  </div>;
});

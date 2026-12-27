import { IPlayF } from "../icons";
import { fmtTime } from "../format";
import { cardDurationKey, useRememberedDuration } from "./cardDurations";
import { useEffect, useRef, useState } from "react";
import type { ImageRef, MediaItem } from "./protocol";
import { pluginCommand, releaseMedia } from "./client";
import CardPreview from "./CardPreview";
import { STOP_PREVIEWS, STOP_PREVIEW_ITEM, type PreviewIdentity } from "./previewBus";
import { cardMinFor, cardRatioFor, coverFitFor, ratioCss, useHost } from "./HostContext";
import { useStore } from "../store";
import { cardRoute } from "./cardRoute";
import { useCardPress } from "./CardMenu";
import { WatchBadge, useObserveWatchCounts, useWorkWatchStatus } from "./WatchBadge";
import type { WatchStatus } from "./watchStatus";

const assetKey = (asset: ImageRef) => JSON.stringify(asset);
const favoriteKey = (pluginId: string, mediaId: string) => JSON.stringify([pluginId, mediaId]);

export function FavoriteMark({ pluginId, mediaId }: { pluginId: string; mediaId: string }) {
  const host = useHost();
  if (!host.library.some(entry => entry.favorite && favoriteKey(entry.pluginId, entry.mediaId) === favoriteKey(pluginId, mediaId))) return null;
  return <span className="hg-favorite-mark" role="img" aria-label="该视频已收藏" title="该视频已收藏">♥️</span>;
}

/** 标题取前 n 个字符。用 Array.from 按码点切，emoji 开头的标题不会只剩半个字。 */
export const titleChars = (title: string, n = 2) => Array.from(title).slice(0, n).join("");

/** 多集作品不在卡片上显示时长——进详情页后每个分集各自标时长。 */
export const isMultiCard = (item: MediaItem) => (item.episodeCount ?? 0) > 1 || (item.totalEpisodes ?? 0) > 1;
/** 卡片右下角的时长：列表数据优先，其次用预览时记住的结果。 */
export function durationForCard(item: MediaItem, fallback?: number) {
  if (isMultiCard(item)) return undefined;
  const seconds = item.durationSec ?? fallback;
  return seconds && Number.isFinite(seconds) && seconds > 0 ? seconds : undefined;
}
export function DurationBadge({ seconds, cacheKey }: { seconds?: number; cacheKey?: string }) {
  const remembered = useRememberedDuration(cacheKey);
  const value = seconds && seconds > 0 ? seconds : remembered;
  return value && value > 0 ? <b className="hg-duration-badge">{fmtTime(value)}</b> : null;
}

/** 源返回的 type 大多是英文裸值（movie / tv），直接铺在标题下面很怪，这里转成中文。 */
const TYPE_LABEL: Record<string, string> = {
  movie: "电影", film: "电影", cinema: "电影",
  tv: "剧集", series: "剧集", tvshow: "剧集", "tv show": "剧集", drama: "剧集", episode: "剧集",
  anime: "动漫", animation: "动漫", cartoon: "动漫",
  variety: "综艺", show: "综艺", talk: "脱口秀",
  documentary: "纪录片", doc: "纪录片",
  short: "短剧", shortplay: "短剧", microdrama: "短剧",
  music: "音乐", mv: "MV",
};
/**
 * 是否值得先播预览。列表里的 `episodeCount` 大多数是空的（实测 95 条里 83 条为空），
 * 所以这里乐观一点：拿不准就先预览，`CardPreview` 拿到详情后确认是多集会交回详情页。
 * 角标已经写了集数的明显是剧集，就不浪费一次请求了。
 */
export function mayPreview(_item: MediaItem) {
  /* 一律先试预览。列表里的 episodeCount / badge 多半是采集站写死的「全 24 集」，
     据此提前否掉会让大部分卡片直接跳播放页。真正是不是单集由 CardPreview
     拿到详情后判断：没有可播剧集时才交回卡片走详情页。 */
  return true;
}

export function typeLabel(type?: string) {
  if (!type) return "";
  const key = type.trim().toLowerCase();
  return TYPE_LABEL[key] || type.trim();
}
/** 卡片标题下面那行副信息：年份 · 类型 · 集数，缺什么省什么，绝不换行。 */
export function metaLine(item: MediaItem) {
  return [
    item.year ? String(item.year) : "",
    typeLabel(item.type),
    item.episodeCount && item.episodeCount > 1 ? `${item.episodeCount} 集` : "",
  ].filter(Boolean).join(" · ");
}

/**
 * 资源会话是宿主的有限资源（和播放会话共用），而片库里每张卡都单独准备封面时
 * 184 张卡就是 184 个会话，直接把上限 64 撞满 —— 结果卡片预览的 media.prepare
 * 拿到 RATE_LIMITED，表现就是「点卡片没反应」。
 * 这里把同一批渲染里所有组件的请求合并成按插件分批的 assets.prepare，
 * 并把 URL 按 assetKey 全局共享；一个插件通常只要 1~2 个会话。
 */
interface AssetRequest { assets: ImageRef[]; resolve: (urls: string[]) => void; reject: (error: unknown) => void }
const pendingAssets = new Map<string, AssetRequest[]>();
const sharedAssetUrls = new Map<string, string>();
/* 每个 URL 属于哪个资源会话，以及还有几个组件在用它。
   切走某个源时组件卸载，引用归零就释放会话 —— 宿主会 cancel 该会话的
   所有在途请求，慢源就不会继续占着封面并发槽了。 */
const sharedAssetSessions = new Map<string, string>();
const sharedAssetRefs = new Map<string, number>();
function dropAsset(key: string) {
  /* 必须延后到本轮渲染结束再判断：翻页时 encoded 变了会先跑一次 cleanup（引用减到 0），
     紧接着同一个 effect 又挂上（引用加回来）。如果在这里立刻删 URL，
     旧卡片会瞬间拿不到地址重新加载 —— 就是「往下滚动整页闪一下」。
     整个 drop 都放进 microtask，加回来就什么都不做。 */
  queueMicrotask(() => {
    if ((sharedAssetRefs.get(key) || 0) > 0) return;
    sharedAssetUrls.delete(key);
    const session = sharedAssetSessions.get(key);
    if (!session) return;
    sharedAssetSessions.delete(key);
    for (const owner of sharedAssetSessions.values()) if (owner === session) return;
    releaseMedia(session);
  });
}
let assetFlushQueued = false;
function flushAssets() {
  assetFlushQueued = false;
  for (const [pluginId, requests] of pendingAssets) {
    pendingAssets.delete(pluginId);
    const unique = new Map<string, ImageRef>();
    for (const request of requests) for (const asset of request.assets) {
      const key = assetKey(asset);
      if (!unique.has(key) && !sharedAssetUrls.has(key)) unique.set(key, asset);
    }
    const all = [...unique.values()];
    void (async () => {
      try {
        for (let start = 0; start < all.length; start += 200) {
          const chunk = all.slice(start, start + 200);
          const result = await pluginCommand<{ sessionId: string; urls: string[] }>("assets.prepare", { id: pluginId, assets: chunk });
          chunk.forEach((asset, index) => {
            const url = result.urls[index];
            if (!url) return;
            const key = assetKey(asset);
            sharedAssetUrls.set(key, url);
            sharedAssetSessions.set(key, result.sessionId);
          });
        }
        for (const request of requests) request.resolve(request.assets.map(asset => sharedAssetUrls.get(assetKey(asset)) || ""));
      } catch (error) {
        for (const request of requests) request.reject(error);
      }
    })();
  }
}
function prepareAssets(pluginId: string, assets: ImageRef[]): Promise<string[]> {
  return new Promise((resolve, reject) => {
    let list = pendingAssets.get(pluginId);
    if (!list) pendingAssets.set(pluginId, list = []);
    list.push({ assets, resolve, reject });
    if (!assetFlushQueued) {
      assetFlushQueued = true;
      queueMicrotask(flushAssets);
    }
  });
}

export function useAssetUrls(pluginId: string, assets: ImageRef[]) {
  const [urls, setUrls] = useState<string[]>([]);
  const encoded = JSON.stringify(assets);
  useEffect(() => {
    let disposed = false;
    const list = JSON.parse(encoded) as ImageRef[];
    const keys = list.map(assetKey);
    for (const key of keys) sharedAssetRefs.set(key, (sharedAssetRefs.get(key) || 0) + 1);
    const apply = () => { if (!disposed) setUrls(keys.map(key => sharedAssetUrls.get(key) || "")); };
    apply(); // 同步先按已有缓存映射，避免换内容时按位置残留旧地址
    const missing = list.filter((_, index) => !sharedAssetUrls.has(keys[index]));
    if (missing.length) void prepareAssets(pluginId, missing).then(apply).catch(() => {});
    return () => {
      disposed = true;
      for (const key of keys) {
        const left = (sharedAssetRefs.get(key) || 1) - 1;
        if (left > 0) { sharedAssetRefs.set(key, left); continue; }
        sharedAssetRefs.delete(key);
        dropAsset(key);
      }
    };
  }, [pluginId, encoded]);
  return urls;
}
/**
 * 封面图：某些站点的图片 CDN 会偶发 502/超时，直接 <img> 就永久留一块空白。
 * 这里失败后换一个查询参数重试一次；再失败退回标题占位，不显示破图。
 */
export function CoverImage({ src, title, className, fill = false }: { src: string; title: string; className?: string; fill?: boolean }) {
  const [attempt, setAttempt] = useState(0), [failed, setFailed] = useState(false);
  useEffect(() => { setAttempt(0); setFailed(false); }, [src]);
  if (failed) return fill ? null : <span className={className}>{titleChars(title)}</span>;
  const retrySrc = attempt ? `${src}${src.includes("?") ? "&" : "?"}retry=${attempt}` : src;
  return <img src={retrySrc} alt="" aria-hidden="true" loading="eager" decoding="async" className={className}
    onError={() => { if (attempt < 1) setAttempt(a => a + 1); else setFailed(true); }} />;
}

export default function MediaCards({ pluginId, items, open, landscape=false }: {pluginId:string;items:MediaItem[];open:(item:MediaItem,play?:boolean)=>void;landscape?:boolean}) {
  const assets=items.flatMap(i=>(landscape?i.backdrop||i.cover:i.cover)?[landscape?i.backdrop||i.cover!:i.cover!]:[]);
  const urls=useAssetUrls(pluginId,assets);
  /** 正在做封面预览的作品；允许多张同时播放，各自持有独立的播放会话。 */
  const [previewing,setPreviewing]=useState<string[]>([]),[previewFailed,setPreviewFailed]=useState<string[]>([]),[multiIds,setMultiIds]=useState<string[]>([]);
  const host=useHost(),app=useStore();
  const press=useCardPress();
  const watchStatus=useWorkWatchStatus();
  useObserveWatchCounts(items.map(item=>({pluginId,item})));
  const cardRatio=cardRatioFor(host.prefs,pluginId),ratio=ratioCss(cardRatio);
  // 横版分区（banner / imageAspect=landscape）的容器被强制成 16:9，封面就还是铺满
  const fit=landscape?"cover":coverFitFor(cardRatio);
  const stopAll=()=>setPreviewing([]);
  // 进播放页前统一停预览，释放媒体会话（否则播放器会报「媒体会话数量超限」）
  useEffect(()=>{
    const stop=()=>setPreviewing([]);
    window.addEventListener(STOP_PREVIEWS,stop);
    return()=>window.removeEventListener(STOP_PREVIEWS,stop);
  },[]);
  /* 换片源时这张网格是原地复用的（切换分类页左侧片源不会重建组件）：
     previewing 里留着上一个源的条目 id，撞上同 id 的作品就会「切过去自己开始播」。
     换源就把预览状态清干净。 */
  useEffect(()=>{setPreviewing([]);setPreviewFailed([]);},[pluginId]);
  /* 超过同时预览上限时只被踢掉最早那张卡，把它从「预览中」状态里移除。 */
  useEffect(()=>{
    const stop=(e:Event)=>{const d=(e as CustomEvent<PreviewIdentity>).detail;if(!d||d.pluginId!==pluginId||d.episodeId)return;setPreviewing(old=>old.filter(id=>id!==d.mediaId));};
    window.addEventListener(STOP_PREVIEW_ITEM,stop);
    return()=>window.removeEventListener(STOP_PREVIEW_ITEM,stop);
  },[pluginId]);
  let n=0;
  return <div className={`hpp-cards ${landscape?"hpp-landscape":""}`} data-ratio={cardRatio} style={{"--hg-card-ratio":ratio,"--hg-card-min":`${cardMinFor(app.cardSize,cardRatio)}px`} as React.CSSProperties}>{items.map((item,index)=>{
    const cover=(landscape?item.backdrop||item.cover:item.cover)?urls[n++]:undefined;
    const meta=metaLine(item);
    const preview=previewing.includes(item.id);
    // 单集作品：第一次点播预览，再点一次才进播放页；多集作品维持原来的详情页。
    const click=()=>{
      if(press.blocked())return;
      // 预览过的作品已经确认是单集，第二次点击直接起播，不用再走一遍详情页
      /* 多集作品第二次点击回详情页选集数，单集的直接起播 */
      if(preview){stopAll();open(item,!multiIds.includes(item.id));return;}
      // 这个源刚才是「预览失败」，再点就不要反复重试，直接进详情页
      if(previewFailed.includes(item.id)){stopAll();open(item);return;}
      /* 第一次点击先分辨单集/多集：多集直接进详情页（详情页里的卡片自己会预览），
         单集才在卡片上播片段。 */
      const plugin=host.plugins.find(p=>p.meta.id===pluginId);
      void cardRoute(plugin,item).then(route=>{
        if(route==="detail"){app.push({kind:"detail",pluginId,mediaId:item.id,cover:item.cover||item.backdrop});return;}
        if(mayPreview(item)){setPreviewing(old=>old.includes(item.id)?old:[...old,item.id]);return;}
        stopAll();open(item);
      });
    };
    return <button className="hpp-media-card" key={`${item.id}-${index}`} title={item.title} {...press.bind({pluginId,item,coverSrc:cover||"",play:()=>open(item,true)})} onClick={click} aria-label={preview?`${item.title} · 预览中，再次点击播放`:mayPreview(item)?`${item.title} · 点击预览，再点播放`:`${item.title}`}><div className="hpp-poster" data-fit={fit}>{cover?<>{fit==="contain"&&<CoverImage src={cover} title={item.title} className="hg-cover-fill" fill/>}<CoverImage src={cover} title={item.title}/></>:<span>{titleChars(item.title)}</span>}{item.badge&&<small>{item.badge}</small>}<WatchBadge status={watchStatus(pluginId,item)}/><DurationBadge seconds={durationForCard(item)} cacheKey={isMultiCard(item) ? undefined : cardDurationKey(pluginId, item.id)}/>{preview&&<CardPreview pluginId={pluginId} mediaId={item.id} preview={item.preview} onNotSingle={()=>{setPreviewing(old=>old.filter(id=>id!==item.id));open(item);}} onKind={m=>setMultiIds(old=>m?(old.includes(item.id)?old:[...old,item.id]):old.filter(id=>id!==item.id))} onFail={()=>{setPreviewing(old=>old.filter(id=>id!==item.id));setPreviewFailed(old=>old.includes(item.id)?old:[...old,item.id]);}}/>}</div><strong><FavoriteMark pluginId={pluginId} mediaId={item.id}/>{item.title}</strong>{meta?<p>{meta}</p>:null}</button>;
  })}</div>;
}

export function RowCard({ v, pluginId, onOpen, cover, ratio = "16 / 9", status }: { v: MediaItem; pluginId: string; onOpen: (play?: boolean) => void; cover?: string; ratio?: string; status?: WatchStatus }) {
  const fit = ratio.startsWith("16") ? "cover" : "contain";
  /* 横排卡片以前点一下直接进详情/播放页，分类页「全部概览」里的分区全是这种卡片，
     所以很多人根本点不到预览。这里和海报卡片保持一致：先播片段，再点才打开。 */
  const [previewing,setPreviewing]=useState(false),[previewFailed,setPreviewFailed]=useState(false),[multi,setMulti]=useState(false);
  const host=useHost(),app=useStore();
  const press=useCardPress();
  /* 横排卡片以前不监听「停预览」：页面被 keep-alive 保活时它留在后台继续拉流、
     继续占着媒体会话，进播放页就可能被宿主拒掉。 */
  useEffect(()=>{
    const stop=()=>setPreviewing(false);
    window.addEventListener(STOP_PREVIEWS,stop);
    return()=>window.removeEventListener(STOP_PREVIEWS,stop);
  },[]);
  useEffect(()=>{setPreviewing(false);setPreviewFailed(false);setMulti(false);},[v.id]);
  useEffect(()=>{
    const stop=(e:Event)=>{const d=(e as CustomEvent<PreviewIdentity>).detail;if(d&&d.pluginId===pluginId&&!d.episodeId&&d.mediaId===v.id)setPreviewing(false);};
    window.addEventListener(STOP_PREVIEW_ITEM,stop);
    return()=>window.removeEventListener(STOP_PREVIEW_ITEM,stop);
  },[pluginId,v.id]);
  const click=()=>{
    if(press.blocked())return;
    if(previewing){setPreviewing(false);onOpen(!multi);return;}
    if(previewFailed){onOpen();return;}
    /* 多集直接进详情页，单集保持原位预览 */
    const plugin=host.plugins.find(p=>p.meta.id===pluginId);
    void cardRoute(plugin,v).then(route=>{
      if(route==="detail"){app.push({kind:"detail",pluginId,mediaId:v.id,cover:v.cover||v.backdrop});return;}
      setPreviewing(true);
    });
  };
  const badgeLabel = v.badge || (v.status === "finished" ? "完结" : v.episodeCount ? `${v.episodeCount}集` : typeLabel(v.type));
  return (
    <button onClick={click} {...press.bind({pluginId,item:v,coverSrc:cover||"",play:()=>onOpen(true)})} className="legacy-row-card text-left pressable group" title={v.title} aria-label={previewing?`${v.title} · 预览中，再次点击播放`:`${v.title} · 点击预览，再点播放`}>
      <div className="hg-cover-box relative w-full rounded-(--r-sm) overflow-hidden bg-s1 elev-1" style={{ aspectRatio: ratio }} data-fit={fit}>
        {cover ? <>{fit === "contain" && <CoverImage src={cover} title={v.title} fill className="hg-cover-fill absolute inset-0 w-full h-full object-cover" />}<CoverImage src={cover} title={v.title} className="absolute inset-0 w-full h-full object-cover" /></> : <span className="absolute inset-0 grid place-items-center text-mut">{titleChars(v.title)}</span>}
        <div className="absolute inset-x-0 bottom-0 h-1/2 bg-gradient-to-t from-black/75 to-transparent" />
        <div className="absolute top-1.5 left-1.5 flex items-center gap-1">
          {v.stats?.plays !== undefined && <span className="flex items-center gap-0.5 rounded-md bg-black/55 px-1.5 py-0.5 text-[9px] font-semibold text-white/90 backdrop-blur-sm tsh"><IPlayF size={9} />{v.stats.plays}</span>}
          {badgeLabel&&<span className="rounded-md px-1.5 py-0.5 text-[11px] font-semibold brand-grad">{badgeLabel}</span>}
        </div>
        <WatchBadge status={status}/>
        <DurationBadge seconds={durationForCard(v)} cacheKey={isMultiCard(v) ? undefined : cardDurationKey(pluginId, v.id)}/>
        {previewing&&<CardPreview pluginId={pluginId} mediaId={v.id} preview={v.preview} onNotSingle={()=>{setPreviewing(false);onOpen();}} onKind={setMulti} onFail={()=>{setPreviewing(false);setPreviewFailed(true);}}/>}
      </div>
      <div className="mt-1.5 font-medium text-on row-card-title"><FavoriteMark pluginId={pluginId} mediaId={v.id}/>{v.title}</div>
      <div className="text-[10px] text-mut clamp-1 mt-0.5 row-card-meta">{v.tags && [...new Set(v.tags)].slice(0, 2).join(" · ")}</div>
    </button>
  );
}


export function MediaRow({pluginId,items,open}:{pluginId:string;items:MediaItem[];open:(item:MediaItem,play?:boolean)=>void}) {const urls=useAssetUrls(pluginId,items.flatMap(i=>i.cover?[i.cover]:[]));const host=useHost();const watchStatus=useWorkWatchStatus();useObserveWatchCounts(items.map(item=>({pluginId,item})));const ratio=ratioCss(cardRatioFor(host.prefs,pluginId));let index=0;return <>{items.map(item=><RowCard key={item.id} v={item} pluginId={pluginId} status={watchStatus(pluginId,item)} cover={item.cover?urls[index++]:undefined} onOpen={play=>open(item,play)} ratio={ratio}/>)}</>;}

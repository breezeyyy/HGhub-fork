import { memo, useEffect, useRef, useState } from "react";
import { IHeartF, IPlayF } from "../icons";
import { cardDurationKey } from "./cardDurations";
import { DurationBadge, durationForCard, isMultiCard, mayPreview, titleChars, useAssetUrls } from "./MediaCards";
import CardPreview from "./CardPreview";
import { STOP_PREVIEWS, STOP_PREVIEW_ITEM, type PreviewIdentity } from "./previewBus";
import { cardMinFor, cardRatioFor, coverFitFor, ratioCss, useHost } from "./HostContext";
import { useStore } from "../store";
import { WatchBadge, useObserveWatchCounts, useWorkWatchStatus } from "./WatchBadge";
import { cardRoute } from "./cardRoute";
import { useCardPress } from "./CardMenu";
import type { SearchHit } from "./searchModel";

const count = (n: number) => n >= 10000 ? `${(n / 10000).toFixed(1).replace(/\.0$/, "")}万` : String(n);
const favoriteKey = (pluginId: string, mediaId: string) => JSON.stringify([pluginId, mediaId]);
type Poster = { hit: SearchHit; group: SearchHit[]; index: number };

/**
 * 搜索结果封面。签名链接偶发 404，直接 <img> 会永久留白：
 * 同一地址延迟 800ms 自动重试一次，仍失败才退回标题占位。
 */
function PosterCover({ url, title, fit }: { url?: string; title: string; fit: "cover" | "contain" }) {
  const [failed, setFailed] = useState(false), [attempt, setAttempt] = useState(0);
  const timer = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(timer.current), []);
  if (!url || failed) return <span aria-hidden="true" className="absolute inset-0 grid place-items-center text-mut text-3xl">{titleChars(title)}</span>;
  return <>{fit === "contain" && <img key={`fill-${attempt}`} src={url} alt="" aria-hidden="true" loading="eager" className="hg-cover-fill absolute inset-0 w-full h-full object-cover" />}
    <img key={attempt} src={url} alt="" loading="eager" className="absolute inset-0 w-full h-full object-cover"
      onError={() => { if (attempt > 0) setFailed(true); else timer.current = window.setTimeout(() => setAttempt(1), 800); }} /></>;
}

// Reuses the historical WaterfallCard presentation; each plugin prepares its own protected images in a batch.
const SourcePosters = memo(function SourcePosters({ pluginId, posters, name, open, previewing, activate, drop, multiIds, markMulti }: {
  pluginId: string; posters: Poster[]; name: string; open: (group: SearchHit[], play?: boolean) => void;
  previewing: string[]; activate: (v: SearchHit["item"], group: SearchHit[], play?: boolean) => void;
  drop: (id: string) => void;
  multiIds: string[]; markMulti: (id: string, multi: boolean) => void;
}) {
  const urls = useAssetUrls(pluginId, posters.flatMap(p => p.hit.item.cover ? [p.hit.item.cover] : []));
  const host = useHost();
  const press = useCardPress();
  const watchStatus = useWorkWatchStatus();
  const cardRatio = cardRatioFor(host.prefs, pluginId), ratio = ratioCss(cardRatio), fit = coverFitFor(cardRatio);
  const favorites = new Set(host.library.filter(entry => entry.favorite).map(entry => favoriteKey(entry.pluginId, entry.mediaId)));
  let imageIndex = 0;
  return <>{posters.map(({ hit: { item: v }, group, index }) => {
    const preview = previewing.includes(v.id);
    // 聚合搜索里同一部作品可能有多个来源：任一来源看完就算看完。
    const states = group.map(({ pluginId: id, item }) => watchStatus(id, item));
    const status = states.includes("completed") ? "completed" as const : states.find(Boolean);
    const cover = v.cover ? urls[imageIndex++] : undefined;
    const badge = v.badge || (v.status === "finished" ? "已完结" : v.episodeCount ? `更新至${v.episodeCount}集` : "");
    const plays = v.stats?.plays ?? v.stats?.hot;
    const sources = new Set(group.map(h => h.pluginId)).size;
    return <button key={v.id} {...press.bind({ pluginId, item: v, coverSrc: cover || "", play: () => open(group, true) })} onClick={() => { if (press.blocked()) return; activate(v, group); }} style={{ order: index, "--hg-card-ratio": ratio } as React.CSSProperties}
      aria-label={preview ? `${v.title} · 预览中，再次点击打开` : v.title}
      className="legacy-search-poster relative w-full overflow-hidden text-left bg-s1 elev-1 pressable block rounded-(--r-sm)">
      <div className="hg-card-cover bg-s2 rounded-(--r-sm)" data-fit={fit}>
      <PosterCover key={cover || v.id} url={cover} title={v.title} fit={fit}/>
      <WatchBadge status={status}/>

      {badge && <span className="absolute top-1.5 left-1.5 px-1.5 py-0.5 rounded-md text-[9px] font-bold brand-grad elev-1">{badge}</span>}
      {plays !== undefined && <span className="absolute top-1.5 right-1.5 flex items-center gap-0.5 px-1.5 py-0.5 rounded-md bg-black/45 backdrop-blur-sm text-[9px] font-semibold text-white/90"><IPlayF size={9}/>{count(plays)}</span>}
      <DurationBadge seconds={durationForCard(v)} cacheKey={isMultiCard(v) ? undefined : cardDurationKey(pluginId, v.id)}/>
      {preview && <CardPreview pluginId={pluginId} mediaId={v.id} preview={v.preview} onNotSingle={() => activate(v, group, false)} onKind={m => markMulti(v.id, m)} onFail={() => drop(v.id)} />}
      </div>
      <div className="px-1 pb-2 pt-1.5">
        <div className="font-semibold text-on search-result-title" title={v.title}>{favorites.has(favoriteKey(pluginId, v.id)) && <span className="hg-favorite-mark" role="img" aria-label="该视频已收藏" title="该视频已收藏">♥</span>}{v.title}</div>
        {(v.year || v.tags?.length) && <p className="search-result-meta" title={[v.year, ...(v.tags || [])].filter(Boolean).join(" · ")}>{[v.year, ...(v.tags || []).slice(0, 3)].filter(Boolean).join(" · ")}</p>}
        <div className="flex items-center justify-between gap-1 mt-1">
          <span className="text-[11px] text-mut truncate" title={`${v.author?.name || name}${sources > 1 ? ` · ${sources} 个来源` : ""}`}>{v.author?.name || name}{sources > 1 ? ` · ${sources} 个来源` : ""}</span>
          {v.stats?.likes !== undefined && <span className="flex shrink-0 items-center gap-0.5 text-[11px] text-mut"><IHeartF size={10}/>{count(v.stats.likes)}</span>}
        </div>
        <div className="search-result-badges"><span>{name}{sources>1?` · ${sources} 个来源`:""}</span>{badge&&<span>{badge}</span>}</div>
      </div>
    </button>;
  })}</>;
});

export default function SearchPosters({ groups, names, open, viewMode = "grid", resetKey = 0 }: { viewMode?: "grid" | "detail" | "mobile"; groups: SearchHit[][]; names: Record<string, string>; open: (group: SearchHit[], play?: boolean) => void; resetKey?: number }) {
  // 搜索结果卡片也支持「点一次静音预览、再点一次播放」，多张可同时预览。
  // 判定复用分类页的 mayPreview：源里 episodeCount 大多为空，只有明确多集的才跳过预览。
  const [previewing, setPreviewing] = useState<string[]>([]), [previewFailed, setPreviewFailed] = useState<string[]>([]);
  const host = useHost(), app = useStore();
  useObserveWatchCounts(groups.flat());
  /* 进播放页之前先把卡片上的静音预览全部停掉：预览各自占着一个媒体会话，
     不停就进播放页，宿主侧会以「媒体会话数量超限」拒绝起播。 */
  useEffect(() => {
    const stop = () => setPreviewing([]);
    window.addEventListener(STOP_PREVIEWS, stop);
    return () => window.removeEventListener(STOP_PREVIEWS, stop);
  }, []);
  useEffect(() => {
    const stop = (e: Event) => {
      const d = (e as CustomEvent<PreviewIdentity>).detail;
      if (d) setPreviewing(old => old.filter(id => id !== d.mediaId));
    };
    window.addEventListener(STOP_PREVIEW_ITEM, stop);
    return () => window.removeEventListener(STOP_PREVIEW_ITEM, stop);
  }, []);
  const [multiIds, setMultiIds] = useState<string[]>([]);
  const markMulti = (id: string, multi: boolean) => setMultiIds(old => multi ? (old.includes(id) ? old : [...old, id]) : old.filter(x => x !== id));
  const activate = (v: SearchHit["item"], group: SearchHit[], play = true) => {
    // 多集作品第二次点击回详情页选集数，单集才直接起播
    if (previewing.includes(v.id)) { setPreviewing([]); open(group, play && !multiIds.includes(v.id)); return; }
    if (previewFailed.includes(v.id)) { setPreviewing([]); open(group); return; }
    /* 聚合里同一作品有多个来源时先让用户选来源；单一来源的多集作品直接进详情页 */
    if (group.length > 1) { open(group); return; }
    const hit = group[0];
    const plugin = host.plugins.find(p => p.meta.id === hit.pluginId);
    void cardRoute(plugin, v).then(route => {
      if (route === "detail") { app.push({ kind: "detail", pluginId: hit.pluginId, mediaId: v.id, cover: v.cover || v.backdrop }); return; }
      if (mayPreview(v)) { setPreviewing(old => [...old, v.id]); return; }
      setPreviewing([]); open(group);
    });
  };
  const drop = (id: string) => { setPreviewing(old => old.filter(x => x !== id)); setPreviewFailed(old => old.includes(id) ? old : [...old, id]); };
  const batches = new Map<string, Poster[]>();
  groups.forEach((group, index) => {
    const hit = group.find(h => h.item.cover) || group[0];
    batches.set(hit.pluginId, [...batches.get(hit.pluginId) || [], { hit, group, index }]);
  });
  /* 各来源的结果是陆续回来的。如果按「当前已有的批次」直接渲染，晚到的源会插到
     中间，整页卡片跟着重排，看起来一直在刷新。这里记住每个源第一次出现的顺序，
     新来源一律追加到末尾，页面只会往下长。 */
  const orderRef = useRef<string[]>([]), keyRef = useRef(resetKey);
  if (keyRef.current !== resetKey) { keyRef.current = resetKey; orderRef.current = []; }
  for (const id of batches.keys()) if (!orderRef.current.includes(id)) orderRef.current.push(id);
  const ordered = [...batches].sort((a, b) => orderRef.current.indexOf(a[0]) - orderRef.current.indexOf(b[0]));
  // 每个源单独一层网格，列宽按「这个源自己的封面比例」算。以前整页统一用全局比例
  // （默认 16:9 → 356px），2:3 的源也被铺成 356px，竖版卡片就比分类页大一圈。
  // data-ratio 让移动端能按比例切列数：竖版每行 2 个，横版每行 1 个。
  return <div className={`refined-results-stack refined-results-${viewMode}`}>{ordered.map(([pluginId, posters]) => {
    const ratio = cardRatioFor(host.prefs, pluginId);
    const min = cardMinFor(app.cardSize, ratio);
    return <div key={pluginId} className="legacy-search-grid" data-ratio={ratio} style={{ "--hg-card-min": `${min}px` } as React.CSSProperties}>
      <SourcePosters pluginId={pluginId} posters={posters} name={names[pluginId]} open={open} previewing={previewing} activate={activate} drop={drop} multiIds={multiIds} markMulti={markMulti}/>
    </div>;
  })}</div>;
}

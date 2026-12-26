import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { IBack, IStar, IStarF, Logo } from "../icons";
import { pluginError, type InstalledPlugin } from "./client";
import { cardRoute } from "./cardRoute";
import { captureCoverForItem } from "./coverImage";
import { cardMinFor, cardRatioFor, coverFitFor, ratioCss, useHost } from "./HostContext";
import { cardDurationKey } from "./cardDurations";
import { DurationBadge, titleChars, useAssetUrls } from "./MediaCards";
import CardPreview from "./CardPreview";
import { useCardPress } from "./CardMenu";
import { STOP_PREVIEWS, STOP_PREVIEW_ITEM, type PreviewIdentity } from "./previewBus";
import { WatchBadge, progressList, useWorkWatchStatus } from "./WatchBadge";
import { useStore } from "../store";
import { buildCatalogue, episodeIdentity, progressByEpisode, type WatchStatus } from "./watchStatus";
import { readMetadata } from "./metadataCache";
import { usePluginRequests } from "./usePluginRequests";
import { isMobile } from "../environment";
import { captureEpisodeFrame, episodeFrameKey, peekEpisodeFrame, watchEpisodeFrame } from "./episodeFrames";
import type { Episode, ImageRef, MediaDetail, MediaItem, Page, Playlist } from "./protocol";
import "./watch-status.css";

type Open = (pluginId: string, mediaId: string, start?: { playlistId: string; episodeId: string }) => void;
type OpenDetail = (pluginId: string, mediaId: string, cover?: ImageRef) => void;

/**
 * 多集作品的新详情页：整页取代过去的详情弹窗。
 * 头部是原来的简介/收藏/评分，下面把「集数按钮」换成作品卡片——
 * 和首页/分类卡片一样支持静音预览、看过角标，点开按指定集起播。
 */
export default function MediaDetailPage({ pluginId, mediaId, playlistId, coverHint, onBack, open, openDetail, active }: {
  pluginId: string; mediaId: string; playlistId?: string; coverHint?: ImageRef; onBack: () => void; open: Open; openDetail?: OpenDetail; active: boolean;
}) {
  const host = useHost(), app = useStore(), request = usePluginRequests();
  const plugin = host.sources.find(p => p.meta.id === pluginId);
  const [detail, setDetail] = useState<MediaDetail | null>(null), [error, setError] = useState("");
  const [page, setPage] = useState(0), [selectedList, setSelectedList] = useState(playlistId || "");
  const [moreBusy, setMoreBusy] = useState(false);
  const [favoriteBusy, setFavoriteBusy] = useState(false);
  const metadataRequest = usePluginRequests();
  /* 换页/换播放列表时盖一层整页加载：卡片是一张张冒出来的，看起来像在逐张重排。 */
  const [switching, setSwitching] = useState(false);
  const gridRef = useRef<HTMLDivElement | null>(null);
  const goPage = (next: number) => { if (next === page) return; setSwitching(true); setPage(next); };
  const goList = (id: string) => { if (id === list?.id) return; setSwitching(true); setSelectedList(id); setPage(0); };
  useLayoutEffect(() => {
    if (!switching) return;
    const images = gridRef.current?.querySelectorAll<HTMLImageElement>("img:not([aria-hidden])");
    const pending = new Set(Array.from(images || []).filter(image => !image.complete));
    if (!pending.size) { setSwitching(false); return; }
    const finish = (event: Event) => {
      pending.delete(event.target as HTMLImageElement);
      if (!pending.size) setSwitching(false);
    };
    for (const image of pending) {
      image.addEventListener("load", finish);
      image.addEventListener("error", finish);
    }
    const timer = window.setTimeout(() => setSwitching(false), 960);
    return () => {
      window.clearTimeout(timer);
      images?.forEach(image => {
        image.removeEventListener("load", finish);
        image.removeEventListener("error", finish);
      });
    };
  }, [switching, page, selectedList]);
  const watchStatus = useWorkWatchStatus();
  useEffect(() => {
    let live = true;
    setDetail(null); setError(""); setPage(0); setSelectedList(playlistId || "");
    if (!plugin) { setError("来源不可用，可能已被移除或禁用"); return; }
    void request.read<MediaDetail>(plugin, "media.getDetail", { id: mediaId })
      .then(value => { if (live) setDetail(value); })
      .catch(e => { if (live) setError(pluginError(e)); });
    return () => { live = false; };
  }, [plugin?.meta.id, plugin?.revision, mediaId, playlistId]);

  const cardRatio = cardRatioFor(host.prefs, pluginId), ratio = ratioCss(cardRatio), fit = coverFitFor(cardRatio);
  const entry = host.library.find(e => e.pluginId === pluginId && e.mediaId === mediaId);
  /* 有些源（如分页版 51吃瓜）的多集详情不返回封面：依次退回主卡片带过来的封面、片库条目封面，别只剩一个占位图标 */
  const coverAsset = detail?.cover || coverHint || entry?.cover || entry?.item.cover || entry?.item.backdrop;
  const urls = useAssetUrls(pluginId, coverAsset ? [coverAsset] : []);
  const poster = urls[0] || "";
  const catalogue = useMemo(() => detail && buildCatalogue(detail.playlists), [detail]);
  const states = useMemo(() => progressByEpisode(catalogue ?? undefined, progressList(entry)), [catalogue, entry]);
  const playlists: Playlist[] = (detail?.playlists || []).filter(p => p.id === selectedList || (!selectedList && p.kind !== "extra"));
  const list = playlists.find(p => p.id === selectedList) || playlists[0];
  const episodes = list?.episodes || [];
  /* 有些源的分集是分页下发的（首屏 50 集 + next 游标）：支持继续加载，否则永远只能看第一页。 */
  const canLoadMore = !!list?.next && !!plugin?.methods.includes("media.listEpisodes");
  const loadMore = async () => {
    if (!plugin || !list?.next || moreBusy) return;
    setMoreBusy(true);
    try {
      const cursor = list.next;
      const nextPage = await metadataRequest.read<Page<Episode>>(plugin, "media.listEpisodes", { mediaId, playlistId: list.id, cursor, limit: 100 });
      setDetail(old => old && ({ ...old, playlists: old.playlists.map(item => {
        if (item.id !== list.id) return item;
        const known = new Set(item.episodes.map(e => e.id));
        return { ...item, next: nextPage.next, episodes: [...item.episodes, ...nextPage.items.filter(e => { if (known.has(e.id)) return false; known.add(e.id); return true; })] };
      }) }));
    } catch (e) { setError(pluginError(e)); } finally { setMoreBusy(false); }
  };
  const perPage = 50, maxPage = Math.max(0, Math.ceil(episodes.length / perPage) - 1);
  const shown = episodes.slice(page * perPage, (page + 1) * perPage);
  /* 分集没有封面时截视频帧兜底：只对短列表（单篇多段视频那种几集的作品）开，
     几十集的长剧集每集都去拉一段流截帧太费流量，继续用主封面兜底。 */
  const captureFrames = episodes.length > 0 && episodes.length <= 12;
  const favorite = !!entry?.favorite;
  const toggleFavorite = async () => {
    if (!detail || favoriteBusy) return;
    setFavoriteBusy(true);
    try {
      if (favorite) { await host.put(pluginId, detail, { favorite: false }); return; }
      await host.put(pluginId, detail, { favorite: true });
      if (!entry?.customCover) {
        void captureCoverForItem(plugin, { id: mediaId, cover: coverAsset }, poster)
          .then(cover => cover ? host.put(pluginId, detail, { customCover: cover, customCoverIfAbsent: true }) : undefined)
          .catch(() => undefined);
      }
    } catch (e) { setError(pluginError(e)); }
    finally { setFavoriteBusy(false); }
  };
  return <div className={`hpp-page hpp-detail-page refined-page${isMobile ? " refined-mobile" : ""}`}>
    <header className="hpp-header hpp-detail-page-header">
      <button aria-label="返回" onClick={onBack}><IBack size={21}/></button>
      <h1>作品详情</h1>
      <button aria-label={favorite ? "取消本地收藏" : "本地收藏"} aria-pressed={favorite} disabled={favoriteBusy} onClick={() => void toggleFavorite()}>
        {favorite ? <IStarF size={21}/> : <IStar size={21}/>}
      </button>
    </header>
    <div className="hpp-scroll"><div className="hpp-content">
      <section className="hg-detail-hero">
        <div className="hg-detail-cover" data-ratio={cardRatio} data-fit={fit}>
          {poster ? <>
            {fit === "contain" && <img src={poster} alt="" aria-hidden="true" className="hg-cover-fill"/>}
            <img src={poster} alt=""/>
          </> : <Logo size={36}/>}
        </div>
        <div className="hg-detail-copy">
          <h2>{detail?.title || entry?.item.title || "正在读取作品…"}</h2>
          <p>{[detail?.year || entry?.item.year, detail?.episodeCount || entry?.item.episodeCount ? `共 ${detail?.episodeCount || entry?.item.episodeCount} 集` : "", plugin?.meta.name].filter(Boolean).join(" · ")}</p>
          {detail?.score !== undefined && <strong className="hg-detail-score">★ {detail.score.toFixed(1)} <small>分</small></strong>}
          <div className="hg-detail-tags">{detail?.tags?.map(tag => <span key={tag}>{tag}</span>)}</div>
        </div>
        {(detail?.description || entry?.item.description) && <p className="hg-synopsis">{detail?.description || entry?.item.description}</p>}
      </section>
      {error && <div role="alert" className="hg-detail-error"><p>{error}</p></div>}
      {(detail?.playlists.length || 0) > 1 && <nav className="hpp-playlists" aria-label="播放列表">
        {detail!.playlists.map(p => <button key={p.id} aria-pressed={p.id === list?.id} className={p.id === list?.id ? "selected" : ""}
          onClick={() => goList(p.id)}>{p.label || p.id}</button>)}
      </nav>}
      {!!episodes.length && <section className="hg-detail-episodes">
        <div className="hpp-section-title"><h3>选集</h3><span>{episodes.length} 集{canLoadMore && "已加载"}</span></div>
        {maxPage > 0 && <div className="hg-episode-ranges" aria-label="分集范围">{Array.from({ length: maxPage + 1 }, (_, i) =>
          <button key={i} aria-pressed={page === i} onClick={() => goPage(i)}>{i * perPage + 1}–{Math.min((i + 1) * perPage, episodes.length)}</button>)}</div>}
        {/* 换页时用分类页同款的卡片占位，而不是整屏模糊遮罩 */}
        <div className="hg-episode-stage" data-ratio={cardRatio}
          style={{ "--hg-card-ratio": ratio, "--hg-card-min": `${cardMinFor(app.cardSize, cardRatio)}px` } as React.CSSProperties}>
          <div ref={gridRef} className={`hpp-cards hg-episode-cards${switching ? " is-loading" : ""}`} data-ratio={cardRatio}>
            {shown.map((episode, index) =>
              <EpisodeCard key={episode.id} pluginId={pluginId} mediaId={mediaId} playlistId={list!.id}
                episode={episode} page={page * perPage + index + 1} item={detail!}
                fallbackPoster={poster} fit={fit} allowCapture={captureFrames} preview={detail!.preview}
                status={states.get(episodeIdentity(catalogue ?? undefined, list!.id, episode.id))}
                active={active} plugin={plugin} openDetail={openDetail}
                open={open} />)}
          </div>
          {switching && <div className="hpp-preview-skeleton hg-episode-skeleton" data-ratio={cardRatio} role="status" aria-label="正在加载分集">
            {Array.from({ length: Math.min(Math.max(shown.length, 6), 18) }, (_, index) => <span className="hpp-skeleton" key={index}/>)}
          </div>}
        </div>
      </section>}
      {canLoadMore && <button className="hg-load-episodes" disabled={moreBusy} onClick={() => void loadMore()}>{moreBusy ? "加载中…" : `加载更多分集（已加载 ${episodes.length} 集）`}</button>}
      {!episodes.length && !!detail && !canLoadMore && <p className="hpp-muted" role="status">这个来源没有提供可播放的分集。</p>}
    </div></div>
  </div>;
}

/** 没有 thumbnail 的分集：卡片进入视口后截取视频里的一帧当封面（失败继续用主封面兜底）。 */
function useEpisodeFrame(enabled: boolean, key: string | null, load: () => Promise<string | null>) {
  const [frame, setFrame] = useState<string | null>(() => (key ? peekEpisodeFrame(key) : null));
  const loadRef = useRef(load); loadRef.current = load;
  useEffect(() => {
    if (!key) { setFrame(null); return; }
    const cached = peekEpisodeFrame(key);
    if (cached) { setFrame(cached); return; }
    setFrame(null);
    if (!enabled) return;
    return watchEpisodeFrame(key, () => loadRef.current(), url => setFrame(url));
  }, [enabled, key]);
  return frame;
}

function EpisodeCard({ pluginId, mediaId, playlistId, episode, page, item, fallbackPoster, fit, allowCapture, preview, status, active, plugin, openDetail, open }: {
  pluginId: string; mediaId: string; playlistId: string; episode: Episode; page: number; item: MediaItem;
  fallbackPoster: string; fit: "cover" | "contain"; allowCapture: boolean; preview?: ImageRef; status?: WatchStatus; active: boolean;
  plugin?: InstalledPlugin; openDetail?: OpenDetail; open: Open;
}) {
  const [previewing, setPreviewing] = useState(false), [failed, setFailed] = useState(false), [checking, setChecking] = useState(false);
  const [nested, setNested] = useState(false);
  const press = useCardPress();
  // 全局停预览（进播放页、换页签、换片源）时把状态收回来，否则卡片会停在「预览中」但画面是黑的
  useEffect(() => {
    const stop = () => setPreviewing(false);
    window.addEventListener(STOP_PREVIEWS, stop);
    return () => window.removeEventListener(STOP_PREVIEWS, stop);
  }, []);
  useEffect(() => {
    const stop = (e: Event) => {
      const d = (e as CustomEvent<PreviewIdentity>).detail;
      if (d && d.pluginId === pluginId && d.mediaId === mediaId && d.episodeId === episode.id) setPreviewing(false);
    };
    window.addEventListener(STOP_PREVIEW_ITEM, stop);
    return () => window.removeEventListener(STOP_PREVIEW_ITEM, stop);
  }, [pluginId, mediaId, episode.id]);
  const hasThumb = !!episode.thumbnail;
  const assets = episode.thumbnail ? [episode.thumbnail] : [];
  const urls = useAssetUrls(pluginId, assets);
  /* 分集没有封面（单篇多段视频那种）：滚进视口后静默从视频里截一帧，截不到再退回主封面 */
  const cardRef = useRef<HTMLButtonElement | null>(null);
  const [nearView, setNearView] = useState(false);
  const frameKey = allowCapture && !hasThumb && !episode.locked ? episodeFrameKey(pluginId, mediaId, episode.id) : null;
  useEffect(() => {
    const el = cardRef.current;
    if (!el || !frameKey || !active) return;
    if (typeof IntersectionObserver === "undefined") { setNearView(true); return; }
    const observer = new IntersectionObserver(entries => {
      if (entries.some(entry => entry.isIntersecting)) { setNearView(true); observer.disconnect(); }
    }, { rootMargin: "180px" });
    observer.observe(el);
    return () => observer.disconnect();
  }, [frameKey, active]);
  const frame = useEpisodeFrame(nearView && active && !!frameKey, frameKey, () => captureEpisodeFrame(pluginId, mediaId, playlistId, episode.id));
  const cover = urls[0] || frame || fallbackPoster;
  const label = episode.label || (episode.episodeNumber !== undefined ? `第 ${episode.episodeNumber} 集` : `第 ${page} 集`);
  const play = () => open(pluginId, mediaId, { playlistId, episodeId: episode.id });
  /* 合集/榜单里的条目可能又是另一个多集详情页（如「年度大瓜汇总」）：先查目标详情，
     是多集就直接压入下一级详情页（不预览片段），可以逐层嵌套；单集仍走预览→播放。 */
  const nestedTarget = !!episode.detailId && episode.detailId !== mediaId;
  const click = async () => {
    if (press.blocked() || checking) return;
    if (previewing) { setPreviewing(false); play(); return; }
    if (nestedTarget && openDetail) {
      setChecking(true);
      const route = await cardRoute(plugin, { id: episode.detailId!, title: episode.title || label } as MediaItem).catch(() => "preview" as const);
      setChecking(false);
      if (route === "detail") {
        setNested(true);
        openDetail(pluginId, episode.detailId!, episode.thumbnail);
        return;
      }
    }
    if (failed || episode.locked) { play(); return; }
    setPreviewing(true);
  };
  return <button ref={cardRef} className="hpp-media-card hg-episode-card" disabled={episode.locked} title={episode.lockReason || (nestedTarget ? `${episode.title || label} · 打开合集详情` : episode.title || label)} aria-busy={checking || undefined}
    aria-label={checking ? `${label} · 正在读取详情` : nested ? `${label} · 合集详情` : previewing ? `${label} · 预览中，再次点击播放` : nestedTarget ? `${label} · 点击查看合集详情` : `${label} · 点击预览，再点播放`}
    {...press.bind({ pluginId, item, coverSrc: cover || "", play })}
    onClick={() => void click()}>
    <div className="hpp-poster" data-fit={fit}>
      {fit === "contain" && cover && <img src={cover} alt="" aria-hidden="true" className="hg-cover-fill"/>}
      <span>{titleChars(label)}</span>
      {cover && !failed && <img src={cover} alt="" onError={() => setFailed(true)}/>}
      {/* 右上角只放集数标签；看过/已看完由左下角 WatchBadge 统一显示，避免同一张卡出现两个「看过」 */}
      <small>{episode.locked ? "不可用" : label}</small>
      <WatchBadge status={status}/>
      <DurationBadge seconds={episode.durationSec} cacheKey={cardDurationKey(pluginId, mediaId, episode.id)}/>
      {previewing && active && <CardPreview pluginId={pluginId} mediaId={mediaId} episodeId={episode.id} playlistId={playlistId} preview={preview}
        onNotSingle={() => { setPreviewing(false); play(); }} onKind={() => {}} onFail={() => { setPreviewing(false); setFailed(true); }}/>}
    </div>
    {/* 标题在上、集数在下：长文本占主标题位，TOP n / 第 n 集放次要位置 */}
    {episode.title && <strong>{episode.title}</strong>}
    <p>{label}</p>
  </button>;
}

import Dropdown from "../components/Dropdown";
import { useEffect, useMemo, useRef, useState } from "react";
import { cardRatioFor, useHost, libraryKey, type LocalProgress } from "./HostContext";
import { pluginCommand, pluginError, releaseMedia, onPluginAuthSuccess, onPluginAuthFailure, type InstalledPlugin, type PreparedMedia, type PlaybackChoices } from "./client";
import { NextEpisode } from './nextEpisode';
import { playbackTiming } from './playbackTiming';
import { initialPlaybackSelection, rememberPlaybackSelection, type PlaybackSelection } from "./playbackSelection";
import { usePluginRequests } from "./usePluginRequests";
import PluginPlayer from "./PluginPlayer";
import type { FeedPresentation } from "../components/Feed";
import type { QualityOption, LineOption } from "../components/QualityMenu";
import { useAssetUrls } from "./MediaCards";
import { captureCoverForItem } from "./coverImage";
import type { Episode, ImageRef, MediaDetail, MediaItem, Page, Playlist } from "./protocol";
import { WatchBadge, watchLabel, progressList, useObserveWatchCounts, useWorkWatchStatus } from "./WatchBadge";
import { buildCatalogue, episodeIdentity, observedPlaybackStatus, progressByEpisode, type WatchStatus } from "./watchStatus";
import { Notice } from "./BrowsePages";
import CommentsPanel from "./CommentsPanel";
import MediaInteractions from "./MediaInteractions";
import { pluginProgressReporter } from "./progressReporter";
import SourceSwitcher from "./SourceSwitcher";
import type { SourceStart } from "./sourceMatching";
import ResolverChooser from "./ResolverChooser";
import ExternalPlayback from './ExternalPlayback';
import { useStore } from "../store";
import { registerBackHandler } from "../back";
import { setMobileOrientation } from "../orientation";
import { isMobile } from "../environment";
import MediaDetailSheet from "./MediaDetailSheet";
import { peekMetadata, storeMetadata } from './metadataCache';

/** Only explicit season/episode identities can suggest alignment. Never infer from index. */
export function alignedEpisode(previous: Episode, episodes: Episode[]) {
  if (previous.episodeNumber === undefined) return undefined;
  const matches = episodes.filter(e => e.episodeNumber === previous.episodeNumber && e.season === previous.season);
  return matches.length === 1 ? matches[0] : undefined;
}
/** 历史里的播放列表可能改名或消失：分集 ID 能唯一定位时就直接挪到新列表。 */
function resumeList(detail: MediaDetail, resume: LocalProgress) {
  const hasEpisode = (p: Playlist) => p.episodes.some(e => e.id === resume.episodeId);
  if (!resume.playlistId) return detail.playlists.find(hasEpisode);
  const saved = detail.playlists.find(p => p.id === resume.playlistId);
  if (saved) return saved;
  // 还没加载完的列表也可能包含这个分集，只有唯一候选时才敢迁移。
  const candidates = detail.playlists.filter(p => hasEpisode(p) || p.next);
  return candidates.length === 1 && hasEpisode(candidates[0]) ? candidates[0] : undefined;
}
export default function PluginMediaDetail({ plugin, mediaId, onBack, manage, active = true, start, autoPlay, onSwitch, presentation = {}, entryEpisodeId, entryItem }: {
  plugin: InstalledPlugin; mediaId: string; onBack?: () => void; manage: () => void; active?: boolean; presentation?: FeedPresentation; entryEpisodeId?: string; entryItem?: MediaItem;
  start?: SourceStart; autoPlay?: boolean; onSwitch: (pluginId: string, mediaId: string, start?: SourceStart) => void;
}) {
  const app = useStore();
  const viewActive = useRef(active); viewActive.current = active;
  const host = useHost(), request = usePluginRequests(), metadataRequest = usePluginRequests();
  const [detail, setDetail] = useState<MediaDetail | null>(() => peekMetadata<MediaDetail>(plugin, 'media.getDetail', { id: mediaId }) || null), [error, setError] = useState("");
  const homePreview = presentation.mode === "preview";
  const [playIntent, setPlayIntent] = useState(0);
  const [fullPlayback, setFullPlayback] = useState(!!start || !!autoPlay);
  const [detailOpen, setDetailOpen] = useState(!homePreview && !start && !autoPlay);
  const [detailRound, setDetailRound] = useState(0);
  /** 详情还没回来之前先不铺详情面板：万一它其实是单集，直接起播就不会闪一下。 */
  const [detailSettled, setDetailSettled] = useState(() => !!detail);
  const [needsDetail, setNeedsDetail] = useState(!entryEpisodeId || !homePreview);
  const [episodePage, setEpisodePage] = useState(0);
  const playbackRequested = homePreview || fullPlayback;
  /** 列表里的 episodeCount 不一定可靠，这里用详情数据兜底：全片只有一集就直接起播。 */
  const singleEpisode = !!detail && detail.playlists.length > 0 && detail.playlists.every(p => !p.next && p.episodes.length <= 1);
  const autoUpgraded = useRef(false);
  useEffect(() => {
    if (autoUpgraded.current || start || autoPlay || !singleEpisode || fullPlayback) return;
    autoUpgraded.current = true;
    setFullPlayback(true); setDetailOpen(false);
  }, [start, autoPlay, singleEpisode, fullPlayback]);
  useEffect(() => {
    if (detail || error) { setDetailSettled(true); return; }
    // 详情一直没回来也要给个兜底，不能让详情面板永远不出现
    const timer = window.setTimeout(() => setDetailSettled(true), 2500);
    return () => window.clearTimeout(timer);
  }, [detail, error]);
  const leavePlayback = () => {
    if (document.fullscreenElement) void document.exitFullscreen().catch(() => {});
    if (isMobile) void setMobileOrientation(false).catch(() => {});
    setDetailOpen(false); setFullPlayback(false); app.setFs(false); app.setClean(false); app.setTheater(false);
    // 必须和上面的状态同批收掉「播放中」：只靠 effect 清理会多渲染一帧，
    // 那一帧侧栏还没挂载，看起来就是「先回到上一页、侧栏再突然展开」。
    app.setWatching(false);
    if (!homePreview) onBack?.();
  };
  const leaveRef = useRef(leavePlayback); leaveRef.current = leavePlayback;
  useEffect(() => { if (!fullPlayback || !active) return; app.setWatching(true); return () => app.setWatching(false); }, [fullPlayback, active]);
  useEffect(() => { if (!fullPlayback || !active) return; return registerBackHandler(() => {
    if (document.querySelector(".desktop-dock-panel.is-open")) return false;
    leaveRef.current(); return true;
  }); }, [fullPlayback, active]);
  const watchCount = host.watchMetadata[libraryKey(plugin.meta.id, mediaId)]?.count ?? 0;
  /** 打开详情时，如果上次记下的集数比当前详情还多（源更新了），强制重拉一轮详情。 */
  const openDetail = () => {
    if (detail && watchCount > (detail.episodeCount ?? Math.max(0, ...detail.playlists.map(list => list.episodes.length)))) {
      setDetailRound(round => round + 1);
    }
    /* 多集作品改用独立详情页，不再盖一个弹窗在播放页上 */
    app.push({ kind: "detail", pluginId: plugin.meta.id, mediaId, playlistId: playlist, cover: detail?.cover || entryItem?.cover });
  };
  const [playlist, setPlaylist] = useState(""), [episode, setEpisode] = useState<Episode | null>(null);
  /* 从卡片点开的多集作品：详情拿到后直接把当前栈页换成新详情页，
     这样返回键回到列表，而不是退回一个盖着弹窗的播放页。 */
  useEffect(() => {
    if (!detail || singleEpisode || !detailOpen || homePreview || fullPlayback || start || autoPlay || !active) return;
    app.replace({ kind: "detail", pluginId: plugin.meta.id, mediaId, playlistId: playlist, cover: detail.cover || entryItem?.cover });
  }, [detail, singleEpisode, detailOpen, homePreview, fullPlayback, start, autoPlay, active, plugin.meta.id, mediaId, playlist]);

  const [media, setMedia] = useState<PreparedMedia | null>(null), [busy, setBusy] = useState(false);
  const [choices, setChoices] = useState<PreparedMedia["choices"] | null>(null);
  const [switching, setSwitching] = useState(false), startedFromSource = useRef(false);
  const selection = useRef(initialPlaybackSelection(plugin.meta.id));
  const attempted = useRef(new Set<string>());
  const sequence = useRef(0), position = useRef(0), refreshed = useRef(false), current = useRef<{ ep: Episode; playlistId?: string } | null>(null);
  const detailRef = useRef<MediaItem | null>(detail || entryItem || null), latestHost = useRef(host); detailRef.current = detail || entryItem || null; latestHost.current = host;
  const favoriteBusy = useRef(false);
  const session = useRef<PreparedMedia | null>(null), lastSave = useRef(0);
  const failedWhileHidden = useRef(false);
  const transitioning = useRef(false), bufferAhead = useRef(0), playing = useRef(false);
  /** 这一集实际看到的进度：用来判断「看过 / 已看完」，以及避免没播就先写一条记录。 */
  const viewing = useRef<{ started: boolean; initial: number; status?: WatchStatus }>({ started: false, initial: 0 });
  const durationRef = useRef(0), pagePending = useRef('');
  const saveQueue = useRef(Promise.resolve());
  const prefetch = useMemo(() => new NextEpisode({
    prepare: (params, requestId) => pluginCommand<PreparedMedia>('media.prepare', { ...params, requestId }, { notifyAuth: false }),
    cancel: requestId => { void pluginCommand('cancel', { requestId }).catch(() => {}); },
    release: releaseMedia,
    warm: async (media, params, signal) => {
      if (!viewActive.current || !playing.current || document.hidden || signal.aborted) return false;
      const args = params.args as { playlistId?: string; episodeId: string };
      const saved = await pluginCommand<LocalProgress | null>('library.progress.get', { pluginId: plugin.meta.id, mediaId, playlistId: args.playlistId, episodeId: args.episodeId });
      if (!viewActive.current || !playing.current || document.hidden || signal.aborted) return false;
      const result = await pluginCommand<{ bytes: number }>('media.preload', { sessionId: media.sessionId, positionSec: saved?.positionSec || 0 });
      return result.bytes > 0;
    },
    stopWarm: sessionId => { void pluginCommand('media.preload.cancel', { sessionId }).catch(() => {}); },
    activate: sessionId => pluginCommand('media.activity', { sessionId, playing: true }),
  }), [plugin.meta.id, plugin.revision, mediaId]);
  const environmentKey = JSON.stringify(host.plugins.map(p => [p.meta.id, p.revision, p.enabled, p.endpoint?.url]));
  const preparationKey = (ep: Episode, listId: string | undefined, chosen: PlaybackSelection) => JSON.stringify([environmentKey, mediaId, listId, ep.id, chosen]);
  useEffect(() => {
    const clear = () => prefetch.clear();
    const hidden = () => { if (document.hidden) clear(); };
    const success = onPluginAuthSuccess(clear), failure = onPluginAuthFailure(clear);
    window.addEventListener('hpp.changed', clear); document.addEventListener('visibilitychange', hidden);
    return () => { clear(); success(); failure(); window.removeEventListener('hpp.changed', clear); document.removeEventListener('visibilitychange', hidden); };
  }, [prefetch, environmentKey]);
  useEffect(() => { if (!active || !fullPlayback || detailOpen) prefetch.clear(); }, [active, fullPlayback, detailOpen, prefetch]);
  const entry = host.library.find(e => libraryKey(e.pluginId, e.mediaId) === libraryKey(plugin.meta.id, mediaId));
  const { observeWatchMetadata } = host;
  const catalogue = useMemo(() => detail && buildCatalogue(detail.playlists), [detail]);
  useObserveWatchCounts(entryItem ? [{ pluginId: plugin.meta.id, item: entryItem }] : []);
  useEffect(() => {
    if (detail && catalogue && entry?.lastProgress) observeWatchMetadata([{ pluginId: plugin.meta.id, item: detail, catalogue }]);
  }, [detail, catalogue, !!entry?.lastProgress, plugin.meta.id, observeWatchMetadata]);
  const episodeStates = useMemo(() => progressByEpisode(catalogue ?? undefined,
    progressList(entry)), [catalogue, entry]);
  const watchStatus = useWorkWatchStatus();
  const canPlay = plugin.enabled && ["ready", "unloaded"].includes(plugin.status);
  const progress = useMemo(() => pluginProgressReporter(plugin.meta.id, mediaId, plugin.methods.includes("progress.report")), [plugin.meta.id, mediaId, plugin.revision]);
  useEffect(() => () => progress.pause(), [progress]);
  const save = async () => {
    const c = current.current, d = detailRef.current, seconds = position.current;
    const status = viewing.current.status;
    // 一次都没播过就先不写记录：否则点进详情就凭空多出一条「看过」。
    if (!c || !d || !status) return;
    const duration = durationRef.current || c.ep.durationSec;
    const write = saveQueue.current.then(async () => {
      await pluginCommand("library.put", { pluginId: plugin.meta.id, item: d });
      await pluginCommand("library.progress.set", {
        pluginId: plugin.meta.id, mediaId, playlistId: c.playlistId, episodeId: c.ep.id,
        positionSec: seconds, durationSec: duration || undefined, completed: status === "completed",
      });
      await latestHost.current.refreshLibrary();
    });
    saveQueue.current = write.catch(() => {});
    await write;
  };
  const saveRef = useRef(save); saveRef.current = save;
  /* 续播位置：优先用这个列表自己的记录；没有就看直接入口的进度；历史列表改名时
     旧记录如果比直接入口更新，也仍然算数。 */
  const savedProgress = async (listId: string | undefined, episodeId: string) => {
    const params = { pluginId: plugin.meta.id, mediaId, episodeId };
    const exact = await request<LocalProgress | null>('library.progress.get', { ...params, playlistId: listId });
    if (exact || !listId) return exact;
    const direct = await request<LocalProgress | null>('library.progress.get', params);
    const last = entry?.lastProgress;
    if (detail && last?.playlistId && last.playlistId !== listId && last.episodeId === episodeId
      && (!direct || last.at >= direct.at) && resumeList(detail, last)?.id === listId) {
      return last;
    }
    return direct;
  };
  useEffect(() => { if (detail) storeMetadata(plugin, 'media.getDetail', { id: mediaId }, detail); }, [detail]);
  useEffect(() => {
    if (!needsDetail) return;
    let live = true;
    // 详情缓存里的集数比已知的少，说明源更新过，这一轮强制重拉。
    const cached = peekMetadata<MediaDetail>(plugin, "media.getDetail", { id: mediaId });
    const cachedCount = cached?.episodeCount ?? Math.max(0, ...(cached?.playlists.map(list => list.episodes.length) ?? []));
    void metadataRequest.read<MediaDetail>(plugin, 'media.getDetail', { id: mediaId }, detailRound > 0 || (!!cached && watchCount > cachedCount)).then(d => {
      if (!live) return;
      setDetail(d);
      const liveList = d.playlists.find(p => p.episodes.some(ep => ep.id === current.current?.ep.id));
      const savedList = entry?.lastProgress ? resumeList(d, entry.lastProgress) : undefined;
      const chosenList = liveList || savedList || d.playlists[0];
      setPlaylist(chosenList?.id || "");
      if (liveList && current.current) {
        const liveEpisode = liveList.episodes.find(ep => ep.id === current.current!.ep.id)!;
        current.current = { ep: liveEpisode, playlistId: liveList.id }; setEpisode(liveEpisode);
      }
      if (entry?.tracking) void host.put(plugin.meta.id, d).catch(e => setError(pluginError(e)));
    }).catch(e => { if (live && e?.code !== 'CANCELLED') setError(pluginError(e)); });
    return () => { live = false; };
  }, [plugin.meta.id, plugin.revision, mediaId, metadataRequest, needsDetail, detailRound]);
  useEffect(() => () => { autoStarted.current=false; startedFromSource.current=false; sequence.current++; if (session.current) releaseMedia(session.current.sessionId); void saveRef.current().catch(() => {}); }, [plugin.meta.id, mediaId]);
  useEffect(() => {
    if (!active || !canPlay) {
      if (!session.current || !canPlay) { autoStarted.current = false; startedFromSource.current = false; }
      progress.pause();
      sequence.current++; request.cancelAll();
      transitioning.current = false;
      setBusy(false);
      if (!canPlay) { if (session.current) releaseMedia(session.current.sessionId); session.current = null; setMedia(null); }
      void saveRef.current().catch(e => setError(pluginError(e)));
    } else if (current.current && playbackRequested && (failedWhileHidden.current || !session.current || (session.current.playback.expiresAt && session.current.playback.expiresAt <= Date.now() + 5000))) {
      autoStarted.current = true;
      failedWhileHidden.current = false;
      void play(current.current.ep, 'refresh', current.current.playlistId);
    }
  }, [active, canPlay]);
  const play = async (ep: Episode, reason: "play" | "refresh" | "switch" | "fallback" = "play", listId: string | undefined = playlist || undefined, chosen = selection.current, proposedPosition?: number) => {
    if (!viewActive.current || !canPlay) return;
    const n = ++sequence.current;
    const started = performance.now();
    setBusy(true); setError(""); setChoices(null); transitioning.current = reason !== 'refresh';
    if (reason !== 'refresh') { playing.current = false; progress.pause(); }
    if (reason !== "refresh") { void save().catch(() => {}); request.cancelAll(); }
    if (n !== sequence.current) return;
    setEpisode(ep);
    const previousSession = session.current;
    try {
      if (reason === "play") {
        setChoices(null);
        chosen = { ...chosen, streamIndex: 0, resolverStreamIndex: 0 };
      }
      if (reason === "switch") refreshed.current = false;
      if (reason === "play" || reason === "switch") attempted.current.clear();
      selection.current = chosen;
      const { serverId, ...options } = chosen;
      const prepared = async () => {
        if (reason === 'play') {
          const cached = await prefetch.take(preparationKey(ep, listId, chosen));
          if (cached) { playbackTiming(cached.sessionId, 'prepared-hit', started); return cached; }
        } else prefetch.clear();
        if (n !== sequence.current) throw { code: 'CANCELLED' };
        if (reason === 'refresh' && previousSession) return request<PreparedMedia>('media.refresh', { sessionId: previousSession.sessionId, version: previousSession.version });
        return request<PreparedMedia>("media.prepare", { id: plugin.meta.id, ...options, args: { mediaId, episodeId: ep.id, playlistId: listId, serverId, reason: reason === "refresh" ? "refresh" : "play" } });
      };
      const [preparedResult, savedResult] = await Promise.allSettled([
        prepared(),
        reason === 'play' ? savedProgress(listId, ep.id) : Promise.resolve(null),
      ]);
      if (preparedResult.status === 'rejected') throw preparedResult.reason;
      const r = preparedResult.value;
      if (savedResult.status === 'rejected') { releaseMedia(r.sessionId); throw savedResult.reason; }
      if (n !== sequence.current) { if (r.sessionId !== previousSession?.sessionId) releaseMedia(r.sessionId); return; }
      if (reason === 'play') {
        const saved = savedResult.value;
        const savedDuration = saved?.durationSec || ep.durationSec || 0;
        /* 已经看完的分集再次点开应当从头重看，不能落在片尾续播里——否则一起播就立刻
           onEnded，自动连播又把它推进到下一集，用户想重看第一集会被反复弹回。 */
        const finished = !!saved && (saved.completed === true
          || (savedDuration > 0 && saved.positionSec >= savedDuration * 0.9));
        position.current = finished ? 0 : saved?.positionSec ?? proposedPosition ?? 0;
        refreshed.current = false;
        viewing.current = { started: false, initial: position.current };
        lastSave.current = 0;
        progress.select(ep.id, position.current);
        current.current = { ep, playlistId: listId };
      }
      selection.current = rememberPlaybackSelection(r, chosen);
      r.requestedAt = started;
      session.current = r; setMedia(r); setChoices(r.choices);
      bufferAhead.current = 0; durationRef.current = 0; playing.current = false;
      if (previousSession && previousSession.sessionId !== r.sessionId) releaseMedia(previousSession.sessionId);
      playbackTiming(r.sessionId, 'prepared', started);
      return r.choices.resolverRoute;
    } catch (e) {
      if (n !== sequence.current) return; setEpisode(current.current?.ep || ep); setError(pluginError(e));
      const available = (e as { playbackChoices?: PreparedMedia["choices"] })?.playbackChoices;
      if (available) setChoices(available);
      if (available?.external) {
        if (session.current) releaseMedia(session.current.sessionId);
        session.current = null; setMedia(null); setEpisode(ep);
        current.current = { ep, playlistId: listId };
      }
    } finally { if (n === sequence.current) { transitioning.current = false; setBusy(false); } }
  };
  useEffect(() => {
    if (!start || !detail || !active || !canPlay || startedFromSource.current) return;
    startedFromSource.current = true;
    let live = true;
    void (async () => {
      let list = detail.playlists.find(p => p.id === start.playlistId);
      const cursors = new Set<string>();
      while (list && !list.episodes.some(e => e.id === start.episodeId) && list.next && !cursors.has(list.next) && plugin.methods.includes("media.listEpisodes")) {
        cursors.add(list.next);
        const page = await metadataRequest.read<Page<Episode>>(plugin, 'media.listEpisodes', { mediaId, playlistId: list.id, cursor: list.next, limit: 100 });
        if (!live) return;
        const ids = new Set(list.episodes.map(e => e.id));
        list = { ...list, next: page.next, episodes: [...list.episodes, ...page.items.filter(e => { if (ids.has(e.id)) return false; ids.add(e.id); return true; })] };
      }
      if (!live) return;
      const ep = list?.episodes.find(e => e.id === start.episodeId);
      if (!list || !ep || ep.locked) { setError("候选分集已变化或不可播放，请重新选择分集。"); return; }
      const loadedList = list;
      setDetail(old => old && ({ ...old, playlists: old.playlists.map(p => p.id === loadedList.id ? loadedList : p) }));
      setPlaylist(list.id); void play(ep, "play", list.id, selection.current, start.positionSec);
    })().catch(e => { if (live) setError(pluginError(e)); });
    return () => { live = false; };
  }, [start, !!detail, active, canPlay]);
  const autoStarted = useRef(false);
  useEffect(() => {
    if (!playbackRequested || (!detail && !entryEpisodeId) || start || !active || !canPlay || autoStarted.current) return;
    autoStarted.current = true;
    if (homePreview && entryEpisodeId) { void play({ id: entryEpisodeId, index: 1 }, "play", undefined); return; }
    if (!detail) return;
    let live = true;
    void (async () => {
      const resume = entry?.lastProgress;
      let list = (resume ? resumeList(detail, resume) : undefined) || detail.playlists[0];
      if (!list) { setError("暂无可播放分集"); return; }
      const wanted = entryEpisodeId || resume?.episodeId;
      const cursors = new Set<string>();
      while ((!list.episodes.length || (wanted && !list.episodes.some(e => e.id === wanted))) && list.next && !cursors.has(list.next) && plugin.methods.includes("media.listEpisodes")) {
        cursors.add(list.next);
        const page = await metadataRequest.read<Page<Episode>>(plugin, 'media.listEpisodes', {mediaId,playlistId:list.id,cursor:list.next,limit:100});
        if (!live) return;
        const known = new Set(list.episodes.map(e=>e.id));
        list={...list,next:page.next,episodes:[...list.episodes,...page.items.filter(e=>!known.has(e.id))]};
      }
      if (!live) return;
      const loaded = list;
      setDetail(old=>old && ({...old,playlists:old.playlists.map(p=>p.id===loaded.id?loaded:p)}));
      const first=list.episodes.find(e=>e.id===wanted) || list.episodes[0];
      setPlaylist(list.id);
      if (!first || first.locked) { setError(first?.lockReason || "请选择可播放的分集"); return; }
      void play(first,"play",list.id);
    })().catch(e=>{if(live)setError(pluginError(e));});
    return()=>{live=false;};
  }, [!!detail, start, active, canPlay, playbackRequested]);
  const selectPlayback = (update: Partial<PlaybackSelection>) => {
    const c = current.current; if (c) void play(c.ep, "switch", c.playlistId, { ...selection.current, ...update });
  };
  const failed = () => {
    if (busy) return;
    if (!active) { failedWhileHidden.current = true; return; }
    const c = current.current; if (!c) return;
    if (!refreshed.current) { refreshed.current = true; void play(c.ep, "refresh", c.playlistId); }
    else {
      const key = (s: PlaybackSelection) => JSON.stringify([s.serverId, s.streamIndex, s.resolverId, s.resolverStreamIndex]);
      attempted.current.add(key(selection.current));
      const alternatives: PlaybackSelection[] = [];
      if (choices?.resolver) for (const stream of choices.resolver.streams) alternatives.push({ ...selection.current, resolverStreamIndex: stream.index });
      if (choices) for (const stream of choices.source.streams) {
        if (stream.index !== selection.current.streamIndex) alternatives.push({ ...selection.current, streamIndex: stream.index, resolverStreamIndex: 0 });
      }
      const next = host.prefs.playbackFallback && alternatives.find(s => !attempted.current.has(key(s)));
      if (next) { attempted.current.add(key(next)); void play(c.ep, "fallback", c.playlistId, next); }
      else setError("播放失败，已尝试可用播放流，可手动切换线路或重试。");
    }
  };
  const currentList = detail?.playlists.find(p => p.id === playlist);
  const more = async () => {
    if (!currentList?.next) return; setBusy(true);
    try {
      const result = await metadataRequest.read<Page<Episode>>(plugin, 'media.listEpisodes', { mediaId, playlistId: playlist, cursor: currentList.next, limit: 100 });
      setDetail(d => d ? { ...d, playlists: d.playlists.map(p => p.id === playlist ? { ...p, episodes: [...p.episodes, ...result.items.filter(e => !p.episodes.some(old => old.id === e.id))], next: result.next } : p) } : d);
    } catch (e) { setError(pluginError(e)); } finally { setBusy(false); }
  };
  const chooseList = (id: string) => {
    setEpisodePage(0); setPlaylist(id); const old = current.current?.ep, list = detail?.playlists.find(p => p.id === id);
    const aligned = old && list && alignedEpisode(old, list.episodes);
    if (aligned) { setEpisode(aligned); setError("已按季集编号定位，请选择分集播放。"); }
    else { setEpisode(null); if (old) setError("无法唯一对齐季集编号，请重新选集。"); }
  };
  const resume = entry?.lastProgress;
  const cover = detail?.cover || entry?.cover || entryItem?.cover || entry?.item.cover;
  /* 合集里点开某一集时，加载/暂停阶段先用这一集自己的封面（片源给了分集 thumbnail 时），
     不要拿整个合集的封面顶上去——合集封面跟单集内容往往完全无关。 */
  const episodeCover = (episode || current.current?.ep)?.thumbnail;
  const posterAssets = [episodeCover, cover].filter((item, index, list): item is ImageRef => !!item && list.indexOf(item) === index);
  const posterUrls = useAssetUrls(plugin.meta.id, posterAssets);
  const workPoster = cover ? posterUrls[posterAssets.findIndex(item => item === cover)] || "" : "";
  const episodePoster = episodeCover ? posterUrls[posterAssets.findIndex(item => item === episodeCover)] || "" : "";
  const poster = episodePoster || workPoster;
  const previousEpisode = currentList?.episodes[(currentList?.episodes.findIndex(e=>e.id===episode?.id) ?? 0)-1];
  const nextEpisode = currentList?.episodes[(currentList?.episodes.findIndex(e=>e.id===episode?.id) ?? -1)+1];
  const prepareNext = () => {
    if (!active || document.hidden || !fullPlayback || detailOpen || busy || !playing.current || !currentList || !session.current || current.current?.playlistId !== currentList.id || current.current?.ep.id !== episode?.id || bufferAhead.current < Math.min(12, durationRef.current > 0 ? Math.max(2,durationRef.current-position.current-.2) : 12)) return;
    if (!nextEpisode && currentList.next && plugin.methods.includes('media.listEpisodes')) {
      const cursor = currentList.next, listId = currentList.id;
      if (pagePending.current === JSON.stringify([listId, cursor])) return;
      pagePending.current = JSON.stringify([listId, cursor]);
      void metadataRequest.read<Page<Episode>>(plugin, 'media.listEpisodes', { mediaId, playlistId: listId, cursor, limit: 100 }).then(page => {
        setDetail(d => d && ({ ...d, playlists: d.playlists.map(p => p.id !== listId || p.next !== cursor ? p : {
          ...p, next: page.next === cursor ? null : page.next,
          episodes: [...p.episodes, ...page.items.filter(e => !p.episodes.some(old => old.id === e.id))],
        }) }));
      }).catch(() => {});
      return;
    }
    if (!nextEpisode || nextEpisode.locked) return;
    const chosen = { ...selection.current, streamIndex: 0, resolverStreamIndex: 0 };
    const { serverId, ...options } = chosen;
    prefetch.offer(preparationKey(nextEpisode, currentList.id, chosen), { id: plugin.meta.id, ...options,
      args: { mediaId, episodeId: nextEpisode.id, playlistId: currentList.id, serverId, reason: 'preload' },
    }, durationRef.current > 0 && durationRef.current - position.current < 60);
  };
  const advancing = useRef(false);
  const advanceEpisode = async (direction: number) => {
    if (busy || advancing.current || !active || !episode || !currentList) return;
    advancing.current = true;
    try {
      let target = direction > 0 ? nextEpisode : previousEpisode;
      if (!target && direction > 0 && currentList.next && plugin.methods.includes('media.listEpisodes')) {
        setBusy(true);
        const result = await metadataRequest.read<Page<Episode>>(plugin, 'media.listEpisodes', { mediaId, playlistId: currentList.id, cursor: currentList.next, limit: 100 });
        const added = result.items.filter(e => !currentList.episodes.some(old => old.id === e.id));
        setDetail(d => d && ({ ...d, playlists: d.playlists.map(p => p.id === currentList.id ? { ...p, episodes: [...p.episodes, ...added], next: result.next === currentList.next ? null : result.next } : p) }));
        target = added[0];
      }
      if (!viewActive.current) return;
      if (target && !target.locked) await play(target);
      else if (target?.locked) setError(target.lockReason || '该分集暂不可播放');
    } catch (e) { if ((e as { code?: string }).code !== 'CANCELLED') setError(pluginError(e)); }
    finally { advancing.current = false; setBusy(false); }
  };
  const refresh = () => { const c=current.current; if(c){refreshed.current=false;attempted.current.clear();void play(c.ep,"refresh",c.playlistId);} };
  const beginEpisode = (ep: Episode) => {
    setPlayIntent(v=>v+1);
    setFullPlayback(true); setDetailOpen(false); autoStarted.current = true;
    if (current.current?.ep.id === ep.id && current.current.playlistId === (playlist || undefined) && media) return;
    void play(ep);
  };
  const beginPlayback = () => {
    setPlayIntent(v=>v+1);
    if (current.current && current.current.playlistId !== (playlist || undefined)) {
      const first = currentList?.episodes.find(ep=>!ep.locked);
      if (first) beginEpisode(first);
      else setError("请先加载并选择可播放分集。");
      return;
    }
    setFullPlayback(true); setDetailOpen(false);
    if (!media && !busy) {
      if (current.current) { autoStarted.current = true; void play(current.current.ep, "refresh", current.current.playlistId); }
      else { autoStarted.current = false; }
    }
  };
  const highlighted = episode?.id || resume?.episodeId;
  const pagedEpisodes = currentList?.episodes.slice(episodePage * 50, (episodePage + 1) * 50) || [];
  /** 特别篇之类的长标签会被格子里的字号挤断，超过 3 个字就整体缩小。 */
  const hasLongEpisodeLabels = pagedEpisodes.some(ep => (ep.label ?? "").length > 3);
  const episodesPanel = <div className="hg-episode-picker"><div className="hg-section-title"><h3>选集</h3><span>{detail?.episodeCount ? `共 ${detail.episodeCount} 集` : `${currentList?.episodes.length || 0} 集`}</span></div>
    {(detail?.playlists.length || 0) > 1 && <div className="hpp-playlists" aria-label="播放列表">{detail?.playlists.map(p=><button key={p.id} aria-pressed={p.id===playlist} className={p.id===playlist?"selected":""} disabled={busy} onClick={()=>chooseList(p.id)}>{p.label||p.id}</button>)}</div>}
    {(currentList?.episodes.length || 0) > 50 && <div className="hg-episode-ranges" aria-label="分集范围">{Array.from({length:Math.ceil((currentList?.episodes.length || 0)/50)},(_,i)=><button key={i} aria-pressed={episodePage===i} onClick={()=>setEpisodePage(i)}>{i*50+1}–{Math.min((i+1)*50,currentList!.episodes.length)}</button>)}</div>}
    {[...new Set(pagedEpisodes.map(e=>e.season))].map(season=><section key={season??"none"}>{season!==undefined&&<h4>{detail?.seasons?.find(s=>s.number===season)?.label||`第 ${season} 季`}</h4>}<div className={`hpp-episodes${hasLongEpisodeLabels?" hpp-episodes-labeled":""}`}>{pagedEpisodes.filter(e=>e.season===season).map(ep=>{
      const status = currentList && episodeStates.get(episodeIdentity(catalogue ?? undefined, currentList.id, ep.id));
      const label = ep.label ?? `第 ${ep.index} 集`;
      return <button key={ep.id} title={ep.lockReason||ep.title||ep.label} className={highlighted===ep.id?"selected":""} aria-label={label} aria-description={status ? watchLabel[status] : undefined} aria-pressed={highlighted===ep.id} disabled={busy||ep.locked||!canPlay} onClick={()=>beginEpisode(ep)}><span>{label}</span>{highlighted===ep.id&&<i aria-hidden="true">▮▮▮</i>}{ep.locked&&<small>不可用</small>}<WatchBadge status={status} placement="episode"/></button>;
    })}</div></section>)}
    {!currentList?.episodes.length && <p className="hg-episode-empty">{detail ? "暂无分集，可尝试其他播放列表" : "正在读取分集…"}</p>}
    {currentList?.next && plugin.methods.includes("media.listEpisodes") && <button className="hg-load-episodes" disabled={busy} onClick={()=>void more()}>加载更多分集</button>}</div>;
  /* 画质 / 线路面板（B 站式）：最终能切的是 resolver 的流；没有 resolver 就切源的流。
     HLS master 的多档档位由播放器自己从 hls.js 读，这里只提供插件返回的播放流。 */
  const effectiveChoices=choices?.resolver||choices?.source;
  const qualityChoices: QualityOption[]=effectiveChoices?.streams.map(s=>({
    key:String(s.index),
    label:s.label||`${s.height?`${s.height}P `:""}${s.format||s.kind||"播放流"}`,
    hint:s.bitrate?`${Math.round(s.bitrate/1000)} kbps`:undefined,
  }))||[];
  const qualitySelected=effectiveChoices?.streamIndex??0;
  const chooseQuality=(index:number|"auto")=>{
    if(index==="auto")return;
    if(choices?.resolver)selectPlayback({resolverStreamIndex:index});else selectPlayback({streamIndex:index});
  };
  const lineChoices: LineOption[]=choices?.resolverRoute
    ? choices.resolverRoute.resolvers.map(r=>({id:r.id,label:r.name}))
    : (choices?.source.servers||[]).map(s=>({id:s.id,label:s.label||s.id}));
  const lineSelected=choices?.resolverRoute?.selectedId||choices?.source?.serverId||lineChoices[0]?.id;
  const chooseLine=(id:string)=>{
    if(choices?.resolverRoute){const c=current.current;if(c)void play(c.ep,"switch",c.playlistId,{...selection.current,resolverId:id,resolverHost:choices.resolverRoute.host,resolverStreamIndex:0});return;}
    selectPlayback({serverId:id,streamIndex:0,resolverStreamIndex:0});
  };
  const playbackPanel=<><Notice error={error}/><div className="hpp-playback-options" aria-label="播放选择">{choices && <>
    <PlaybackOptions stage="源" choices={choices.source} disabled={busy} onServer={serverId=>selectPlayback({serverId:serverId||undefined,streamIndex:0,resolverStreamIndex:0})} onStream={streamIndex=>selectPlayback({streamIndex,resolverStreamIndex:0})}/>
    {choices.resolver && <PlaybackOptions stage="解析器" choices={choices.resolver} disabled={busy} onServer={serverId=>selectPlayback({resolverServers:{...selection.current.resolverServers,[choices.resolver!.pluginId]:serverId},resolverStreamIndex:0})} onStream={resolverStreamIndex=>selectPlayback({resolverStreamIndex})}/>}</>}
    <button disabled={busy||!active} onClick={refresh}>刷新播放</button><button disabled={busy||!active} onClick={()=>selectPlayback({serverId:undefined,resolverId:undefined,streamIndex:0,resolverStreamIndex:0,resolverServers:{}})}>使用默认播放选择</button>
    <button disabled={busy||!detail} onClick={()=>setSwitching(true)}>换源</button>
    {choices?.resolverRoute && <ResolverChooser key={choices.resolverRoute.host} route={choices.resolverRoute} busy={busy||!active} select={(resolverId,resolverHost)=>{const c=current.current;return c?play(c.ep,"switch",c.playlistId,{...selection.current,resolverId,resolverHost,resolverStreamIndex:0}):Promise.resolve(undefined);}}/>}</div></>;
  const detailPanel=detail?<><div className="legacy-detail-summary">{workPoster&&<img src={workPoster} alt=""/>}<div><h2>{detail.title}</h2><p>{plugin.meta.name}</p>{detail.score!==undefined&&<strong>{detail.score.toFixed(1)} 分</strong>}<p>{detail.episodeCount||currentList?.episodes.length||0} 集</p></div></div><h3>简介</h3><p className="hpp-description">{detail.description||"暂无简介"}</p>
    <button onClick={()=>void host.put(plugin.meta.id,detail,{tracking:!entry?.tracking}).catch(e=>setError(pluginError(e)))}>{entry?.tracking?"取消追更":"追更"}</button>
    {resume&&<button disabled={busy} onClick={()=>{const list=detail.playlists.find(p=>p.id===resume.playlistId),ep=list?.episodes.find(e=>e.id===resume.episodeId);if(list&&ep){setPlaylist(list.id);void play(ep,"play",list.id);}else setError("上次分集暂未加载，请加载对应播放列表后选集。");}}>继续观看 · {Math.floor(resume.positionSec)} 秒</button>}
    {active&&<MediaInteractions plugin={plugin} detail={detail}/>}<button onClick={manage}>管理此插件</button></>:<p>{error||"正在读取作品…"}</p>;
  const favoriteAction = async () => {
    const item = detail || entryItem;
    if (!item || favoriteBusy.current) return;
    favoriteBusy.current = true;
    try {
      if (entry?.favorite) { await host.put(plugin.meta.id, item, { favorite: false }); return; }
      await host.put(plugin.meta.id, item, { favorite: true });
      if (!entry?.customCover) {
        void captureCoverForItem(plugin, item, workPoster)
          .then(cover => cover ? host.put(plugin.meta.id, item, { customCover: cover, customCoverIfAbsent: true }) : undefined)
          .catch(() => undefined);
      }
    } catch (e) { setError(pluginError(e)); }
    finally { favoriteBusy.current = false; }
  };
  return <div className={`legacy-media-page ${fullPlayback ? "hg-watching" : homePreview ? "hg-discovering" : "hg-detail-entry"}`}>
    {active && !busy && choices?.external && <div className="absolute inset-x-4 top-4 z-50"><ExternalPlayback key={choices.external.url} target={choices.external}/></div>}
    {playbackRequested &&
    <PluginPlayer {...presentation} playIntent={playIntent} autoNext={host.prefs.autoNext} mode={fullPlayback ? "full" : "preview"} onOpenDetail={openDetail} media={canPlay?media:null} preparing={busy && (transitioning.current || !media)} active={active && !detailOpen && !transitioning.current} position={position.current} error={error} onRetry={refresh}
      previousPreview={fullPlayback ? previousEpisode ? {title:previousEpisode.label || '上一集',poster} : undefined : presentation.previousPreview}
      nextPreview={fullPlayback ? nextEpisode ? {title:nextEpisode.label || '下一集',poster} : undefined : presentation.nextPreview}
      onPanelChange={panel=>{if(panel==='detail'||panel==='episodes')setNeedsDetail(true);}}
      previewBadge={detailRef.current && <WatchBadge status={watchStatus(plugin.meta.id, detailRef.current)} placement="inline"/>}
      title={detail?.title||entryItem?.title||presentation.title} author={detail?.author?.name||plugin.meta.name} description={detail?.description||entryItem?.description} score={detail?.score??entryItem?.score} poster={poster}
      qualityChoices={qualityChoices} qualitySelected={qualitySelected} onQualitySelect={chooseQuality}
      lineChoices={lineChoices} lineSelected={lineSelected} onLineSelect={chooseLine}
      qualityLabel={effectiveChoices?.streams.find(s=>s.index===effectiveChoices.streamIndex)?.label}
      qualityBadge={(() => { const s=effectiveChoices?.streams.find(x=>x.index===qualitySelected); return s?.height?`${s.height}P`:(s?.label||undefined); })()}
      episodeLabel={episode?.label||String(episode?.episodeNumber??episode?.index??1)} episodeTitle={episode?.title||current.current?.ep?.title} episodeCount={detail?.episodeCount||entryItem?.episodeCount||currentList?.episodes.length}
      social={detail&&active?<MediaInteractions compact plugin={plugin} detail={detail}/>:undefined}
      onBack={fullPlayback ? leavePlayback : onBack} favorite={!!entry?.favorite} onFavorite={detail||entryItem?()=>void favoriteAction():undefined}
      onPreviousEpisode={!busy&&previousEpisode&&!previousEpisode.locked?()=>void advanceEpisode(-1):undefined}
      onNextEpisode={!busy&&((nextEpisode&&!nextEpisode.locked)||(!nextEpisode&&currentList?.next&&plugin.methods.includes('media.listEpisodes')))?()=>void advanceEpisode(1):undefined}
      panels={{detail:detailPanel,episodes:episodesPanel,playback:playbackPanel,comments:plugin.methods.includes("comments.list")?<CommentsPanel embedded plugin={plugin} mediaId={mediaId} episodeId={current.current?.ep.id}/>:undefined}}
      onPosition={(t,duration)=>{
        if(transitioning.current || (media?.sessionId!==session.current?.sessionId || media?.version!==session.current?.version))return;
        position.current=t;
        durationRef.current=duration&&Number.isFinite(duration)&&duration>0?duration:0;
        progress.update(t,duration);prepareNext();
        const playback=viewing.current;
        // 还没真正播起来（起播瞬间 t 等于续播位置）就先不算看过。
        if(!playback.started || (!playback.status && t===playback.initial))return;
        const previous=playback.status;
        const status=observedPlaybackStatus(t,duration,false);
        if(previous!=="completed" && status)playback.status=status;
        if(playback.status!==previous || Date.now()-lastSave.current>5000){lastSave.current=Date.now();void save().catch(e=>setError(pluginError(e)));}
      }}
      onBuffer={seconds=>{bufferAhead.current=seconds;prepareNext();}}
      onWaiting={()=>{playing.current=false;prefetch.stopWarm();}}
      onPlaying={()=>{if(transitioning.current || (media?.sessionId!==session.current?.sessionId || media?.version!==session.current?.version))return;playing.current=true;viewing.current.started=true;progress.playing();prepareNext();}}
      onStopped={()=>{playing.current=false;prefetch.stopWarm();if(transitioning.current || (media?.sessionId!==session.current?.sessionId || media?.version!==session.current?.version))return;progress.pause();void save().catch(e=>setError(pluginError(e)));}}
      onEnded={()=>{if(transitioning.current || (media?.sessionId!==session.current?.sessionId || media?.version!==session.current?.version))return;viewing.current.status="completed";progress.end();void save().catch(()=>{});if(active&&host.prefs.autoNext){if(fullPlayback)void advanceEpisode(1);else presentation.onNext?.();}}} onFailure={failed}/>}
    {detailOpen && detailSettled && !singleEpisode && active && <MediaDetailSheet item={detail || entryItem || null} poster={workPoster} source={plugin.meta.name} coverRatio={cardRatioFor(host.prefs, plugin.meta.id)}
      favorite={!!entry?.favorite} onFavorite={() => void favoriteAction()} onClose={()=>{setDetailOpen(false);if(!homePreview&&!fullPlayback)onBack?.();}}
      onPlay={beginPlayback} busy={busy || !canPlay || !detail || (!media && !currentList?.episodes.some(ep=>!ep.locked) && !currentList?.next)}
      playLabel={busy ? "正在准备…" : episode ? `继续${episode.label || `第 ${episode.index} 集`}` : resume ? "继续观看" : "立即播放"}
      error={error} onRetry={()=>{setError("");setDetailRound(v=>v+1);}}>
      {episodesPanel}
      {detail && <div className="hg-detail-secondary"><button aria-pressed={!!entry?.tracking} onClick={()=>void host.put(plugin.meta.id,detail,{tracking:!entry?.tracking}).catch(e=>setError(pluginError(e)))}>{entry?.tracking ? "已追更" : "追更这部作品"}</button><details><summary>更多作品信息</summary><MediaInteractions plugin={plugin} detail={detail}/><button onClick={manage}>管理此片源</button></details></div>}
    </MediaDetailSheet>}
    {switching&&detail&&active&&<SourceSwitcher plugin={plugin} detail={detail} previousEpisode={current.current?.ep} getPosition={()=>position.current} beforeSwitch={save} onConfirm={onSwitch} onClose={()=>setSwitching(false)}/>}
  </div>;
}

function PlaybackOptions({ stage, choices, disabled, onServer, onStream }: {
  stage: string; choices: PlaybackChoices; disabled: boolean; onServer: (id: string) => void; onStream: (index: number) => void;
}) {
  return <div>
    {choices.servers.length > 1 && <label>{stage}播放线路<Dropdown label={stage+"播放线路"} disabled={disabled} value={choices.serverId || ""} onChange={onServer}
      options={[{value:"",label:"插件默认"}, ...choices.servers.map(s => ({value:s.id, label:s.label || s.id}))]}/></label>}
    {choices.streams.length > 1 && <label>{stage}清晰度 / 播放流<Dropdown label={stage+"播放流"} disabled={disabled} value={choices.streamIndex} onChange={onStream}
      options={choices.streams.map(s => ({value:s.index, label:s.label || [s.height && s.height+"p", s.codec, s.format || s.kind].filter(Boolean).join(" · ") || "播放流 "+(s.index+1)}))}/></label>}
  </div>;
}

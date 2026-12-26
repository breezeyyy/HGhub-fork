import { useEffect, useRef, useState } from "react";
import { IChevronDown, IChevronUp, IClose, IGrid, IRefresh, IPlayF, Logo } from "../icons";
import { useHost } from "./HostContext";
import { pluginError, reportTiming, type InstalledPlugin } from "./client";
import type { Category, MediaItem, Page, Section } from "./protocol";
import { usePluginRequests } from "./usePluginRequests";
import PluginMediaDetail from "./PluginMediaDetail";
import { Notice, type OpenMedia } from "./BrowsePages";
import { useStore } from "../store";
import { useAssetUrls } from './MediaCards';
import { readMetadata } from './metadataCache';

type QueueItem = { plugin: InstalledPlugin; item: MediaItem };
type SourcePage = { method: string; args: Record<string, unknown>; cursor?: string; done: boolean; seen: Set<string> };
/** 首屏留痕：只在本次运行第一次拿到内容时写一行，方便复盘启动耗时。 */
let firstContentLogged = false;
const logFirstContent = () => {
  if (firstContentLogged) return;
  firstContentLogged = true;
  reportTiming("perf", `首页首屏内容 ${Math.round(performance.now())}ms`);
};
const shuffle = <T,>(items: T[]) => {
  const result = [...items];
  for (let i = result.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [result[i], result[j]] = [result[j], result[i]]; }
  return result;
};

export const playbackSources = (sources: InstalledPlugin[]) => sources.filter(p => p.methods.includes("media.resolvePlayback") && ["feed.list", "home.getSections", "catalog.list"].some(m => p.methods.includes(m)));

export default function ImmersiveHome(props: { open: OpenMedia; manage: () => void; settings: () => void; active?: boolean }) {
  const { prefs, sources, ready } = useHost();
  const [started, setStarted] = useState(false);
  const active = props.active !== false;
  const [visited, setVisited] = useState(active);
  useEffect(() => { if (active) setVisited(true); }, [active]);
  useEffect(() => { setStarted(false); }, [prefs.homeAutoPlay]);
  const available = playbackSources(sources);
  const hasSelection = prefs.homeMode === "all" ? available.length > 0 : available.some(p => prefs.homeIds.includes(p.meta.id));
  if (!active && !visited) return null;
  if (!prefs.homeAutoPlay && !started) return <div className="legacy-home">
    <HomeStart loading={!ready} hasSources={!!available.length} choose={available.length ? props.settings : props.manage}
      start={hasSelection ? () => setStarted(true) : undefined} />
  </div>;
  return <HomePlayback {...props}/>;
}

function HomeStart({ loading, hasSources, choose, start }: {
  loading: boolean; hasSources: boolean; choose: () => void; start?: () => void;
}) {
  return <section className="hg-home-start">
    <div className="hg-home-mark" aria-hidden="true"><Logo size={60}/></div>
    <h1>{loading || start ? "HGhub" : hasSources ? "暂无可播放内容" : "添加片源后开始观看"}</h1>
    {loading ? <p role="status">正在加载片源…</p> : <div className="hg-home-actions">
      {start && <button className="primary" onClick={start}><IPlayF size={19}/>开始首页播放</button>}
      <button className={start ? undefined : "primary"} onClick={choose}>
        <IGrid size={18}/>{hasSources ? "选择片源" : "添加片源"}
      </button>
    </div>}
  </section>;
}

function HomePlayback({ open, manage, settings, active = true }: { open: OpenMedia; manage: () => void; settings: () => void; active?: boolean }) {
  const host = useHost(), request = usePluginRequests(), app = useStore();
  const available = playbackSources(host.sources);
  const chosen = host.prefs.homeMode === "all" ? available : host.prefs.homeIds.flatMap(id => available.find(p => p.meta.id === id) || []).slice(0, host.prefs.homeMode === "single" ? 1 : undefined);
  // 内容身份：哪个源、哪个版本、哪个端点。缓存先画一次时 revision 会变，
  // 用 id/version/endpoint 当签名才不会把已经拿到的首页内容丢掉重来。
  const signature = chosen.map(p => `${p.meta.id}@${p.meta.version}:${p.endpoint?.id ?? ""}`).join("|");
  // worker revision 和版本无关：同版本重装/重新初始化也要丢掉旧分页。
  const revisions = chosen.map(p => `${p.meta.id}:${p.revision}`).join("|");
  const [queue, setQueue] = useState<QueueItem[]>([]), [index, setIndex] = useState(0), [busy, setBusy] = useState(false);
  const [errors, setErrors] = useState<Record<string, string>>({}), [round, setRound] = useState(0);
  const pages = useRef(new Map<string, SourcePage>()), generation = useRef(0), loading = useRef(false), ids = useRef(new Set<string>());
  const appended = useRef(false), advanceRef = useRef(false);
  const [more, setMore] = useState(false);
  /** 单个片源拉一页，返回是否新增了内容。 */
  const fetchSource = async (plugin: InstalledPlugin, epoch: number) => {
    const id = plugin.meta.id;
    let state = pages.current.get(id);
    if (state?.done) return false;
    try {
      if (!state) {
        const method = plugin.methods.includes("feed.list") ? "feed.list" : plugin.methods.includes("home.getSections") ? "home.getSections" : "catalog.list";
        const args: Record<string, unknown> = {};
        if (method === "catalog.list") {
          const raw = await request<Category[] | Page<Category>>("call", { id, method: "catalog.getCategories", args: {} });
          const categories = Array.isArray(raw) ? raw : raw?.items || [];
          const category = shuffle(categories)[0];
          args.categoryId = category?.children?.[0]?.id || category?.id;
          if (!args.categoryId) { if (epoch === generation.current) pages.current.set(id, { method, args, done: true, seen: new Set() }); return false; }
        }
        state = { method, args, done: false, seen: new Set() };
      }
      if (epoch !== generation.current) return false;
      const result = await request<Page<MediaItem> | Page<Section>>("call", { id, method: state.method, args: { ...state.args, cursor: state.cursor, limit: 20 } });
      if (epoch !== generation.current) return false;
      if (state.cursor) state.seen.add(state.cursor);
      state.done = !result.next || state.seen.has(result.next);
      state.cursor = result.next || undefined;
      pages.current.set(id, state);
      setErrors(old => { const next = { ...old }; delete next[id]; return next; });
      const items = state.method === "home.getSections" ? (result as Page<Section>).items.flatMap(s => s.items) : (result as Page<MediaItem>).items;
      const added = shuffle(items).filter(item => {
        const key = JSON.stringify([id, item.id]);
        if (ids.current.has(key)) return false;
        ids.current.add(key); return true;
      }).map(item => ({ plugin, item }));
      if (added.length) {
        setQueue(old => [...old, ...added]);
        if (advanceRef.current && !appended.current) setIndex(queue.length);
        appended.current = true;
        logFirstContent();
      }
      return added.length > 0;
    } catch (e) {
      if (epoch === generation.current) setErrors(old => ({ ...old, [id]: `${plugin.meta.name}：${pluginError(e)}` }));
      return false;
    }
  };
  const load = async (advance = false) => {
    if (loading.current) return;
    loading.current = true; setBusy(true);
    const epoch = generation.current;
    appended.current = false; advanceRef.current = advance;
    // 首屏优先：源多的时候（几十个）一次性全发出去会互相抢网络和 CPU，
    // 第一屏反而要等七八秒。先只放前 6 个，拿到内容后再放剩下的。
    const ordered = shuffle(chosen);
    const head = ordered.slice(0, 6), rest = ordered.slice(6);
    const run = async (plugin: InstalledPlugin) => { await fetchSource(plugin, epoch); };
    await Promise.all(head.map(run));
    if (epoch !== generation.current) return;
    if (rest.length) await Promise.all(rest.map(run));
    if (epoch !== generation.current) return;
    setMore(chosen.some(p => !pages.current.get(p.meta.id)?.done));
    loading.current = false; setBusy(false);
  };
  useEffect(() => {
    // 首屏缓存画出来的片源可能是过期的，等真正的 list() 落地再请求。
    if (!host.ready) return;
    generation.current++; request.cancelAll(); pages.current.clear(); ids.current.clear(); loading.current = false;
    setQueue([]); setIndex(0); setErrors({}); setMore(false); void load();
    return () => { generation.current++; request.cancelAll(); };
  }, [signature, revisions, round, host.ready]);
  const next = () => { if (!active) return; if (index + 1 < queue.length) setIndex(index + 1); else if (more && !busy) void load(true); };
  const previous = () => { if (active) setIndex(Math.max(0, index - 1)); };
  const current = queue[index];
  const before = queue[index - 1], after = queue[index + 1];
  const beforePoster = useAssetUrls(before?.plugin.meta.id || '', before?.item.cover ? [before.item.cover] : [])[0];
  const afterPoster = useAssetUrls(after?.plugin.meta.id || '', after?.item.cover ? [after.item.cover] : [])[0];
  useEffect(() => {
    if (active && more && queue.length - index < 4 && !loading.current) void load();
  }, [active, index, queue.length, more]);
  useEffect(() => {
    if (!active || !after || after.item.entryEpisodeId) return;
    const timer = window.setTimeout(() => { void readMetadata(after.plugin, 'media.getDetail', { id: after.item.id }, false, false).catch(() => {}); }, 600);
    return () => clearTimeout(timer);
  }, [active, after?.plugin.meta.id, after?.plugin.revision, after?.item.id]);
  return <div className="legacy-home">
    {current ? <PluginMediaDetail key={JSON.stringify([current.plugin.meta.id,current.plugin.revision,current.item.id])} active={active} plugin={current.plugin} mediaId={current.item.id} entryEpisodeId={current.item.entryEpisodeId} entryItem={current.item} manage={manage} onSwitch={(pluginId,mediaId,start)=>app.push({kind:"media",pluginId,mediaId,start})} presentation={{mode:"preview",title:current.item.title,queueIndex:index,total:queue.length,onNext:index+1<queue.length||more?next:undefined,onPrevious:index?previous:undefined,nextPreview:after?{title:after.item.title,poster:afterPoster}:undefined,previousPreview:before?{title:before.item.title,poster:beforePoster}:undefined}}/>
      : <HomeStart loading={!host.ready || busy} hasSources={!!available.length} choose={available.length ? settings : manage}/>}
    {!!Object.keys(errors).length&&<details className="hpp-home-errors"><summary>{Object.keys(errors).length} 个片源暂不可用</summary>{Object.values(errors).map(e=><Notice key={e} error={e}/>)}<button onClick={()=>void load()}>重试片源</button></details>}
  </div>;
}

export function SourcePicker({ plugins, close, manage }: { plugins: InstalledPlugin[]; close: () => void; manage: () => void }) {
  const { prefs, setPrefs } = useHost(), ref = useRef<HTMLDialogElement>(null);
  const [mode, setMode] = useState(prefs.homeMode), [ids, setIds] = useState(prefs.homeIds);
  useEffect(() => { const dialog = ref.current!; dialog.showModal(); return () => dialog.close(); }, []);
  return <dialog ref={ref} className="hpp-source-picker" aria-labelledby="source-picker-title" onCancel={close} onClick={e => { if (e.target === e.currentTarget) close(); }}>
    <div className="hpp-picker-heading"><div><h2 id="source-picker-title">选择首页片源</h2><p>从选中的片源随机播放，选择会自动记住</p></div><button aria-label="关闭片源选择" onClick={close}><IClose size={20}/></button></div>
    <div className="hpp-segmented" role="group" aria-label="片源选择模式">{([["single", "单选"], ["multiple", "多选"], ["all", "全选"]] as const).map(([id, title]) => <button key={id} aria-pressed={mode === id} onClick={() => { setMode(id); if (id === "single") setIds(ids.filter(v => plugins.some(p => p.meta.id === v)).slice(0, 1)); }}>{title}</button>)}</div>
    <div className="hpp-picker-list">{plugins.map(p => <label key={p.meta.id}><span className="hpp-plugin-icon"><IGrid size={20}/></span><span><strong>{p.meta.name}</strong><small>{p.meta.description || "已启用的数据源"}</small></span><input name="home-source" type={mode === "single" ? "radio" : "checkbox"} disabled={mode === "all"} checked={mode === "all" || ids.includes(p.meta.id)} onChange={e => setIds(mode === "single" ? [p.meta.id] : e.target.checked ? [...ids, p.meta.id] : ids.filter(id => id !== p.meta.id))}/></label>)}</div>
    {!plugins.length && <p className="hpp-muted">还没有可播放的片源。</p>}<footer><button onClick={() => { close(); manage(); }}>管理插件</button><button onClick={() => { setMode("multiple"); setIds([]); }}>清空选择</button><button className="primary" onClick={() => { setPrefs({ homeMode: mode, homeIds: ids }); close(); }}>保存选择</button></footer>
  </dialog>;
}

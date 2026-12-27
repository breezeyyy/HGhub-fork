import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useStore, type Tab, type Page } from "./store";
import { IHome, ISearch, IGrid, IUser, ICpu, ISettings } from "./icons";
import { isMobile } from "./environment";
import { DesktopRail, DesktopTitleBar } from "./components/DesktopChrome";
import ResizeHandles from "./components/ResizeHandles";
import Plugins from "./pages/Plugins";
import { HostProvider, palettes, useHost, type Preferences, type NavShortcutId } from "./plugins/HostContext";
import { mergeOrder } from "./plugins/groups";
import { BrowseFrame, PluginRecommendations, PluginCategory, PluginSearch, SearchSourceTree } from "./plugins/BrowsePages";
import PluginMediaDetail from "./plugins/PluginMediaDetail";
import MediaDetailPage from "./plugins/MediaDetailPage";
import LibraryPage from "./plugins/LibraryPage";
import ApplicationSettings from "./plugins/ApplicationSettings";
import SectionPage from "./plugins/SectionPage";
import LivePage from "./plugins/LivePage";
import ArticlePage, { ArticleList } from "./plugins/ArticlePage";
import FeedPage from "./plugins/FeedPage";
import type { SourceStart } from "./plugins/sourceMatching";
import { pendingUpdates } from "./plugins/updateClient";
import "./plugins/plugins.css";
import "./plugins/shell.css";
import "./plugins/legacy-adapter.css";
import "./plugins/watch-experience.css";
import "./plugins/refined-pages.css";
import ImmersiveHome from "./plugins/ImmersiveHome";
import SettingsAutoSync from "./plugins/SettingsAutoSync";
import { runBack } from "./back";
import { CategorySourceTree } from "./plugins/CategorySourceTree";
import { ALL_CHIP, UNGROUPED, groupOf, orderedChipIds } from "./plugins/groups";
import { addPluginListener, invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { stopAllPreviews } from "./plugins/previewBus";
import { CardMenuProvider } from "./plugins/CardMenu";
export default function App() { return <HostProvider><SettingsAutoSync><Application/></SettingsAutoSync></HostProvider>; }
function useAppearance({themeMode, colorSource, palette, dynamicColor, customColor, glass}: Preferences) {
  const {theme, setTheme} = useStore();
  useLayoutEffect(() => {
    if (themeMode !== "system") {
      setTheme(themeMode);
      return;
    }
    const system = window.matchMedia("(prefers-color-scheme: dark)");
    const apply = () => setTheme(system.matches ? "dark" : "light");
    apply();
    system.addEventListener("change", apply);
    return () => system.removeEventListener("change", apply);
  }, [themeMode, setTheme]);

  const seed = colorSource === "preset" ? palettes[palette] : colorSource === "dynamic" ? dynamicColor : customColor;
  useLayoutEffect(() => {
    const rgb = parseInt(seed.slice(1), 16);
    const r = (rgb >> 16) / 255, g = ((rgb >> 8) & 255) / 255, b = (rgb & 255) / 255;
    const max = Math.max(r,g,b), min = Math.min(r,g,b), delta = max - min;
    /* 色相要归一化到 0~360：部分自定义颜色（如 #e04080）算出来是负的，
       虽然浏览器会宽容处理，但写进 CSS 变量时还是给规范值。 */
    const hue = ((!delta ? 0 : 60 * (max === r ? (g-b)/delta : max === g ? (b-r)/delta+2 : (r-g)/delta+4)) % 360 + 360) % 360;
    const lightness = (max + min) / 2;
    const saturation = delta ? 100 * delta / (1 - Math.abs(2 * lightness - 1)) : 0;
    const dark = theme === "dark";
    const tone = (l: number, s = 1, alpha = 1) =>
      `hsl(${hue} ${Math.min(100, saturation*s)}% ${l}% / ${alpha})`;
    const style = document.documentElement.style;
    const put = (name: string, color: string) => style.setProperty("--p-" + name, color);
    const luminance = [r,g,b].map(c => c <= .04045 ? c/12.92 : ((c+.055)/1.055)**2.4);
    const brightness = .2126*luminance[0] + .7152*luminance[1] + .0722*luminance[2];
    const keepSeed = colorSource === "custom" && (dark ? brightness >= .46 : brightness <= .13);
    const primary = keepSeed ? lightness*100 : dark ? 76 : 34 - 10*g;
    [94, 81, 62, 39, 21].forEach((l,i) => put("accent-"+(i+1), tone(l, .65+i*.09)));
    put("primary", keepSeed ? seed : tone(primary));
    put("on-primary", dark ? tone(9,.45) : tone(100));
    put("pc", dark ? "var(--p-accent-5)" : "var(--p-accent-1)");
    put("on-pc", dark ? "var(--p-accent-1)" : "var(--p-accent-5)");
    put("tint", tone(primary, 1, dark ? .14 : .09));
    put("video-accent", dark ? "var(--p-primary)" : tone(76));
    put("glow", tone(primary, 1, dark ? .28 : .19));
    const chroma = colorSource === "dynamic" ? .24 : .14;
    const levels = dark ? [6,9,13,17,21,26] : [94,97,100,94,91,86];
    ["canvas","bg","s1","s2","s3","s4"].forEach((name,i) => put(name,tone(levels[i],chroma)));
    put("mut", tone(dark ? 78 : 33, .12));
    put("dim", tone(dark ? 69 : 37, .1));
    style.setProperty("--hg-glass", tone(dark ? 14 : 100, chroma, {off:1,light:.96,medium:.89,strong:.81}[glass]));
    document.documentElement.dataset.glass = glass;
  }, [theme, seed, colorSource, glass]);
}

function Application() {
  const app=useStore(),host=useHost(),[collapsed,setCollapsed]=useState(false),top=app.stack[app.stack.length-1];
  useAppearance(host.prefs);
  const backRef=useRef(()=>{}),fwdRef=useRef(()=>{});
  /* 首页被从快捷栏隐藏后，它退出的位置由当前可见的第一个页签顶上；
     启动和返回都不再落回被隐藏的首页。 */
  const navHidden=isMobile?host.prefs.shortcutHiddenMobile:host.prefs.shortcutHiddenDesktop;
  const shownTabs=useRef<Tab[]>([]);
  shownTabs.current=(["home","search","category","profile"] as Tab[]).filter(id=>!navHidden.includes(id));
  const fallbackTab: Tab=(host.prefs.shortcutOrder.find(id=>(id==="home"||id==="search"||id==="category"||id==="profile")&&!navHidden.includes(id)) as Tab|undefined) ?? "home";
  backRef.current=()=>{if(runBack(10))return;if(app.fs){app.setFs(false);return;}if(document.fullscreenElement){void document.exitFullscreen();return;}if(runBack())return;if(app.stack.length)app.pop();else if(app.tab!==fallbackTab)app.setTab(fallbackTab);else void invoke("plugin:app|exit",{code:0}).catch(()=>{});};
  useEffect(()=>{if(fallbackTab!==app.tab&&navHidden.includes(app.tab as typeof navHidden[number]))app.setTab(fallbackTab);},[]);
  fwdRef.current=()=>{app.forward();};
  /* 鼠标侧键由 Rust 侧的低级鼠标钩子统一转发，前端这里不要再监听 mouseup/auxclick：
     否则同一个物理按键会被处理两次（一次返回、一次前进），页面闪一下又回到原处。 */
  useEffect(()=>{if(app.platform!=="android")return;let disposed=false;let listener:{unregister:()=>Promise<void>}|undefined;void addPluginListener("app","back-button",()=>backRef.current()).then(l=>{if(disposed)void l.unregister();else listener=l;}).catch(()=>{});return()=>{disposed=true;void listener?.unregister();};},[app.platform]);
  /* 鼠标侧键由 Rust 侧的低级鼠标钩子转发（WebView2 会把 XButton 吃掉，页面收不到），
     这里只负责把事件接到导航栈上。 */
  useEffect(()=>{
    let alive=true;const unlisten:(()=>void)[]=[];
    const bind=(name:string,fn:()=>void)=>void listen(name,fn).then(un=>{if(alive)unlisten.push(un);else un();}).catch(()=>{});
    bind("nav:back",()=>backRef.current());
    bind("nav:forward",()=>fwdRef.current());
    return()=>{alive=false;for(const un of unlisten)un();};
  },[]);
  /* 电脑端卡片标题允许拖选文字：选中的那一下不要顺带触发卡片点击（点别的卡片正常跳转） */
  useEffect(() => {
    if (isMobile) return;
    /* body 是 user-select:none，点空白处（不可选中的区域）时浏览器不会自动收起选区，
       高亮会一直留着，还会被下面的点击守卫当成「正在选字」把卡片点击吞掉。
       按下时如果落点不在可选文本里，就主动清掉选区；落在标题/输入框里则交给浏览器拖选。 */
    const onPointerDown = (e: PointerEvent) => {
      const sel = window.getSelection();
      if (!sel || sel.isCollapsed || !sel.toString().trim()) return;
      const target = e.target instanceof Element ? e.target : null;
      if (!target) return;
      const style = getComputedStyle(target);
      const selectable = style.userSelect === "text" || style.userSelect === "all"
        || (style as CSSStyleDeclaration & { webkitUserSelect?: string }).webkitUserSelect === "text"
        || !!target.closest("input,textarea,[contenteditable=true]");
      if (!selectable) sel.removeAllRanges();
    };
    const onClick = (e: MouseEvent) => {
      const sel = window.getSelection();
      if (!sel || sel.isCollapsed || !sel.toString().trim()) return;
      const card = (e.target as HTMLElement)?.closest?.(".hpp-media-card,.legacy-row-card,.legacy-search-poster,.hg-episode-card,.hpp-local-entry");
      if (!card) return;
      const anchor = sel.anchorNode instanceof Element ? sel.anchorNode : sel.anchorNode?.parentElement;
      if (anchor && card.contains(anchor)) { e.preventDefault(); e.stopPropagation(); }
    };
    window.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("click", onClick, true);
    return () => { window.removeEventListener("pointerdown", onPointerDown, true); window.removeEventListener("click", onClick, true); };
  }, []);
  // 自动同步重载后回到重载前的页签，别把人弹回启动页
  useEffect(()=>{
    const resume=sessionStorage.getItem("hghub.sync.resumeTab");
    if(!resume)return;
    sessionStorage.removeItem("hghub.sync.resumeTab");
    if(["home","search","category","profile"].includes(resume))app.setTab(resume as Tab);
  },[]);
  // 分类页默认落在自定义排序的第一个真实分组（只在启动时设置一次，之后尊重用户选择）。
  useEffect(()=>{
    const first=orderedChipIds(host.prefs.chipOrder,host.prefs.groups).find(id=>id!==ALL_CHIP&&id!==UNGROUPED);
    if(first)app.setCategoryGroup(first);
  },[]);
  /* 类 Vue keep-alive：四个页签第一次访问后就一直挂载，只切换 hidden/inert。
     这样搜索词、分类目录、滚动位置、展开状态都不会因为切页被 useState 重置。
     首页本来就是常驻的，这里只管其它三个。 */
  const [visitedTabs,setVisitedTabs]=useState<Tab[]>(()=>[app.tab]);
  useEffect(()=>{setVisitedTabs(old=>old.includes(app.tab)?old:[...old,app.tab]);},[app.tab]);
  /* 栈页面同样保留最近 10 个。播放/直播/信息流会占媒体会话，弹栈时照旧卸载；
     其余页面（插件中心、设置、分区、图文详情）弹栈后仍在 DOM 里，只是 hidden。 */
  const volatileKinds=new Set(["media","feed","live"]);
  const stackCache=useRef<Map<string,Page>>(new Map());
  for(const page of app.stack) if(!volatileKinds.has(page.kind))stackCache.current.set(page.key,page);
  if(stackCache.current.size>10){
    const alive=new Set(app.stack.map(p=>p.key));
    const stale=[...stackCache.current.keys()].filter(k=>!alive.has(k));
    for(const key of stale.slice(0,stackCache.current.size-10))stackCache.current.delete(key);
  }
  const stackPages=[...stackCache.current.values(),...app.stack.filter(p=>volatileKinds.has(p.kind))];
  const catSources=host.sources.filter(p=>["catalog.getCategories","home.getSections","live.resolve","articles.list","feed.list"].some(m=>p.methods.includes(m)));
  const catGroups=host.prefs.groups;
  const catCounts={all:catSources.length,ungrouped:catSources.filter(p=>!groupOf(catGroups,p.meta.id)).length,byGroup:Object.fromEntries(catGroups.map(g=>[g.id,catSources.filter(p=>g.pluginIds.includes(p.meta.id)).length]))};
  const manage=(focusId?:string)=>{host.clearAuth();app.push({kind:"plugins",focusId});};
  /* 进播放页之前先让所有卡片预览停播：每张预览占一个媒体会话，宿主上限 64 个，
     不收手的话播放器拿不到会话，会以「媒体会话数量超限」拒绝起播（手机端表现为点了播不了）。 */
  const open=(pluginId:string,mediaId:string,autoPlay?:boolean)=>{stopAllPreviews();app.push({kind:"media",pluginId,mediaId,autoPlay});};
  /* 换页签、换栈页面、换片源、换分组、换检索来源之后，卡片上的静音预览一律收掉。
     四个页签是 keep-alive 的（只切 hidden），不主动停就会在后台继续拉流、继续占媒体会话，
     切回来还会看到一张停在「预览中」的黑卡。 */
  const previewScope=`${app.tab}|${top?.key||""}|${app.stack.length}|${app.categorySource}|${app.categoryGroup}|${app.searchSource}|${host.prefs.searchMode}`;
  useEffect(()=>{stopAllPreviews();},[previewScope]);
  useEffect(()=>{const fn=(e:KeyboardEvent)=>{
    const target=e.target as HTMLElement;
    if(e.defaultPrevented||e.isComposing||document.querySelector("dialog[open]")||target.closest("input,textarea,select,[contenteditable=true],[role=dialog]"))return;
    if(e.key==="Escape"){if(runBack(10)){e.preventDefault();return;}if(app.fs){e.preventDefault();app.setFs(false);return;}if(document.fullscreenElement){e.preventDefault();void document.exitFullscreen();return;}if(runBack()){e.preventDefault();return;}app.pop();}
    else if(e.key==="BrowserBack"||e.key==="BrowserForward"){e.preventDefault();if(e.key==="BrowserBack")backRef.current();else fwdRef.current();}
    else if(e.altKey&&(e.key==="ArrowLeft"||e.key==="ArrowRight")){e.preventDefault();if(e.key==="ArrowLeft")backRef.current();else fwdRef.current();}
    else if(e.altKey||e.ctrlKey||e.metaKey)return;
    else if(e.key==="/"){e.preventDefault();app.setTab("search");}
    else if(!e.repeat&&["1","2","3","4"].includes(e.key)){const idx=Number(e.key)-1;const target=(["home","search","category","profile"] as Tab[])[idx];if(!shownTabs.current.includes(target))return;app.setTab(target);}
  };window.addEventListener("keydown",fn);return()=>window.removeEventListener("keydown",fn);},[app.pop,app.forward,app.setTab,app.fs]);
  return <CardMenuProvider><div className={`absolute inset-0 flex flex-col bg-canvas win-root plat-${app.platform}`} style={{...(isMobile?{"--sat":"max(env(safe-area-inset-top), 12px)","--sab":"max(env(safe-area-inset-bottom), 16px)"}:{}), "--hg-card-min":`${app.cardSize}px`} as React.CSSProperties}>
    {!isMobile&&!app.watching&&<DesktopTitleBar collapsed={collapsed} onToggle={()=>setCollapsed(v=>!v)}/>}
    <div className="relative flex-1 min-h-0 flex">{!isMobile&&!app.theater&&!app.watching&&<DesktopRail collapsed={collapsed&&app.tab!=="category"&&app.tab!=="search"} extra={app.stack.length?null:app.tab==="search"?<SearchSourceTree/>:app.tab==="category"?<CategorySourceTree sources={catSources} groups={catGroups} chipOrder={host.prefs.chipOrder} sourceOrder={host.prefs.sourceOrder} activeGroup={app.categoryGroup} onActive={app.setCategoryGroup} selectedId={app.categorySource} onSelect={app.setCategorySource} assign={next=>host.setPrefs({groups:next})} counts={catCounts}
          onReorderGroups={ids=>host.setPrefs({chipOrder:ids,groups:ids.map(id=>host.prefs.groups.find(g=>g.id===id)).filter((g):g is NonNullable<typeof g>=>!!g)})}
          onReorderSources={(parent,ids)=>{
            // 拖动后的顺序要同时写进 order：插件中心是按 prefs.order 排的，
            // 只改分组/ sourceOrder 的话那边看起来没变。
            const order=mergeOrder(host.prefs.order,ids);
            if(parent===ALL_CHIP||parent===UNGROUPED)host.setPrefs({sourceOrder:ids,order});
            else host.setPrefs({order,groups:host.prefs.groups.map(g=>g.id===parent?{...g,pluginIds:ids}:g)});
          }}
          onManage={id=>manage(id)}
          cardRatio={host.prefs.cardRatio}
          cardRatioBySource={host.prefs.cardRatioBySource}
          onRatio={(id,ratio)=>{const next={...host.prefs.cardRatioBySource};if(ratio==="auto")delete next[id];else next[id]=ratio;host.setPrefs({cardRatioBySource:next});}}/>:null}/>}<main className={`relative flex-1 min-w-0 overflow-hidden win-main ${app.watching?"is-watching-main":app.theater?"is-theater-main":""}`}>
      <div className="absolute inset-0" inert={app.tab!=="home"||!!top} hidden={app.tab!=="home"||!!top}>
        <ImmersiveHome active={app.tab==="home"&&!top} open={open} manage={manage} settings={()=>app.push({kind:"settings"})}/>
      </div>
      <div className="absolute inset-0" inert={!!top} hidden={app.tab==="home"}>
        {visitedTabs.includes("category")&&<div className="absolute inset-0" hidden={app.tab!=="category"} inert={app.tab!=="category"||!!top}><PluginCategory open={open} manage={manage} openContent={(kind,pluginId)=>app.push({kind,pluginId})}/></div>}
        {visitedTabs.includes("search")&&<div className="absolute inset-0" hidden={app.tab!=="search"} inert={app.tab!=="search"||!!top}><PluginSearch open={open} manage={manage}/></div>}
        {visitedTabs.includes("profile")&&<div className="absolute inset-0" hidden={app.tab!=="profile"} inert={app.tab!=="profile"||!!top}><LibraryPage open={open} manage={manage} settings={()=>app.push({kind:"settings"})}/></div>}
      </div>
      {stackPages.map(page=>{
        const i=app.stack.findIndex(p=>p.key===page.key),inStack=i>=0,isTop=i===app.stack.length-1;
        return <div key={page.key} hidden={!inStack} inert={!inStack} className={`absolute inset-0 ${page.kind==="media"?"":"bg-bg"} ${isTop?"z-30":i===app.stack.length-2&&top?.kind==="media"&&!app.watching?"pointer-events-none":"invisible pointer-events-none"}`}>
          {page.kind==="plugins"?<Plugins onBack={app.pop} focusId={page.focusId}/>:page.kind==="settings"?<ApplicationSettings onBack={app.pop}/>:page.kind==="section"?<SectionRoute {...page} open={open} onBack={app.pop}/>:page.kind==="detail"?<MediaDetailPage pluginId={page.pluginId} mediaId={page.mediaId} playlistId={page.playlistId} coverHint={page.cover} onBack={app.pop} open={(pluginId,mediaId,start)=>app.push({kind:"media",pluginId,mediaId,start})} openDetail={(pluginId,mediaId,cover)=>app.push({kind:"detail",pluginId,mediaId,cover})} active={isTop}/>:page.kind==="media"?<MediaPage pluginId={page.pluginId} mediaId={page.mediaId} start={page.start} autoPlay={page.autoPlay} onBack={app.pop} manage={manage} active={isTop} onSwitch={(pluginId,mediaId,start)=>app.replace({kind:"media",pluginId,mediaId,start})}/>:<ContentRoute page={page} active={isTop}/>}
        </div>;
      })}
      {host.authPrompt&&<div className="hpp-global-auth" role="status"><span>{host.authPrompt.message}</span><button onClick={()=>manage(host.authPrompt?.id)}>前往插件登录</button><button onClick={host.clearAuth}>关闭</button></div>}
      {pendingUpdates(host.updates).length>0&&!top&&<div className="hpp-global-updates" role="status"><span>{pendingUpdates(host.updates).length} 个插件有更新{host.updates.policy.autoInstall?"，将在播放结束后安装":""}</span><button onClick={()=>manage()}>查看插件更新</button></div>}
    </main></div>
    {isMobile&&!top&&!app.fs&&!app.clean&&!app.watching&&<TabBar key={app.tab}/>}
    {app.platform==="windows"&&<ResizeHandles/>}
  </div></CardMenuProvider>;
}
function ContentRoute({ page, active }: { page: Extract<import("./store").Page, { kind: "live" | "articles" | "article" | "feed" | "recommendations" }>; active: boolean }) {
  const host = useHost(), app = useStore(), plugin = host.sources.find(p => p.meta.id === page.pluginId);
  if (!plugin) return <BrowseFrame title="来源不可用" tools={<button onClick={app.pop}>返回</button>}><p>请重新启用该来源。</p></BrowseFrame>;
  const key = plugin.meta.id + plugin.revision;
  if (page.kind === "recommendations") return <PluginRecommendations key={key} plugin={plugin} open={(pluginId,mediaId,autoPlay)=>app.push({kind:"media",pluginId,mediaId,autoPlay})} openSection={(pluginId,sectionId,title)=>app.push({kind:"section",pluginId,sectionId,title})} onBack={app.pop}/>;
  if (page.kind === "feed") return <FeedPage key={key} plugin={plugin} active={active} onBack={app.pop} openMedia={mediaId => app.push({ kind: "media", pluginId: plugin.meta.id, mediaId })}/>;
  if (page.kind === "live") return <LivePage key={key} plugin={plugin} active={active} onBack={app.pop}/>;
  if (page.kind === "articles") return <ArticleList key={key} plugin={plugin} onBack={app.pop} open={articleId => app.push({ kind: "article", pluginId: plugin.meta.id, articleId })}/>;
  return <ArticlePage key={key + page.articleId} plugin={plugin} articleId={page.articleId} active={active} onBack={app.pop} openMedia={mediaId => app.push({ kind: "media", pluginId: plugin.meta.id, mediaId })}/>;
}
function SectionRoute({pluginId,sectionId,title,open,onBack}:{pluginId:string;sectionId:string;title?:string;open:(pluginId:string,mediaId:string)=>void;onBack:()=>void}) {
  const plugin=useHost().sources.find(p=>p.meta.id===pluginId);
  return plugin?<SectionPage key={pluginId+sectionId+plugin.revision} plugin={plugin} sectionId={sectionId} title={title} open={open} onBack={onBack}/>:<BrowseFrame title="来源不可用" tools={<button onClick={onBack}>返回</button>}><p>请启用该分区的数据源。</p></BrowseFrame>;
}
function MediaPage({pluginId,mediaId,onBack,manage,active,start,autoPlay,onSwitch}: {pluginId:string;mediaId:string;onBack:()=>void;manage:()=>void;active:boolean;start?:SourceStart;autoPlay?:boolean;onSwitch:(pluginId:string,mediaId:string,start?:SourceStart)=>void}) {
  const host=useHost(),plugin=host.sources.find(p=>p.meta.id===pluginId);
  return plugin?<PluginMediaDetail key={pluginId+mediaId+plugin.revision} plugin={plugin} mediaId={mediaId} onBack={onBack} manage={manage} active={active} start={start} autoPlay={autoPlay} onSwitch={onSwitch}/>:<BrowseFrame title="来源不可用" tools={<button onClick={onBack}>返回</button>}><p>请重新导入或启用该作品的数据源。</p><button onClick={manage}>管理插件</button></BrowseFrame>;
}

const TAB_META: Record<NavShortcutId, { label: string; Icon: typeof IHome }> = {
  home: { label: "首页", Icon: IHome },
  search: { label: "搜索", Icon: ISearch },
  category: { label: "分类", Icon: IGrid },
  plugins: { label: "插件", Icon: ICpu },
  profile: { label: "我的", Icon: IUser },
  settings: { label: "设置", Icon: ISettings },
};
function TabBar() {
  const { tab, setTab, push } = useStore();
  const { prefs: { autoHideTabBar, shortcutOrder, shortcutHiddenMobile } } = useHost();
  const [hidden, setHidden] = useState(false);
  useEffect(() => {
    if (!autoHideTabBar || tab === "home") return;
    let active: HTMLElement | null = null, last = 0, distance = 0, previousMax = 0;
    const scrollAreas = ".mobile-split-body, .refined-search-scroll, .hpp-scroll";
    const initial = new Map<Element, number>();
    document.querySelectorAll(scrollAreas).forEach(el => initial.set(el, el.scrollTop));
    const onScroll = (event: Event) => {
      const el = event.target;
      if (!(el instanceof HTMLElement) || !el.matches(scrollAreas) ||
          !el.closest(".refined-mobile") || el.closest("[hidden], [inert]")) return;
      const max = el.scrollHeight - el.clientHeight;
      const y = Math.max(0, Math.min(el.scrollTop, max));
      if (el !== active) {
        active = el;
        last = initial.get(el) ?? 0;
        previousMax = max;
        distance = 0;
      }
      // Expanding the viewport can clamp scrollTop at the end of the list.
      if (max < previousMax) last = Math.min(last, max);
      previousMax = max;
      const delta = y-last;
      initial.set(el, y);
      last = y;
      if (distance*delta < 0) distance = 0;
      distance += delta;
      if (y <= 4 || distance < -12) setHidden(false);
      else if (distance > 22 && y > 32 && max > 48) setHidden(true);
    };
    document.addEventListener("scroll", onScroll, true);
    return () => document.removeEventListener("scroll", onScroll, true);
  }, [autoHideTabBar, tab]);
  /* 底栏按钮按设置里的顺序和显隐渲染；全被隐藏时兜底保留首页，避免没有导航入口 */
  let order = shortcutOrder.filter(id => !shortcutHiddenMobile.includes(id));
  if (!order.length) order = ["home"];
  return (
    <nav className="hg-tabbar" aria-label="主导航" data-hidden={autoHideTabBar && hidden} data-home={tab === "home"}>
      {order.map(id => {
        const item = TAB_META[id];
        if (!item) return null;
        const { label, Icon } = item;
        return (
          <button key={id} onClick={() => {
            if (id === "plugins" || id === "settings") push({ kind: id });
            else setTab(id as Tab);
          }} aria-current={tab === id ? "page" : undefined}>
            <Icon size={20}/>
            <span>{label}</span>
          </button>
        );
      })}
    </nav>
  );
}

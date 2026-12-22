import { useTabPanel } from "./useTabPanel";
import { isMobile } from "../environment";
import { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { cardMinFor, cardRatioFor, ratioCss, useHost, type PluginGroup } from "./HostContext";
import { pluginError, type InstalledPlugin } from "./client";
import { usePluginRequests } from "./usePluginRequests";
import type { Category, Filter, FilterOption, MediaItem, Page, Section } from "./protocol";
import MediaCards, {MediaRow} from "./MediaCards";
import type { OpenSection } from "./SectionPage";
import { mergeSearch, type SearchHit } from "./searchModel";
import { PageLoadMore, usePagedPlugin } from "./usePagedPlugin";
import SearchPosters from "./SearchPosters";
import { CAT_ICONS, IGrid, IChevR, ISearch, IClose, ISettings, IFireF } from "../icons";
import { SourceGroupFilter } from "./SourceGroups";
import { useStore } from "../store";
import { ALL_CHIP, UNGROUPED, assignGroup, groupOf, orderedChipIds, orderedSources } from "./groups";
import { SourceGroupMenu } from "./SourceGroupMenu";
import { useCardColumns } from "./useCardColumns";
import { publishSearchSources, useSearchSources } from "./searchSources";

// Cache fulfilled metadata only. A view owns its in-flight request and may cancel it.
const categoryTrees = new Map<string, { revision: string; tree: Category[]; next?: string | null }>();
/** catalog.getCategories 兼容两种返回：老插件直接给数组，分类分页的源（如 MissAV）给 {items, next}。 */
type CategoryCallResult = Category[] | { items?: Category[]; next?: string | null };
function normalizeCategories(r: CategoryCallResult): { items: Category[]; next: string | null } {
  return Array.isArray(r) ? { items: r, next: null } : { items: r?.items || [], next: r?.next || null };
}
function appendCategories(old: Category[], more: Category[]): Category[] {
  const seen = new Set(old.map(c => c.id));
  return [...old, ...more.filter(c => { if (seen.has(c.id)) return false; seen.add(c.id); return true; })];
}
/** 分类目录的选中位置。切到检索页再回来页面会整块重挂载，state 会丢，放模块里留住。
 *  键：d:插件ID（桌面目录）、m:插件ID（手机分类）、s:插件ID:入口分类（源内子分类） */
const categoryViewSelection = new Map<string, string>();

export type OpenMedia = (pluginId:string,mediaId:string,autoPlay?:boolean)=>void;
export function BrowseFrame({title,children,tools}:{title:string;children:React.ReactNode;tools?:React.ReactNode}) {
  return <div className="hpp-page"><header className="hpp-header"><div><h1>{title}</h1></div><div className="hpp-header-tools">{tools}</div></header><div className="hpp-scroll"><div className="hpp-content">{children}</div></div></div>;
}
export function Notice({error}:{error:string}){return error?<p role="alert" className="hpp-error">{error}</p>:null;}
export function EmptySources({manage}:{manage:()=>void}) {return <div className="hpp-empty"><h2>从一个插件开始</h2><p>导入你选择的数据源，发现影视、短剧与更多内容。</p><button className="primary" onClick={manage}>管理插件</button></div>;}
function Scope({kind,plugins,open=false,toggle,idsOverride}:{kind:"home"|"search";plugins:InstalledPlugin[];open?:boolean;toggle?:()=>void;idsOverride?:string[]}) {
  const {prefs,setPrefs}=useHost(),mode=kind==="home"?prefs.homeMode:prefs.searchMode;
  /* 分组快捷选择存的是「分组 ID」而不是当时的源列表快照，
     这样树里改了分组/顺序之后，检索页立刻跟着变。 */
  const ids=idsOverride||(kind==="home"?prefs.homeIds:prefs.searchIds);
  const update=(mode:string,ids:string[],groupId="")=>setPrefs(kind==="home"
    ?{homeMode:mode as typeof prefs.homeMode,homeIds:ids}
    :{searchMode:mode as typeof prefs.searchMode,searchIds:ids,searchGroupId:groupId});
  const groups=prefs.groups;
  // 按分组一键切换搜索来源，顺序跟分类页的自定义胶囊一致。
  const groupChips=orderedChipIds(prefs.chipOrder,groups).map(id=>{
    const list=id===ALL_CHIP?plugins:id===UNGROUPED?plugins.filter(p=>!groupOf(groups,p.meta.id)):plugins.filter(p=>groupOf(groups,p.meta.id)?.id===id);
    const label=id===ALL_CHIP?"全部":id===UNGROUPED?"未分组":groups.find(g=>g.id===id)?.name||"分组";
    return {id,label,values:list.map(p=>p.meta.id)};
  });
  /* 单个插件模式下的分组筛选：插件太多时先选分组再挑一个，不再一屏平铺全部。 */
  const [pickGroup,setPickGroup]=useState("all");
  useEffect(()=>{ if(!open) setPickGroup("all"); },[open]);
  const pickGroups=groups.length?[
    {id:"all",label:"全部",count:plugins.length},
    ...orderedChipIds(prefs.chipOrder,groups).filter(id=>id!==ALL_CHIP).map(id=>{
      const list=id===UNGROUPED?plugins.filter(p=>!groupOf(groups,p.meta.id)):plugins.filter(p=>groupOf(groups,p.meta.id)?.id===id);
      return {id:id===UNGROUPED?"__ungrouped":id,label:id===UNGROUPED?"未分组":groups.find(g=>g.id===id)?.name||"分组",count:list.length};
    }).filter(g=>g.count>0),
  ]:[];
  const pickPlugins=mode==="single"&&pickGroup!=="all"
    ? plugins.filter(p=>pickGroup==="__ungrouped"?!groupOf(groups,p.meta.id):groupOf(groups,p.meta.id)?.id===pickGroup)
    : plugins;
  const changeMode=(value:"all"|"single"|"multiple")=>{
    setPickGroup("all");
    /* 从分组切到「单个来源」时要把列表收敛成一个，否则「已选 N 个来源」、
       分组高亮、单选按钮都会停在上一组的状态上。 */
    const next=value==="single"?ids.slice(0,1):ids;
    update(value,next.length?next:plugins.slice(0,1).map(p=>p.meta.id));
  };
  return <div className="hpp-scope">
    {/* 「搜索范围」和分组胶囊共用一行；片源列表（可能很多）仍然单独占下面的行 */}
    <div className="refined-scope-line">
      <div className="refined-scope-segments" aria-label="搜索范围"><span>搜索范围</span>{([["all","综合"],["single","单个来源"],["multiple","多个来源"]] as const).map(([value,label])=><button key={value} aria-pressed={mode===value} onClick={()=>changeMode(value)}>{label}</button>)}</div>
      {!!groups.length&&<div className="hpp-scope-groups" aria-label="按分组选择来源">{groupChips.map(chip=><button key={chip.id} disabled={!chip.values.length}
        aria-pressed={!!chip.values.length&&chip.values.length===ids.length&&chip.values.every(id=>ids.includes(id))}
        onClick={()=>update(chip.values.length===1?"single":"multiple",chip.values,chip.id)}>{chip.label}<small>{chip.values.length}</small></button>)}</div>}
      {toggle&&<button type="button" className="refined-scope-trigger" aria-expanded={open} onClick={toggle}>已选 {ids.length} 个来源<IChevR size={14} className={open?"is-open":""}/></button>}
    </div>
    {open&&<>
      {/* 手机端展开面板里用自绘分段控件，不再用系统原生下拉框 */}
      <div className="refined-scope-mode" role="group" aria-label={kind==="home"?"首页来源":"搜索范围"}>
        {([["all","综合"],["single","单个来源"],["multiple","多个来源"]] as const).map(([value,label])=><button key={value} type="button" aria-pressed={mode===value} onClick={()=>changeMode(value)}>{label}</button>)}
      </div>
      {mode==="single"&&pickGroups.length>1&&<div className="refined-scope-pick-groups" role="group" aria-label="按分组筛选插件">
        {pickGroups.map(g=><button key={g.id} type="button" aria-pressed={pickGroup===g.id} onClick={()=>setPickGroup(g.id)}>{g.label}<small>{g.count}</small></button>)}
      </div>}
      {mode!=="all"&&<div className="refined-scope-options">{pickPlugins.map(p=>{const checked=ids.includes(p.meta.id);return <label key={p.meta.id} className={checked?"hpp-scope-option is-checked":"hpp-scope-option"}><input type={mode==="single"?"radio":"checkbox"} name={`${kind}-scope`} checked={checked} onChange={e=>update(mode,mode==="single"?[p.meta.id]:e.target.checked?[...ids,p.meta.id]:ids.filter(id=>id!==p.meta.id))}/>{p.meta.name}</label>;})}</div>}
      {mode==="single"&&!pickPlugins.length&&<p className="hpp-muted refined-scope-empty">这个分组里还没有插件</p>}
    </>}
  </div>;
}
export function PluginRecommendations({plugin,open,openSection,onBack}:{plugin:InstalledPlugin;open:OpenMedia;openSection:OpenSection;onBack:()=>void}) {
  const [refresh,setRefresh]=useState(0);
  return <BrowseFrame title={plugin.meta.name + " · 推荐分区"} tools={<><button onClick={()=>setRefresh(n=>n+1)}>刷新推荐</button><button onClick={onBack}>返回</button></>}><HomeSource plugin={plugin} open={open} openSection={openSection} refreshToken={refresh}/></BrowseFrame>;
}
function HomeSource({plugin:p,open,openSection,refreshToken}:{plugin:InstalledPlugin;open:OpenMedia;openSection:OpenSection;refreshToken:number}) {
  const list=usePagedPlugin<Section>({plugin:p,method:"home.getSections",limit:20}),lastRefresh=useRef(refreshToken);
  useEffect(()=>{if(lastRefresh.current!==refreshToken){lastRefresh.current=refreshToken;list.refresh();}},[refreshToken]);
  return <section className="hpp-home-source" aria-label={p.meta.name+"的推荐"}><Notice error={list.error||list.warning}/>{list.error&&<button onClick={list.retry}>重试 {p.meta.name}</button>}{list.busy&&!list.page&&<div className="hpp-skeleton" aria-label="正在加载推荐"/>}
    {list.page?.items.filter(s=>s.items.length>0).map(s=><HomeSection key={s.id} plugin={p} section={s} open={open} openSection={openSection}/>)}
    {list.page?.next&&<PageLoadMore next={list.page.next} busy={list.busy} error={list.error} more={list.more} label={"更多推荐分区 · "+p.meta.name}/>}
  </section>;
}
function HomeSection({plugin:p,section:s,open,openSection}:{plugin:InstalledPlugin;section:Section;open:OpenMedia;openSection:OpenSection}) {
  return <section className={`hpp-section hpp-layout-${s.layout}`}><div className="hpp-section-title"><h2>{s.title||"推荐"}<small>{p.meta.name}</small></h2>{s.more&&p.methods.includes("home.listSection")&&<button onClick={()=>openSection(p.meta.id,s.id,s.title)}>查看更多</button>}</div><MediaCards pluginId={p.meta.id} items={s.items} landscape={s.layout==="banner"||s.imageAspect==="landscape"} open={(i,play)=>open(p.meta.id,i.id,play??i.episodeCount===1)}/></section>;
}
/** 一组筛选项默认先铺这么多胶囊。
 *  有的源（糖心 Vlog 的「演员」有四百多条）会把筛选区撑到比可视区还高，
 *  而这块在桌面分类页是 sticky 表头——撑高之后它自己盖住整屏，卡片既看不见也滚不出来。 */
const FILTER_CHIP_LIMIT = 12;
export function FilterControls({filters,values,change}:{filters:Filter[];values:Record<string,string[]>;change:(v:Record<string,string[]>)=>void}) {
  const [open,setOpen]=useState<Record<string,boolean>>({});
  return <div className="hpp-filters browse-filters">{filters.map(f=>{
    const picked=values[f.id]||[],many=f.options.length>FILTER_CHIP_LIMIT,expanded=!!open[f.id];
    // 折叠时也要让已选中的项露出来，否则勾完「展开」以外的东西又收起，看不到自己选了什么
    const shown=many&&!expanded?f.options.filter((o,i)=>i<FILTER_CHIP_LIMIT||picked.includes(o.id)):f.options;
    return <fieldset key={f.id}>
      <legend>{f.label}<small>{f.options.length}</small></legend>
      <div className={`filter-chips${many&&expanded?" is-expanded":""}`} data-scroll={many&&expanded?"1":undefined}>
        {shown.map(o=>{const checked=picked.includes(o.id);return <label key={o.id} className={checked?"is-checked":undefined}><input type={f.multiple?"checkbox":"radio"} name={`filter-${f.id}`} checked={checked} onChange={e=>change({...values,[f.id]:f.multiple?e.target.checked?[...picked,o.id]:picked.filter(id=>id!==o.id):[o.id]})}/>{o.label}</label>;})}
        <button type="button" aria-pressed={!picked.length} onClick={()=>change({...values,[f.id]:[]})}>不限</button>
        {many&&<button type="button" className="filter-more" aria-expanded={expanded}
          onClick={()=>setOpen(old=>({...old,[f.id]:!expanded}))}>{expanded?"收起":`展开全部 ${f.options.length} 项`}</button>}
      </div>
    </fieldset>;
  })}</div>;
}
export function PluginCategory({open,manage,openContent}:{open:OpenMedia;manage:()=>void;openContent?:(kind:"live"|"articles"|"feed"|"recommendations",pluginId:string)=>void}) {
  const {sources,prefs,setPrefs}=useHost(),groups=prefs.groups,app=useStore();
  const activeGroup=app.categoryGroup,setActiveGroup=app.setCategoryGroup;
  const available=sources.filter(p=>["catalog.getCategories","home.getSections","live.resolve","articles.list","feed.list"].some(m=>p.methods.includes(m)));
  const visible=useMemo(()=>{
    const list=activeGroup===null?available
      :activeGroup===UNGROUPED?available.filter(p=>!groupOf(groups,p.meta.id))
      :available.filter(p=>groupOf(groups,p.meta.id)?.id===activeGroup);
    // 顺序必须和左侧树一致，否则「显示第一个片源」和「高亮第一个片源」会对不上。
    return orderedSources(list,activeGroup,groups,prefs.sourceOrder);
  },[available,groups,activeGroup,prefs.sourceOrder]);
  const selected=app.categorySource,setSelected=app.setCategorySource;
  // 选中的源不在当前分组里时，直接落到本组第一个源（而不是留空），
  // 这样内容区和左侧树永远指向同一项，点分组名也会同时高亮第一个片源。
  useEffect(()=>{
    const next=visible.some(p=>p.meta.id===selected)?selected:(visible[0]?.meta.id||"");
    if(next!==selected)setSelected(next);
  },[visible,selected,setSelected]);
  const current=visible.find(p=>p.meta.id===selected)||visible[0];
  const counts={all:available.length,ungrouped:available.filter(p=>!groupOf(groups,p.meta.id)).length,byGroup:Object.fromEntries(groups.map(g=>[g.id,available.filter(p=>g.pluginIds.includes(p.meta.id)).length]))};
  const entries=current&&openContent?<nav className="hpp-content-entries" aria-label="其他内容">{([['live','live.resolve','直播'],['articles','articles.list','图文'],['feed','feed.list','信息流']] as const).filter(([,method])=>current.methods.includes(method)).map(([kind,,label])=><button key={kind} aria-label={label+" · "+current.meta.name} onClick={()=>openContent(kind,current.meta.id)}><span className="category-entry-icon"><IGrid size={18}/></span><span><strong>{label}</strong><small>{current.meta.name}</small></span><IChevR size={16}/></button>)}</nav>:null;
  const body=current?.methods.includes("catalog.getCategories")?<CategoryOverview key={current.meta.id+current.revision} plugin={current} open={open}/>:!current?<EmptySources manage={manage}/>:<p className="hpp-muted">选择内容入口开始浏览。</p>;
  // 只有「没有分类目录」的源（纯直播/图文/信息流）才需要在内容区给出入口卡片，
  // 之前这些入口同时出现在左侧树里，既重复又难懂。
  const needsEntries=!!current&&!current.methods.includes("catalog.getCategories");
  if(!isMobile)return <div className="hpp-page hpp-category-page refined-page hpp-category-desktop">
    <div className="category-desktop-content"><div className="hpp-scroll"><div className="hpp-content">{needsEntries&&entries}{body}</div></div></div>
  </div>;
  return <MobileCategory {...{visible,current,selected,setSelected,groups,prefs,setPrefs,activeGroup,setActiveGroup,counts,open,manage,entries,needsEntries}}/>;
}

/**
 * 手机端分类页：左侧「源 + 分类」树，右侧卡片。
 *
 * 以前是顶部横排源按钮 + 内容区一大片「每个分类一排卡片」的概览，屏幕窄的时候
 * 既看不出层级也翻不完；改成左侧树之后，分组胶囊留在顶部，树只展开当前源的分类。
 */
function MobileCategory({visible,current,selected,setSelected,groups,prefs,setPrefs,activeGroup,setActiveGroup,counts,open,manage,entries,needsEntries}:{
  visible:InstalledPlugin[];current?:InstalledPlugin;selected:string;setSelected:(id:string)=>void;groups:PluginGroup[];
  prefs:ReturnType<typeof useHost>["prefs"];setPrefs:(p:Partial<ReturnType<typeof useHost>["prefs"]>)=>void;
  activeGroup:string|null;setActiveGroup:(id:string|null)=>void;counts:{all:number;ungrouped:number;byGroup:Record<string,number>};
  open:OpenMedia;manage:()=>void;entries:React.ReactNode;needsEntries:boolean;
}) {
  const catKey=`m:${current?.meta.id||""}`;
  const [tree,setTree]=useState<Category[]>([]),[cat,setCatState]=useState("");
  const [catNext,setCatNext]=useState<string|null>(null),[catMore,setCatMore]=useState(false);
  const setCat=(id:string)=>{ if(id)categoryViewSelection.set(catKey,id);else categoryViewSelection.delete(catKey); setCatState(id); };
  const request=usePluginRequests(),bodyRef=useTabPanel(JSON.stringify([current?.meta.id,cat])),railRef=useRef<HTMLElement>(null);
  const hasCatalog=!!current?.methods.includes("catalog.getCategories");
  const catMoreRef=useRef(false);
  useEffect(()=>{
    setTree([]);setCatNext(null);setCatMore(false);catMoreRef.current=false;
    setCatState(categoryViewSelection.get(`m:${current?.meta.id||""}`)||"");
    if(!current||!hasCatalog)return;
    const cached=categoryTrees.get(current.meta.id);
    if(cached?.revision===current.revision){setTree(cached.tree);setCatNext(cached.next||null);return;}
    let live=true;
    void request<CategoryCallResult>("call",{id:current.meta.id,method:"catalog.getCategories",args:{}})
      .then(r=>{if(live){const {items,next}=normalizeCategories(r);categoryTrees.set(current.meta.id,{revision:current.revision,tree:items,next});setTree(items);setCatNext(next);}})
      .catch(()=>{});
    return()=>{live=false;};
  },[current?.meta.id,current?.revision,hasCatalog]);
  /* 分类分页的源（如 MissAV）：滚到分类列表底部自动加载下一页，也可点按钮手动加载。 */
  const loadMoreCats=async()=>{
    if(!current||!catNext||catMoreRef.current)return;
    catMoreRef.current=true;setCatMore(true);
    const cursor=catNext;
    try{
      const r=await request<CategoryCallResult>("call",{id:current.meta.id,method:"catalog.getCategories",args:{cursor}});
      const {items,next}=normalizeCategories(r);
      setTree(old=>{const merged=appendCategories(old,items);categoryTrees.set(current.meta.id,{revision:current.revision,tree:merged,next});return merged;});
      setCatNext(next);
    }catch{/* 加载更多失败保留原列表，下次滚动/点击再试 */}
    finally{catMoreRef.current=false;setCatMore(false);}
  };
  /* 手机端源列表长按：和桌面端分类树右键同一个菜单（改分组 / 卡片比例 / 插件管理） */
  const [menu,setMenu]=useState<{id:string;name:string;x:number;y:number}|null>(null);
  const railPress=useRef<{timer:number;x:number;y:number}|null>(null),railSuppress=useRef(false);
  useEffect(()=>{
    const block=(e:MouseEvent)=>{ if(!railSuppress.current)return; railSuppress.current=false; e.preventDefault(); e.stopPropagation(); };
    window.addEventListener("click",block,true);
    return ()=>{ window.removeEventListener("click",block,true); if(railPress.current)window.clearTimeout(railPress.current.timer); };
  },[]);
  useEffect(()=>{ setMenu(null); },[current?.meta.id]);
  const railPressStart=(p:InstalledPlugin)=>(e:React.PointerEvent<HTMLButtonElement>)=>{
    if(e.button!==0)return;
    if(railPress.current)window.clearTimeout(railPress.current.timer);
    const el=e.currentTarget,x=e.clientX,y=e.clientY;
    const timer=window.setTimeout(()=>{
      if(!railPress.current)return;
      railPress.current=null;
      railSuppress.current=true;window.setTimeout(()=>{railSuppress.current=false;},450);
      const r=el.getBoundingClientRect();
      setMenu({id:p.meta.id,name:p.meta.name,x:r.left+10,y:r.top+r.height});
    },520);
    railPress.current={timer,x,y};
  };
  const railPressMove=(e:React.PointerEvent)=>{
    const s=railPress.current;if(!s)return;
    if(Math.hypot(e.clientX-s.x,e.clientY-s.y)>8){window.clearTimeout(s.timer);railPress.current=null;}
  };
  const railPressEnd=()=>{ if(railPress.current){window.clearTimeout(railPress.current.timer);railPress.current=null;} };
  const onRailScroll=(e:React.UIEvent<HTMLDivElement>)=>{
    const el=e.currentTarget;
    if(catNext&&!catMoreRef.current&&el.scrollTop+el.clientHeight>=el.scrollHeight-48)void loadMoreCats();
  };
  // 换源或换分类都回到顶部，否则会停在上一批的滚动位置
  /* 同一时间只展开一个源的分类（手风琴）：换源后把展开的那一组滚进可视区，
     否则源很多时展开的分类可能在屏幕外，用户会以为没反应。 */
  useEffect(()=>{
    const rail=railRef.current,node=rail?.querySelector<HTMLElement>(".rail-group.is-open");
    if(!rail||!node)return;
    // 手动算偏移而不是 scrollIntoView：展开的分类可能比可视区还高，
    // scrollIntoView 会尽量把整块塞进来，结果表头反而被推到屏幕外。
    const top=node.getBoundingClientRect().top-rail.getBoundingClientRect().top+rail.scrollTop;
    rail.scrollTo({top:Math.max(0,top-2)});
  },[current?.meta.id,tree.length]);
  // 没点过分类时默认落在第一个分类的第一个子分类上，左侧树要跟着高亮
  const activeCat=cat||tree[0]?.children?.[0]?.id||tree[0]?.id||"";
  return <div className="hpp-page hpp-category-page refined-page refined-mobile">
    <header className="shrink-0 px-4 pb-2" style={{paddingTop:"calc(var(--sat,0px) + 14px)"}}><h1 className="text-[24px] font-bold text-on leading-none">分类</h1></header>
    <div className="category-source-tools"><SourceGroupFilter groups={groups} active={activeGroup} onActive={setActiveGroup} counts={counts} chipOrder={prefs.chipOrder} onChipOrder={ids=>setPrefs({chipOrder:ids,groups:ids.map(id=>groups.find(g=>g.id===id)!).filter(Boolean)})}/></div>
    <div className="mobile-split category-split">
      <nav className="mobile-source-rail mobile-category-tree" aria-label="分类来源与分类" ref={railRef}>
        {visible.map(p=>{
          const on=p.meta.id===current?.meta.id;
          return <div key={p.meta.id} className={on?"rail-group is-open":"rail-group"}>
            <button className={on?"on":""} aria-pressed={on}
              onPointerDown={railPressStart(p)} onPointerMove={railPressMove} onPointerUp={railPressEnd} onPointerCancel={railPressEnd} onPointerLeave={railPressEnd}
              onContextMenu={e=>{ if(isMobile) e.preventDefault(); }}
              onClick={()=>{if(current)categoryViewSelection.set(`m:${current.meta.id}`,cat);setSelected(p.meta.id);}}><span className="rail-name">{p.meta.name}</span></button>
            {on&&<div className="rail-cat-scroll" onScroll={onRailScroll}>
              {tree.map(c=><div key={c.id} className="rail-children">
                <button className={activeCat===c.id?"on":""} aria-pressed={activeCat===c.id} onClick={()=>setCat(c.id)}>{c.label}</button>
                {c.children?.map(child=><button key={child.id} className={activeCat===child.id?"on is-child":"is-child"} aria-pressed={activeCat===child.id} onClick={()=>setCat(child.id)}>{child.label}</button>)}
              </div>)}
              {catNext&&<button className="rail-cats-more" disabled={catMore} onClick={()=>void loadMoreCats()}>{catMore?"加载中…":"加载更多分类"}</button>}
            </div>}
          </div>;
        })}
      </nav>
      {menu&&<SourceGroupMenu menu={menu} groups={groups} chipOrder={prefs.chipOrder} cardRatio={prefs.cardRatio} cardRatioBySource={prefs.cardRatioBySource} onClose={()=>setMenu(null)}
        assign={groupId=>{ setPrefs({groups:assignGroup(groups,menu.id,groupId)}); }}
        setRatio={ratio=>{ const next={...prefs.cardRatioBySource}; if(ratio==="auto")delete next[menu.id]; else next[menu.id]=ratio; setPrefs({cardRatioBySource:next}); }}
        onManage={()=>{ setMenu(null); manage(); }} />}
      <div className="mobile-split-body" ref={bodyRef}>
        {!current?<EmptySources manage={manage}/>:hasCatalog
          ? <CategorySource plugin={current} open={open} initialCategory={activeCat||undefined} hideTree/>
          : needsEntries?entries:<p className="hpp-muted">这个来源没有可浏览的分类。</p>}
      </div>
    </div>
  </div>;
}
/** 目录项下面的子分类预览。以前全量 join 出来，糖心 Vlog 的「演员」有四百多个子分类，
 *  一个按钮被撑成几十行，把整列目录挤到只剩这一项。现在只取前几个，其余折成「等 N 个」。 */
function childPreview(c:Category):string {
  const kids=c.children||[];
  if(!kids.length)return "";
  const head=kids.slice(0,6).map(k=>k.label).join(" · ");
  return kids.length>6?`${head} 等 ${kids.length} 个`:head;
}
function CategoryOverview({plugin,open}:{plugin:InstalledPlugin;open:OpenMedia}) {
  const {prefs:hostPrefs}=useHost(),app=useStore();
  const request=usePluginRequests(),[tree,setTree]=useState<Category[]>([]),[error,setError]=useState(""),[busy,setBusy]=useState(true),[attempt,setAttempt]=useState(0);
  const [catNext,setCatNext]=useState<string|null>(null),[catMore,setCatMore]=useState(false),catMoreRef=useRef(false);
  const dirKey=`d:${plugin.meta.id}`;
  const [selectedId,setSelectedId]=useState<string|null>(()=>categoryViewSelection.get(dirKey)||null);
  const selected=tree.find(c=>c.id===selectedId)||null;
  const setSelected=(category:Category|null)=>{
    const id=category?.id||"";
    if(id)categoryViewSelection.set(dirKey,id);else categoryViewSelection.delete(dirKey);
    setSelectedId(category?.id||null);
  };
  useEffect(()=>{let live=true;setBusy(true);setError("");setCatNext(null);
    const cached=categoryTrees.get(plugin.meta.id);
    const load=cached?.revision===plugin.revision?Promise.resolve<CategoryCallResult>(cached.tree):request<CategoryCallResult>("call",{id:plugin.meta.id,method:"catalog.getCategories",args:{}});
    void load.then(r=>{const {items,next}=normalizeCategories(r);if(live){if(cached?.revision===plugin.revision)setCatNext(cached.next||null);else categoryTrees.set(plugin.meta.id,{revision:plugin.revision,tree:items,next});setTree(items);if(!(cached?.revision===plugin.revision))setCatNext(next);}}).catch(e=>{if(live)setError(pluginError(e));}).finally(()=>{if(live)setBusy(false);});return()=>{live=false;request.cancelAll();};},[plugin.meta.id,plugin.revision,attempt,request]);
  const loadMoreCats=async()=>{
    if(!catNext||catMoreRef.current)return;
    catMoreRef.current=true;setCatMore(true);
    const cursor=catNext;
    try{const r=await request<CategoryCallResult>("call",{id:plugin.meta.id,method:"catalog.getCategories",args:{cursor}});
      const {items,next}=normalizeCategories(r);
      setTree(old=>{const merged=appendCategories(old,items);categoryTrees.set(plugin.meta.id,{revision:plugin.revision,tree:merged,next});return merged;});
      setCatNext(next);
    }catch(e){setError(pluginError(e));}finally{catMoreRef.current=false;setCatMore(false);}
  };
  /* 桌面端分类目录（.refined-category-directory）是独立滚动列：滚到底自动加载下一页分类 */
  const onDirScroll=(e:React.UIEvent<HTMLElement>)=>{
    const el=e.currentTarget;
    if(catNext&&!catMoreRef.current&&el.scrollTop+el.clientHeight>=el.scrollHeight-48)void loadMoreCats();
  };
  // 占位块也要用这个源的比例，否则 3:4 的源会先铺一排 16:9 的骨架再跳成竖版
  const overviewRatio=cardRatioFor(hostPrefs,plugin.meta.id);
  const content=selected?<CategorySource plugin={plugin} open={open} initialCategory={selected.id} title={selected.label}/>:<><Notice error={error}/>{error&&<button onClick={()=>setAttempt(v=>v+1)}>重试分类</button>}{busy?<CategoryOverviewSkeleton ratio={overviewRatio}/>:tree.map(category=><CategoryPreview key={category.id} plugin={plugin} category={category} open={open} all={()=>setSelected(category)}/>)}{!busy&&!error&&!tree.length&&<div className="hpp-empty"><IGrid size={36}/><h2>这里还没有分类</h2><p>片源暂未提供分类内容。</p></div>}{!!tree.length&&(catNext
      ? <button type="button" className="category-load-more" disabled={catMore} onClick={()=>void loadMoreCats()}>{catMore?"加载中…":"加载更多分类"}</button>
      : <p className="hpp-end-note">— 已展示全部分类 —</p>)}</>;
  const resultsRef=useTabPanel(selectedId);
  return <div className="refined-category-layout"><aside className="refined-category-directory" onScroll={onDirScroll}><h2>分类目录</h2><nav aria-label="分类目录">{busy&&!tree.length?Array.from({length:10},(_,i)=><span className="hpp-skeleton category-dir-skeleton" key={i}/>):<><button aria-pressed={!selected} onClick={()=>setSelected(null)}><IGrid size={18}/>全部概览</button>{tree.map(c=><button key={c.id} aria-pressed={selected?.id===c.id} onClick={()=>setSelected(c)}><span><strong>{c.label}</strong><small>{childPreview(c)}</small></span><IChevR size={14}/></button>)}{catNext&&<button type="button" className="category-dir-more" disabled={catMore} onClick={()=>void loadMoreCats()}>{catMore?"加载中…":"加载更多分类"}</button>}</>}</nav></aside><div className="refined-category-results" ref={resultsRef} style={{"--hg-card-ratio":ratioCss(overviewRatio),"--hg-card-min":`${cardMinFor(app.cardSize,overviewRatio)}px`} as React.CSSProperties}>{content}</div></div>;
}
/** 分类目录还没回来时的占位：保持和真实布局一样的「左侧目录 + 右侧分区卡片」，
 *  这样数据到达时只是把灰块换成内容，不会整页闪一下。 */
function CategoryOverviewSkeleton({ratio}:{ratio:string}) {
  return <>{Array.from({length:3},(_,i)=><section className="hpp-category-preview legacy-category-preview mb-5" key={i} aria-hidden="true">
    <div className="hpp-skeleton category-preview-head-skeleton"/>
    <div className="hpp-preview-skeleton" data-ratio={ratio}>{Array.from({length:8},(_,j)=><span className="hpp-skeleton" key={j}/>)}</div>
  </section>)}</>;
}
function CategoryPreview({plugin,category,open,all}:{plugin:InstalledPlugin;category:Category;open:OpenMedia;all:()=>void}) {
  const list=usePagedPlugin<MediaItem>({plugin,method:"catalog.list",args:{categoryId:category.children?.[0]?.id||category.id},limit:8});
  const grid=useCardColumns<HTMLElement>(), host=useHost();
  const ratio=cardRatioFor(host.prefs,plugin.meta.id);
  const Icon=CAT_ICONS[category.label]||IGrid;
  return <section ref={grid.ref} className="hpp-category-preview legacy-category-preview mb-5 a-rise" aria-label={category.label}>
    <button onClick={all} className="legacy-category-heading w-full flex items-center gap-2.5 mb-2.5 text-left pressable group"><span className="w-[36px] h-[36px] rounded-(--r-sm) tonal flex items-center justify-center shrink-0 text-primary"><Icon size={19} strokeWidth={1.9}/></span><span className="flex-1 min-w-0"><span className="block text-[15.5px] font-semibold text-on leading-tight">{category.label}</span><span className="block text-[10.5px] text-mut mt-0.5 truncate">{childPreview(category)||plugin.meta.name}</span></span><span className="flex items-center gap-0.5 text-[11.5px] text-mut">全部<IChevR size={14}/></span></button>
    <Notice error={list.error}/>{list.error&&<button onClick={list.retry}>重试 {category.label}</button>}
    {list.busy&&!list.page?<div className="hpp-preview-skeleton" data-ratio={ratio}>{Array.from({length:grid.count},(_,i)=><span className="hpp-skeleton" key={i}/>)}</div>:<div className="hpp-preview-strip"><MediaRow pluginId={plugin.meta.id} items={list.page?.items||[]} open={(item,play)=>open(plugin.meta.id,item.id,play??item.episodeCount===1)}/></div>}
    {!list.busy&&!list.error&&!list.page?.items.length&&<p className="hpp-muted">暂无内容</p>}
  </section>;
}
/** 分类胶囊默认铺这么多子分类，其余折成「还有 N 个」。
 *  糖心 Vlog 的「题材标签」有几百个子分类，全铺出来就是一整屏胶囊，
 *  而这块在桌面分类页是粘性表头——直接把下面的卡片盖住。 */
const CHIP_LIMIT = 10;
/** 分类排序下拉：和上游站点一样点开浮层选一项，选项多也不用平铺横向滚动。
 *  挂到 body 是为了不被桌面端粘性表头的 overflow 裁掉。 */
function SortSelect({sorts,value,onChange}:{sorts:FilterOption[];value:string;onChange:(id:string)=>void}) {
  const [open,setOpen]=useState(false);
  const [pos,setPos]=useState<{left:number;top:number;width:number;maxHeight:number}|null>(null);
  const triggerRef=useRef<HTMLButtonElement>(null),menuRef=useRef<HTMLDivElement>(null);
  const current=sorts.find(s=>s.id===value)?.label||"默认";
  const close=()=>setOpen(false);
  const place=()=>{
    const r=triggerRef.current?.getBoundingClientRect();
    if(!r)return;
    const width=Math.max(180,Math.min(280,r.width));
    const left=Math.max(8,Math.min(r.left,window.innerWidth-width-8));
    setPos({left,top:r.bottom+6,width,maxHeight:Math.max(160,Math.min(360,window.innerHeight-r.bottom-12))});
  };
  useEffect(()=>{
    if(!open)return;
    const outside=(e:PointerEvent)=>{
      const t=e.target as Node;
      if(triggerRef.current?.contains(t)||menuRef.current?.contains(t))return;
      close();
    };
    const key=(e:KeyboardEvent)=>{if(e.key==="Escape"){close();triggerRef.current?.focus();}};
    const dismiss=(e?:Event)=>{if(e&&e.target instanceof Node&&menuRef.current?.contains(e.target))return;close();};
    window.addEventListener("pointerdown",outside,true);
    window.addEventListener("keydown",key);
    window.addEventListener("resize",dismiss);
    window.addEventListener("scroll",dismiss,true);
    return()=>{window.removeEventListener("pointerdown",outside,true);window.removeEventListener("keydown",key);window.removeEventListener("resize",dismiss);window.removeEventListener("scroll",dismiss,true);};
  },[open]);
  useEffect(()=>{setOpen(false);},[sorts]);
  const toggle=()=>{if(!open)place();setOpen(v=>!v);};
  return <div className="hg-sort-select">
    <button ref={triggerRef} type="button" className="hg-sort-trigger" aria-haspopup="listbox" aria-expanded={open} onClick={toggle}>
      <span>排序: {current}</span><IChevR size={14} className={open?"is-open":""}/>
    </button>
    {open&&pos&&createPortal(<div ref={menuRef} className="hg-sort-menu" role="listbox" aria-label="排序方式" style={{left:pos.left,top:pos.top,width:pos.width,maxHeight:pos.maxHeight}}>
      <button type="button" role="option" aria-selected={!value} className={!value?"is-selected":undefined} onClick={()=>{close();onChange("");}}>默认</button>
      {sorts.map(s=><button type="button" role="option" key={s.id} aria-selected={value===s.id} className={value===s.id?"is-selected":undefined} onClick={()=>{close();onChange(s.id);}}>{s.label}</button>)}
    </div>,document.body)}
  </div>;
}
function CategorySource({plugin:p,open,initialCategory,title,hideTree}:{plugin:InstalledPlugin;open:OpenMedia;initialCategory?:string;title?:string;hideTree?:boolean}) {
  const {prefs:hostPrefs}=useHost(),app=useStore();
  const metadata=usePluginRequests(),[tree,setTree]=useState<Category[]>([]),[category,setCategoryState]=useState(""),[error,setError]=useState(""),[filters,setFilters]=useState<Filter[]>([]),[sorts,setSorts]=useState<FilterOption[]>([]),[values,setValues]=useState<Record<string,string[]>>({}),[sort,setSort]=useState("");
  const [catNext,setCatNext]=useState<string|null>(null),[catMore,setCatMore]=useState(false);
  const [chipOpen,setChipOpen]=useState<Record<string,boolean>>({});
  const catKey=`s:${p.meta.id}:${initialCategory||""}`;
  const setCategory=(id:string)=>{ if(id)categoryViewSelection.set(catKey,id);else categoryViewSelection.delete(catKey); setCategoryState(id); };
  const list=usePagedPlugin<MediaItem>({plugin:p,method:"catalog.list",args:{categoryId:category,filters:values,sort:sort||undefined},enabled:!!category});
  const grid=useCardColumns<HTMLDivElement>(),rootRef=useRef<HTMLDivElement>(null);
  /* 分类树加载：源偶尔会甩一句「XX 暫時不可用」的上游错误，但下一次就好了。
     以前失败就直接把错误挂在页面上不再消失，卡片明明能播还一直红着。
     现在失败先自动重试一次，成功就清掉错误。 */
  useEffect(()=>{
    let live=true, timer=0;
    setError("");
    const run=(attempt:number)=>{
      const cached=categoryTrees.get(p.meta.id);
      const load=cached?.revision===p.revision?Promise.resolve<CategoryCallResult>(cached.tree):metadata<CategoryCallResult>("call",{id:p.meta.id,method:"catalog.getCategories",args:{}});
      void load.then(res=>{
        if(!live)return;
        const {items:r,next}=normalizeCategories(res);
        const fromCache=cached?.revision===p.revision;
        if(fromCache)setCatNext(cached?.next||null);
        else {categoryTrees.set(p.meta.id,{revision:p.revision,tree:r,next});setCatNext(next);}
        setTree(r);setError("");
        setCategory(categoryViewSelection.get(catKey)||initialCategory||r[0]?.children?.[0]?.id||r[0]?.id||"");
      }).catch(e=>{
        if(!live)return;
        if(attempt<1){timer=window.setTimeout(()=>run(attempt+1),1200);return;}
        setError(pluginError(e));
      });
    };
    run(0);
    return()=>{live=false;window.clearTimeout(timer);};
  },[p.meta.id,p.revision,metadata]);
  /* 切换分类目录时必须把这个目录「记住的位置」读回来。
     之前这里写成「有记录就 return」，导致第二次切回同一个目录时
     category 还停在上一个目录的值 —— 目录高亮变了、卡片没变。 */
  useEffect(()=>{
    if(!initialCategory)return;
    const cached=categoryTrees.get(p.meta.id)?.tree,c=cached?.find(x=>x.id===initialCategory);
    setCategory(categoryViewSelection.get(catKey)||c?.children?.[0]?.id||initialCategory);
  },[initialCategory,p.meta.id]);
  useEffect(()=>{let live=true;setValues({});setSort("");const c=tree.flatMap(c=>[c,...c.children||[]]).find(c=>c.id===category);setFilters(c?.filters||[]);setSorts(c?.sorts||[]);if(category&&p.methods.includes("catalog.getFilters"))void metadata<{filters?:Filter[];sorts?:FilterOption[]}>("call",{id:p.meta.id,method:"catalog.getFilters",args:{categoryId:category}}).then(r=>{if(live){setFilters(r.filters||[]);setSorts(r.sorts||[]);setError("");}}).catch(e=>{if(live){setError(pluginError(e));}});return()=>{live=false;};},[category]);
  // usePagedPlugin 在「同一批查询继续加载」时会保留 page，所以滚动加载、重试都不会闪；
  // 换分类/筛选/排序会清空 page，这时就该整块换成骨架屏，而不是把上一个分类的卡片留着
  // 一张张换成新图。
  const loadMoreCats=async()=>{
    if(!catNext||catMore)return;
    setCatMore(true);
    try{const res=await metadata<CategoryCallResult>("call",{id:p.meta.id,method:"catalog.getCategories",args:{cursor:catNext}});
      const {items,next}=normalizeCategories(res);
      setTree(old=>{const merged=appendCategories(old,items);categoryTrees.set(p.meta.id,{revision:p.revision,tree:merged,next});return merged;});
      setCatNext(next);
    }catch(e){setError(pluginError(e));}finally{setCatMore(false);}
  };
  const items=list.page?.items||[];
  const switching=!list.page&&!list.error;
  // 切换分类后回到顶部，否则会停在上一批的滚动位置
  useEffect(()=>{
    const scroller=rootRef.current?.closest<HTMLElement>(".hpp-scroll, .refined-category-results");
    if(scroller)scroller.scrollTop=0;
  },[category]);
  return <div className="category-source" ref={rootRef}>
    <div className="category-source-head">
      {title&&!hideTree&&<h2 className="category-source-title">{title}</h2>}
      {!hideTree&&<div className="hpp-category-tree">{tree.map(c=>{
        const kids=c.children||[],holds=kids.some(k=>k.id===category),more=!!chipOpen[c.id];
        const shown=more?kids:kids.slice(0,CHIP_LIMIT);
        /* 只展开「当前选中的子分类所在的那一组」：每个分类几十上百个子标签全铺出来，
           表头会比可视区还高，把卡片整个盖住。其余组只留分类名和数量。 */
        return <div key={c.id} className={holds?"category-chip-group is-open":"category-chip-group"}>
          <button aria-pressed={category===c.id} className={category===c.id?"selected":""} onClick={()=>setCategory(c.id)}>{c.label}{kids.length>CHIP_LIMIT&&<small>{kids.length}</small>}</button>
          {holds&&<div className="category-chip-list" data-clip={more?"1":undefined}>
            {shown.map(child=><button key={child.id} aria-pressed={category===child.id} className={category===child.id?"selected":""} onClick={()=>setCategory(child.id)}>{child.label}</button>)}
            {kids.length>CHIP_LIMIT&&<button className="chip-more" aria-expanded={more} onClick={()=>setChipOpen(old=>({...old,[c.id]:!more}))}>{more?"收起":`还有 ${kids.length-CHIP_LIMIT} 个`}</button>}
          </div>}
        </div>;
      })}{catNext&&<button type="button" className="category-load-more" disabled={catMore} onClick={()=>void loadMoreCats()}>{catMore?"加载中…":"加载更多分类"}</button>}</div>}
      <FilterControls filters={filters} values={values} change={setValues}/>{!!sorts.length&&<SortSelect sorts={sorts} value={sort} onChange={setSort}/>}
    </div>
    <Notice error={error||list.error||list.warning}/>{list.error&&<button onClick={list.retry}>重试分类</button>}
    <div ref={grid.ref} style={{...(()=>{const r=cardRatioFor(hostPrefs,p.meta.id);return{"--hg-card-ratio":ratioCss(r),"--hg-card-min":`${cardMinFor(app.cardSize,r)}px`};})()} as React.CSSProperties}>{switching
      ? <div className="hpp-preview-skeleton" data-ratio={cardRatioFor(hostPrefs,p.meta.id)}>{Array.from({length:(grid.count||6)*3},(_,i)=><span className="hpp-skeleton" key={i}/>)}</div>
      : <div className="a-rise" key={category}><MediaCards pluginId={p.meta.id} items={items} open={(i,play)=>open(p.meta.id,i.id,play??i.episodeCount===1)}/></div>}</div>
    {!switching&&<PageLoadMore next={list.page?.next} busy={list.busy} error={list.error} more={list.more}/>}
  </div>;
}
/**
 * 桌面端检索页左侧树：把「全部 / 各来源」放在原来分类树的位置。
 * 数据由 `PluginSearch` 通过 `searchSources` 这个外部 store 发布过来。
 */
export function SearchSourceTree() {
  const app = useStore();
  const { nodes, total } = useSearchSources();
  const active = app.searchSource;
  return <aside className="category-source-tree search-source-tree" aria-label="检索结果来源">
    <div className="category-tree-heading">检索结果来源 <small>{total} 条</small></div>
    <nav className="category-tree-nav">
      <div className="category-tree-node">
        <button className={`category-tree-group${active === "all" ? " is-active" : ""}`} aria-pressed={active === "all"} onClick={() => app.setSearchSource("all")}>
          <span>全部</span><small>{total}</small>
        </button>
      </div>
      {nodes.map(node => <div className="category-tree-node" key={node.id}>
        <button className={`category-tree-source${active === node.id ? " is-selected" : ""}`} aria-pressed={active === node.id}
          onClick={() => app.setSearchSource(node.id)} title={node.name}>
          <span className="category-tree-glyph">{node.name.slice(0, 1)}</span>
          <span className="category-tree-name">{node.name}</span>
          <small>{node.state === "busy" ? "…" : node.state === "error" ? "失败" : node.count}</small>
        </button>
      </div>)}
      {!nodes.length && <p className="category-tree-empty">还没有检索结果</p>}
    </nav>
  </aside>;
}

export function PluginSearch({open,manage}:{open:OpenMedia;manage:()=>void}) {
  const app=useStore(),{sources,prefs}=useHost(),request=usePluginRequests(),metadata=usePluginRequests(),suggestRequest=usePluginRequests(),[query,setQuery]=useState(""),[submitted,setSubmitted]=useState(""),[pages,setPages]=useState<Record<string,Page<MediaItem>>>({}),[errors,setErrors]=useState<Record<string,string>>({}),[busy,setBusy]=useState<Record<string,boolean>>({}),[choice,setChoice]=useState<SearchHit[]|null>(null),[suggest,setSuggest]=useState<string[]>([]),[trending,setTrending]=useState<Record<string,string[]>>({}),[filters,setFilters]=useState<Filter[]>([]),[values,setValues]=useState<Record<string,string[]>>({}),epoch=useRef(0);
  /* 结果来源放在全局 store（桌面左侧树与内容区共用），这里只读 */
  const tab=app.searchSource,setTab=app.setSearchSource;
  const locks=useRef(new Map<string,number>()), consumed=useRef(new Map<string,Set<string>>()), failedCursors=useRef(new Map<string,string|undefined>()), searchFilters=useRef<Record<string,string[]>>({});
  /** 每个源已经收下的条目 id。用来判断「翻页翻回来是不是全重复」。 */
  const seenIds=useRef(new Map<string,Set<string>>());
  const [warnings,setWarnings]=useState<Record<string,string>>({});
  const [viewMode,setViewMode]=useState<"grid"|"detail">("grid");
  const [showScope,setShowScope]=useState(false),[runId,setRunId]=useState(0),inputRef=useRef<HTMLInputElement>(null),scrollRef=useRef<HTMLDivElement>(null);
  const [history,setHistory]=useState<string[]>(()=>{try{const saved=JSON.parse(localStorage.getItem("hpp.searchHistory")||"[]");return Array.isArray(saved)?[...new Set<string>(saved.filter((v:unknown):v is string=>typeof v==="string"&&!!v.trim()))].slice(0,20):[];}catch{return [];}});
  useEffect(()=>{try{localStorage.setItem("hpp.searchHistory",JSON.stringify(history));}catch{/* Search remains usable if storage is unavailable. */}},[history]);
  useEffect(()=>{if(!/Android|iPhone|iPad/i.test(navigator.userAgent))inputRef.current?.focus();},[]);

  const available=sources.filter(p=>p.methods.includes("search.search")),scopeGroups=prefs.groups;
  /* 由分组快捷选择推导当前来源：分组改了、源挪走了、顺序变了都自动跟着走 */
  const scopeGroup=prefs.searchGroupId;
  const validScopeGroup=scopeGroup&&(scopeGroup===ALL_CHIP||scopeGroup===UNGROUPED||scopeGroups.some(g=>g.id===scopeGroup));
  const groupIds=validScopeGroup?(scopeGroup===ALL_CHIP?available:scopeGroup===UNGROUPED?available.filter(p=>!groupOf(scopeGroups,p.meta.id)):available.filter(p=>groupOf(scopeGroups,p.meta.id)?.id===scopeGroup)).map(p=>p.meta.id):null;
  /* 单选模式只应有一个来源：历史数据可能残留整组 id，这里收敛，避免
     「已选 34 个来源」和分组高亮一起出现。 */
  const scopeIds=groupIds||(prefs.searchMode==="single"?prefs.searchIds.slice(0,1):prefs.searchIds);
  const chosen=prefs.searchMode==="all"?available:scopeIds.flatMap(id=>available.find(p=>p.meta.id===id)||[]).slice(0,prefs.searchMode==="single"?1:undefined),ids=chosen.map(p=>p.meta.id+p.revision).join("|");
  /* 热门搜索只取「参与本次检索的来源」：以前会把范围外的源也补进来，
     点进去却搜不到那个源的结果，看着像坏了。 */
  useEffect(()=>{
    let live=true;setTrending({});
    const own=chosen.filter(p=>p.methods.includes("search.trending"));
    for(const p of own.slice(0,6))
      void metadata<string[]>("call",{id:p.meta.id,method:"search.trending",args:{}}).then(r=>{if(live)setTrending(old=>({...old,[p.meta.id]:r}));}).catch(()=>{});
    return()=>{live=false;};
  },[ids]);
  useEffect(()=>{let live=true;setFilters([]);setValues({});const p=prefs.searchMode==="single"?chosen[0]:undefined;if(p?.methods.includes("search.getFilters"))void metadata<Filter[]>("call",{id:p.meta.id,method:"search.getFilters",args:{}}).then(r=>{if(live)setFilters(r);}).catch(()=>{});return()=>{live=false;};},[ids,prefs.searchMode]);
  useEffect(()=>{let live=true;setSuggest([]);const p=prefs.searchMode==="single"?chosen[0]:undefined;const timer=window.setTimeout(()=>{if(query.trim()&&p?.methods.includes("search.suggest"))void suggestRequest<string[]>("call",{id:p.meta.id,method:"search.suggest",args:{query}}).then(r=>{if(live)setSuggest(r);}).catch(()=>{});},300);return()=>{live=false;clearTimeout(timer);suggestRequest.cancelAll();};},[query,ids,prefs.searchMode]);
  /* 清空关键词/换检索词后回到顶部：卡片消失但还停在半截，
     想看搜索历史或来源列表还得自己往上滚。 */
  useEffect(()=>{if(isMobile)scrollRef.current?.scrollTo({top:0});},[submitted]);
  useEffect(()=>{
    request.cancelAll();epoch.current++;setPages({});setErrors({});setBusy({});setSubmitted(query.trim());
    /* 换来源会重跑一次检索，但不要把「当前正在看哪个来源」重置成全部 ——
       手机端在单源之间切换时，刚选的那个源应该保持选中。只有它不在范围里才回落。 */
    setTab(prev=>prev==="all"||chosen.some(p=>p.meta.id===prev)?prev:"all");
    return()=>{epoch.current++;request.cancelAll();};
  },[ids,prefs.searchMode]);
  const load=async(p:InstalledPlugin,q:string,n:number,cursor?:string)=>{
    if(n!==epoch.current||locks.current.get(p.meta.id)===n||cursor!==undefined&&consumed.current.get(p.meta.id)?.has(cursor))return;
    locks.current.set(p.meta.id,n);failedCursors.current.set(p.meta.id,cursor);
    setBusy(old=>({...old,[p.meta.id]:true}));setErrors(old=>({...old,[p.meta.id]:""}));
    try{
      const r=await request<Page<MediaItem>>("call",{id:p.meta.id,method:"search.search",args:{query:q,filters:searchFilters.current,cursor,limit:40}});
      if(n!==epoch.current)return;
      const seen=cursor===undefined?new Set<string>():consumed.current.get(p.meta.id)||new Set<string>();
      if(cursor!==undefined)seen.add(cursor);consumed.current.set(p.meta.id,seen);
      /* 去重后没有新条目 = 这个源的游标在空转（过滤后没命中也照样给 next）。
         以前只看游标重复，游标每次都变就永远停不下来，滚到底会一直发请求、一直转圈。 */
      const have=cursor===undefined?new Set<string>():seenIds.current.get(p.meta.id)||new Set<string>();
      const fresh=r.items.filter(i=>{if(have.has(i.id))return false;have.add(i.id);return true;});
      seenIds.current.set(p.meta.id,have);
      const repeated=!!r.next&&seen.has(r.next);
      const stalled=cursor!==undefined&&fresh.length===0;
      setWarnings(old=>({...old,[p.meta.id]:repeated?"来源返回了重复分页游标，已停止继续加载。":stalled?"来源没有返回新内容，已停止继续加载。":""}));
      setPages(old=>{
        const previous=cursor===undefined?[]:old[p.meta.id]?.items||[];
        return {...old,[p.meta.id]:{...r,next:repeated||stalled?null:r.next,items:[...previous,...fresh]}};
      });
    }catch(e){if(n===epoch.current&&(e as {code?:string}).code!=="CANCELLED")setErrors(old=>({...old,[p.meta.id]:pluginError(e)}));}
    finally{if(locks.current.get(p.meta.id)===n)locks.current.delete(p.meta.id);if(n===epoch.current)setBusy(old=>({...old,[p.meta.id]:false}));}
  };
  const search=(q=query)=>{q=q.trim();if(!q||!chosen.length)return;setQuery(q);setHistory(old=>[q,...old.filter(h=>h!==q)].slice(0,20));request.cancelAll();const n=++epoch.current;locks.current.clear();consumed.current.clear();seenIds.current.clear();failedCursors.current.clear();searchFilters.current=values;setSubmitted(q);setPages({});setErrors({});setWarnings({});setBusy({});setChoice(null);setSuggest([]);setTab("all");setRunId(v=>v+1);for(const p of chosen)void load(p,q,n);};
  useEffect(()=>{if(submitted)search(submitted);},[JSON.stringify(values),ids,submitted]);
  const {hits,groups}=useMemo(()=>{
    const hits=chosen.flatMap(p=>(pages[p.meta.id]?.items||[]).map(item=>({pluginId:p.meta.id,item})));
    return {hits,groups:mergeSearch(hits)};
  },[pages,ids]);
  // 有结果、还在搜、或者报错的源都要留在标签栏/左侧源列表里：
  // 报错的源以前被过滤掉，标签会自己跳回「全部」，看起来就是「选中的源没了」。
  // 报错的排到最后，别把正常出结果的源挤下去；没有结果也没报错的仍然不显示。
  const resultSources=chosen
    .filter(p=>busy[p.meta.id]||(pages[p.meta.id]?.items.length||0)>0||!!errors[p.meta.id])
    .sort((a,b)=>Number(!!errors[a.meta.id])-Number(!!errors[b.meta.id]));
  const effectiveTab=tab!=="all"&&!resultSources.some(p=>p.meta.id===tab)?"all":tab;
  const visibleGroups=useMemo(()=>effectiveTab==="all"?groups:hits.filter(h=>h.pluginId===effectiveTab).map(h=>[h]),[effectiveTab,groups,hits]);
  const activeSources=effectiveTab==="all"?resultSources:resultSources.filter(p=>p.meta.id===effectiveTab);
  const loading=activeSources.some(p=>busy[p.meta.id]);
  const failing=activeSources.filter(p=>!!errors[p.meta.id]);
  /* 把「哪些源有结果 / 还在搜 / 报错」发布给桌面左侧树（兄弟节点，拿不到这里的 state） */
  const sourceSig=resultSources.map(p=>`${p.meta.id}:${pages[p.meta.id]?.items.length||0}:${busy[p.meta.id]?1:0}:${errors[p.meta.id]?1:0}`).join("|")+"#"+groups.length;
  useEffect(()=>{
    publishSearchSources(resultSources.map(p=>({
      id:p.meta.id,name:p.meta.name,count:pages[p.meta.id]?.items.length||0,
      state:errors[p.meta.id]?"error":busy[p.meta.id]?"busy":"ok",
    })),groups.length);
  },[sourceSig]);
  /* 换源/换关键词后右侧回到顶部，否则会停在上一批的滚动位置。 */
  const panelRef=useTabPanel(JSON.stringify([effectiveTab,runId,viewMode]));
  /* 左侧树换源时把「选择内容来源」的浮层收起来 */
  useEffect(()=>{setChoice(null);},[tab]);
  const clear=()=>{request.cancelAll();suggestRequest.cancelAll();epoch.current++;setQuery("");setSubmitted("");setPages({});setErrors({});setWarnings({});setBusy({});setChoice(null);setSuggest([]);setTab("all");inputRef.current?.focus();};
  const openGroup=(group:SearchHit[],play?:boolean)=>group.length>1?setChoice(group):open(group[0].pluginId,group[0].item.id,play??group[0].item.episodeCount===1);
  return <div className={"refined-page refined-search legacy-search-page absolute inset-0 bg-bg flex flex-col"+(isMobile?" refined-mobile":"")}>
    <header className="refined-search-heading"><h1>聚合搜索</h1><span>{chosen.length} 个参与搜索的来源</span></header>
    <div className="refined-search-console shrink-0 px-4 pb-3 flex items-center gap-2.5" style={{paddingTop:"calc(var(--sat, 0px) + 12px)"}}>
      <form className="hpp-search legacy-search-form flex-1 flex items-center gap-2 h-11 rounded-(--r-ctl) bg-s3 px-3.5 focus-within:bg-s4 transition-colors" onSubmit={e=>{e.preventDefault();search();inputRef.current?.blur();}}>
        <button type="submit" aria-label="搜索" disabled={!query.trim()||!chosen.length} className="text-mut shrink-0 pressable"><ISearch size={17}/></button>
        <input ref={inputRef} aria-label="搜索所有插件" placeholder="搜索作品、作者、题材…" value={query} onChange={e=>setQuery(e.target.value)} onFocus={e=>e.currentTarget.select()} className="flex-1 min-w-0 bg-transparent text-[13.5px] text-on placeholder-dim outline-none"/>
        {query&&<button type="button" aria-label="清除搜索" onClick={clear} className="w-5 h-5 rounded-full bg-s4 flex items-center justify-center text-mut pressable"><IClose size={11}/></button>}
        <button className="refined-search-submit" type="submit" disabled={!query.trim()||!chosen.length}>搜索片源</button>
      </form>
      <button type="button" aria-label="搜索来源与筛选" aria-expanded={showScope} onClick={()=>setShowScope(v=>!v)} className="w-11 h-11 shrink-0 rounded-(--r-sm) flex items-center justify-center bg-primary text-on-primary pressable elev-2"><ISettings size={19}/></button>
    </div>
    {isMobile&&<button className="search-scope-trigger" aria-expanded={showScope} onClick={()=>setShowScope(v=>!v)}><ISettings size={15}/><span>搜索范围</span><strong>{prefs.searchMode==="all"?"综合 · 全部 "+chosen.length+" 个来源":"已选 "+chosen.length+" 个来源"}</strong><IChevR size={14} className={showScope?"is-open":""}/></button>}
    <div ref={isMobile?scrollRef:panelRef} className={"refined-search-scroll flex-1 min-h-0 scroll-y px-4 pb-6"+(isMobile&&submitted?" has-split":"")+(isMobile&&showScope?" has-scope":"")}>
      <div className={`legacy-search-options refined-scope ${showScope?"is-open":""}`}><Scope kind="search" plugins={available} idsOverride={scopeIds} open={showScope} toggle={()=>setShowScope(v=>!v)}/><FilterControls filters={filters} values={values} change={setValues}/></div>
      {!!suggest.length&&query!==submitted&&<div className="flex flex-wrap gap-2 mb-3" aria-label="搜索建议">{suggest.map(s=><button className="px-3 h-8 rounded-(--r-ctl) bg-s3 text-xs text-on pressable" key={s} onClick={()=>search(s)}>{s}</button>)}</div>}
      {!submitted?<div className="refined-search-idle"><div className="refined-search-recents">
        {!!history.length&&<section className="mt-1 a-rise" aria-label="搜索历史">
          <div className="flex items-center justify-between"><span className="text-[13px] font-bold text-on">搜索历史</span><button onClick={()=>setHistory([])} className="text-[11px] text-dim pressable">清空</button></div>
          <div className="flex flex-wrap gap-2 mt-2.5">{history.map(h=><button key={h} onClick={()=>search(h)} className="px-3.5 h-8 rounded-(--r-ctl) bg-s3 text-[12px] text-on/80 pressable">{h}</button>)}</div>
        </section>}
        <div className="refined-trending-grid">{sources.filter(p=>trending[p.meta.id]?.length).map(p=><section key={p.meta.id} className="rounded-(--r-md) bg-s2 p-3.5 a-rise"><div className="flex items-center justify-between gap-2"><span className="flex items-center gap-1.5 text-[13px] font-semibold text-on/90"><IFireF size={15} className="text-primary"/>热门搜索</span><span className="text-[11px] text-mut">{p.meta.name}</span></div><div className="flex flex-wrap gap-2 mt-3">{trending[p.meta.id].map(s=><button key={s} onClick={()=>search(s)} className="px-3 h-7 rounded-(--r-ctl) bg-s3 text-[12px] text-on/85 pressable">{s}</button>)}</div></section>)}</div>
        </div><aside className="refined-search-sources"><div className="refined-section-heading"><h2>参与搜索的来源</h2><button onClick={manage}>管理插件<IChevR size={14}/></button></div><div className="refined-source-list">{chosen.map(p=><div className="refined-source-row" key={p.meta.id}><span className="refined-glyph">{p.meta.name.slice(0,1)}</span><span><strong>{p.meta.name}</strong><small>v{p.meta.version}</small></span><span className="refined-source-check">✓</span></div>)}</div>
        {!available.length?<EmptySources manage={manage}/>:<p className="text-[11.5px] text-dim leading-relaxed mt-6">{chosen.length?"输入关键词后按回车搜索，也可以点搜索历史或热门词直接查看。":"请在右上角选择搜索片源。"}</p>}
      </aside></div>:<>
        {/* 桌面端来源列表在左侧树里（SearchSourceTree），这里只留手机端的竖排源列表 */}
        <div className={isMobile?"mobile-split":"contents"}>
          {/* 手机屏幕窄，源列表竖排在左侧，点一下换源，右侧只显示这个源的卡片 */}
          {isMobile&&resultSources.length>1&&<nav className="mobile-source-rail" aria-label="搜索结果来源">
            <button aria-pressed={effectiveTab==="all"} className={effectiveTab==="all"?"on":""} onClick={()=>{setTab("all");setChoice(null);}}><span className="rail-name">全部</span><small>{groups.length}</small></button>
            {resultSources.map(p=><button key={p.meta.id} aria-pressed={effectiveTab===p.meta.id} className={effectiveTab===p.meta.id?"on":""} onClick={()=>{setTab(p.meta.id);setChoice(null);}}><span className="rail-name">{p.meta.name}</span><small>{busy[p.meta.id]?"…":errors[p.meta.id]?"失败":pages[p.meta.id]?.items.length||0}</small></button>)}
          </nav>}
          <div className={isMobile?"mobile-split-body":""} ref={isMobile?panelRef:null}>
            <div className="refined-results-toolbar"><div className="text-[11.5px] text-mut mt-1 mb-2.5" aria-live="polite">「{submitted}」共 <span className="text-primary font-bold">{visibleGroups.length}</span> 条结果{loading?" · 搜索中…":""}</div><div className="refined-view-toggle" aria-label="结果显示方式"><button aria-pressed={viewMode==="grid"} onClick={()=>setViewMode("grid")}>海报网格</button><button aria-pressed={viewMode==="detail"} onClick={()=>setViewMode("detail")}>详细卡片</button></div></div>
            {choice?<div className="hpp-source-choice legacy-search-options"><div className="flex items-center justify-between mb-3"><h2 className="text-sm font-bold">选择内容来源</h2><button onClick={()=>setChoice(null)} className="text-primary text-xs">返回搜索</button></div>{choice.map(h=><button className="block w-full text-left p-3 mb-2 bg-s3 rounded-(--r-ctl) text-xs" key={h.pluginId+h.item.id} onClick={()=>open(h.pluginId,h.item.id,h.item.episodeCount===1)}>{sources.find(p=>p.meta.id===h.pluginId)?.meta.name} · {h.item.title}</button>)}</div>:
              <SearchPosters viewMode={isMobile?"mobile":viewMode} resetKey={runId} groups={visibleGroups} names={Object.fromEntries(sources.map(p=>[p.meta.id,p.meta.name]))} open={openGroup}/>}
            {!visibleGroups.length&&!failing.length&&(loading?<div className="flex justify-center py-12"><div className="w-8 h-8 spinner" aria-label="正在搜索"/></div>:<div className="py-12 text-center text-mut"><ISearch size={26} className="mx-auto mb-3"/><p className="text-sm">没有找到相关内容</p><p className="text-xs text-dim mt-2">换个关键词或片源试试</p></div>)}
            {activeSources.map(p=><section key={p.meta.id}><Notice error={errors[p.meta.id]||warnings[p.meta.id]||""}/>{errors[p.meta.id]&&<button className="text-primary text-xs py-3" onClick={()=>void load(p,submitted,epoch.current,failedCursors.current.get(p.meta.id))}>{effectiveTab==="all"?`重试 ${p.meta.name}`:"重试搜索"}</button>}{!!pages[p.meta.id]?.next&&<PageLoadMore next={pages[p.meta.id].next} busy={!!busy[p.meta.id]} error={errors[p.meta.id]||""} more={()=>void load(p,submitted,epoch.current,pages[p.meta.id].next||undefined)} label={`加载更多 · ${p.meta.name}`}/>}</section>)}
          </div>
        </div>
      </>}
    </div>
  </div>;
}

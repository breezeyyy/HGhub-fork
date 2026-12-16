import { useEffect, useMemo, useRef, useState, type CSSProperties, type PointerEvent as ReactPointerEvent, type ReactNode } from "react";
import { ICpu, IBack, IPlus } from "../icons";
import { pluginCommand, pluginError, type InstalledPlugin } from "../plugins/client";
import PluginGroups from "../plugins/PluginGroups";
import { UNGROUPED, assignGroup, groupOf, orderedChipIds, pruneGroups, sameGroups } from "../plugins/groups";
import type { Endpoint, Setting } from "../plugins/protocol";
import { usePluginRequests } from "../plugins/usePluginRequests";
import PluginForms from "../plugins/PluginForms";
import PluginDistribution from "../plugins/PluginDistribution";
import PluginHealth from "../plugins/PluginHealth";
import { CARD_RATIOS, CARD_RATIO_LABEL, useHost, type CardRatio } from "../plugins/HostContext";
import { useDragAutoScroll } from "../plugins/useDragAutoScroll";
import { isMobile } from "../environment";
import { registerBackHandler } from "../back";
import { movedBefore } from "../plugins/HomeArrangement";
import { exportShareBundle } from "../plugins/shareBundle";
const statuses: Record<InstalledPlugin["status"], string> = { ready: "已就绪", unloaded: "待加载", failed: "运行失败", incompatible: "不兼容", disabled: "已停用" };
function ErrorMessage({ error }: { error: string }) { return error ? <div className="hpp-error" role="alert">{error}</div> : null; }
export default function Plugins({onBack,focusId}: {onBack:()=>void;focusId?:string}) {
  const host=useHost();
  const plugins=host.plugins.filter(p=>host.prefs.mature||!p.meta.mature);
  return <div className={`hpp-page hpp-plugins-page refined-page${isMobile ? " refined-mobile" : ""}`}><ErrorMessage error={host.error}/><PluginManagement plugins={plugins} reload={host.reload} focusId={focusId} onBack={onBack}/></div>;
}
function PluginManagement({ plugins, reload, focusId = "", onBack }: { plugins: InstalledPlugin[]; reload: () => Promise<void>; focusId?: string; onBack: () => void }) {
  const request = usePluginRequests();
  const host = useHost();
  const { plugins: installedPlugins, prefs, setPrefs } = host;
  const drag = useRef<{ id: string; kind: "source" | "resolver"; pointerId: number; startY: number; x: number; y: number; timer: number; active: boolean; targetId: string; after: boolean } | null>(null);
  const dragActive = useRef(false), dragPoint = useRef<{ x: number; y: number } | null>(null), updateTargetRef = useRef<(x: number, y: number) => void>(() => {});
  const autoScroll = useDragAutoScroll(dragActive, dragPoint, () => { if (dragPoint.current) updateTargetRef.current(dragPoint.current.x, dragPoint.current.y); });
  const [dragging, setDragging] = useState<{ id: string; offsetY: number } | null>(null), [dropTarget, setDropTarget] = useState<{ id: string; edge: "before" | "after" } | null>(null);
  const [error, setError] = useState(""), [notice, setNotice] = useState(""), [busy, setBusy] = useState(false);
  /** 手动检查源更新的结果：只读 manifest，不安装。 */
  const [updateReport, setUpdateReport] = useState<{ id: string; name: string; status: string; error?: string }[] | null>(null);
  const updateStatusLabel: Record<string, string> = { available: "有新版本", current: "已是最新", noSource: "没有更新地址", failed: "检查失败", skipped: "已跳过", installed: "已更新", deferred: "等待播放结束后安装", lower: "源上版本更低" };
  const checkSourceUpdates = async () => {
    // “源”只指内容源：解析器没有自己的版本更新语义，一起查只会报无地址。
    const ids = installedPlugins.filter(p => p.enabled && p.meta.kind !== "resolver").map(p => p.meta.id);
    if (!ids.length) { setError("还没有已启用的内容源"); return; }
    setBusy(true); setError(""); setNotice(""); setUpdateReport(null);
    try {
      const result = await request<{ preview: { token: string; items: unknown[] }; statuses: { id: string; status: string; error?: { message: string } }[] }>("updates.check", { ids });
      // 只查不装：暂存目录里的候选直接丢掉，避免占着临时文件和 token。
      if (result.preview?.token) void pluginCommand("distribution.discard", { token: result.preview.token }).catch(() => {});
      setUpdateReport(result.statuses.map(s => ({ id: s.id, name: installedPlugins.find(p => p.meta.id === s.id)?.meta.name || s.id, status: s.status, error: s.error?.message })));
      await host.refreshUpdates();
      const available = result.statuses.filter(s => s.status === "available").length;
      setNotice(available ? `${available} 个源有新版本，可直接在下方安装` : "已检查的源都是最新版本");
    } catch (e) { setError(pluginError(e)); }
    finally { setBusy(false); }
  };
  const installUpdateIds = async (ids: string[]) => {
    if (!ids.length) return;
    setBusy(true); setError(""); setNotice("");
    try {
      await request("updates.install", { ids });
      await host.refreshUpdates(); await reload();
      setUpdateReport(old => old?.map(item => ids.includes(item.id) ? { ...item, status: "installed", error: undefined } : item) ?? null);
      setNotice(`已更新 ${ids.length} 个源`);
    } catch (e) { setError(pluginError(e)); }
    finally { setBusy(false); }
  };
  const [options, setOptions] = useState<string | null>(focusId || null);
  const [tab, setTab] = useState<"installed" | "import" | "health">("installed");
  useEffect(() => { if (focusId) { setOptions(focusId); setTab("installed"); } }, [focusId]);
  const perform = async (action: string, params: Record<string, unknown>) => { setBusy(true); setError(""); try { await request(action, params); await reload(); } catch (e) { setError(pluginError(e)); } finally { setBusy(false); } };
  // 整组启停：只切换状态确实需要变化的插件，逐条静默执行，最后统一刷新一次，避免 N 次重载。
  const batchEnable = async (ids: string[], enabled: boolean) => {
    const targets = installedPlugins.filter(p => ids.includes(p.meta.id) && p.enabled !== enabled);
    if (!targets.length) return;
    setBusy(true); setError("");
    const failed: string[] = [];
    for (const plugin of targets) {
      try { await pluginCommand("enable", { id: plugin.meta.id, enabled }, { silent: true }); }
      catch { failed.push(plugin.meta.name); }
    }
    await reload();
    setBusy(false);
    if (failed.length) setError(`以下插件切换失败：${failed.join("、")}`);
  };
  // 分享：把单个插件 / 整个分组导出成一个 JSON，另一台 HGhub 直接导入。
  const share = async (list: InstalledPlugin[], groupName?: string) => {
    if (!list.length) return;
    setBusy(true); setError(""); setNotice("");
    try {
      const saved = await exportShareBundle(list, groupName);
      if (saved) setNotice(`已导出 ${list.length} 个插件${groupName ? `（分组「${groupName}」）` : ""}`);
    } catch (e) { setError(pluginError(e)); }
    finally { setBusy(false); }
  };
  // 插件被移除后清掉分组里的残留 ID。用未过滤的 installedPlugins，避免 mature 过滤误删分组关系。
  useEffect(() => {
    const pruned = pruneGroups(prefs.groups, installedPlugins.map(p => p.meta.id));
    const expectedOrder = orderedChipIds(prefs.chipOrder, pruned);
    const orderChanged = expectedOrder.length !== prefs.chipOrder.length || expectedOrder.some((id, i) => id !== prefs.chipOrder[i]);
    if (!sameGroups(pruned, prefs.groups) || orderChanged) setPrefs({ groups: pruned, chipOrder: expectedOrder });
  }, [installedPlugins, prefs.groups, setPrefs]);
  const applyChipOrder = (ids: string[]) => setPrefs({
    chipOrder: ids,
    groups: ids.map(id => groups.find(g => g.id === id)).filter((g): g is NonNullable<typeof g> => !!g),
  });
  const selectedPlugin=plugins.find(p=>p.meta.id===options);
  useEffect(() => {
    if (isMobile && selectedPlugin && tab === "installed") return registerBackHandler(() => { setOptions(null); return true; }, 20);
  }, [selectedPlugin, tab]);
  const [filter,setFilter]=useState("");
  const [kindFilter,setKindFilter]=useState("all");
  const groups=prefs.groups;
  const [activeGroup,setActiveGroup]=useState<string|null>(null);
  const scoped = useMemo(() => {
    if (activeGroup === null) return plugins;
    if (activeGroup === UNGROUPED) return plugins.filter(p => !groupOf(groups, p.meta.id));
    const group = groups.find(g => g.id === activeGroup);
    return group ? plugins.filter(p => group.pluginIds.includes(p.meta.id)) : plugins;
  }, [plugins, groups, activeGroup]);
  const orderedPlugins = useMemo(() => [...scoped].sort((a,b) => {
    const ai=prefs.order.indexOf(a.meta.id), bi=prefs.order.indexOf(b.meta.id);
    return (ai<0?Number.MAX_SAFE_INTEGER:ai)-(bi<0?Number.MAX_SAFE_INTEGER:bi);
  }), [scoped,prefs.order]);
  const orderIds = (kind: "source" | "resolver") => installedPlugins
    .filter(p => (p.meta.kind === "resolver" ? "resolver" : "source") === kind)
    .map(p => p.meta.id)
    .sort((a,b) => {
      const ai=prefs.order.indexOf(a), bi=prefs.order.indexOf(b);
      return (ai<0?Number.MAX_SAFE_INTEGER:ai)-(bi<0?Number.MAX_SAFE_INTEGER:bi);
    });
  const commitOrder = (kind: "source" | "resolver", from: string, target: string, after: boolean) => {
    const ids=orderIds(kind);
    let reordered=movedBefore(ids,from,target);
    if(after&&from!==target){reordered=reordered.filter(id=>id!==from);reordered.splice(reordered.indexOf(target)+1,0,from);}
    const sourceIds=kind==="source"?reordered:orderIds("source");
    const resolverIds=kind==="resolver"?reordered:orderIds("resolver");
    const installedIds=new Set(installedPlugins.map(p=>p.meta.id));
    /* 分类/检索页按 sourceOrder 和分组内的 pluginIds 排序，只写 order 的话那边不会变。
       这里把三处一起写，保证插件中心调完顺序，其它页立刻跟着变。 */
    const nextGroups=kind==="source"
      ? groups.map(group=>({...group,pluginIds:[...group.pluginIds].sort((a,b)=>{
          const ai=sourceIds.indexOf(a),bi=sourceIds.indexOf(b);
          return (ai<0?1e6:ai)-(bi<0?1e6:bi);
        })}))
      : groups;
    setPrefs({
      order:[...sourceIds,...resolverIds,...prefs.order.filter(id=>!installedIds.has(id))],
      ...(kind==="source"?{sourceOrder:sourceIds,groups:nextGroups}:{}),
    });
  };
  const clearDrag = () => {
    const current=drag.current;
    if(current)window.clearTimeout(current.timer);
    autoScroll.stop(); dragActive.current=false; dragPoint.current=null;
    drag.current=null;setDragging(null);setDropTarget(null);
  };
  const beginDrag = (e: ReactPointerEvent<HTMLButtonElement>, id: string, kind: "source" | "resolver") => {
    if(e.button!==0||busy)return;
    e.preventDefault();
    const current={id,kind,pointerId:e.pointerId,startY:e.clientY,x:e.clientX,y:e.clientY,timer:0,active:false,targetId:id,after:false};
    drag.current=current;
    const handle=e.currentTarget;
    handle.setPointerCapture(e.pointerId);
    current.timer=window.setTimeout(()=>{
      current.active=true; dragActive.current=true;
      dragPoint.current={x:current.x,y:current.y};
      setDragging({id,offsetY:0});
      autoScroll.start(handle.closest<HTMLElement>(".refined-plugin-list"));
    },280);
  };
  const updateTarget = (x: number, y: number) => {
    const current=drag.current;
    if(!current||!current.active)return;
    const target=document.elementsFromPoint(x,y).map(element=>element.closest<HTMLElement>("[data-plugin-id]")).find(element=>element&&element.dataset.pluginId!==current.id&&element.dataset.pluginKind===current.kind);
    if(!target?.dataset.pluginId){current.targetId=current.id;current.after=false;setDropTarget(null);return;}
    const rect=target.getBoundingClientRect();
    current.targetId=target.dataset.pluginId;
    current.after=y>rect.top+rect.height/2;
    setDropTarget({id:current.targetId,edge:current.after?"after":"before"});
  };
  updateTargetRef.current=updateTarget;
  const moveDrag = (e: ReactPointerEvent<HTMLButtonElement>) => {
    const current=drag.current;
    if(!current||current.pointerId!==e.pointerId)return;
    current.x=e.clientX; current.y=e.clientY;
    if(!current.active){
      if(Math.abs(e.clientY-current.startY)>8){window.clearTimeout(current.timer);drag.current=null;}
      return;
    }
    e.preventDefault();
    setDragging({id:current.id,offsetY:e.clientY-current.startY});
    dragPoint.current={x:e.clientX,y:e.clientY};
    updateTarget(e.clientX,e.clientY);
  };
  const endDrag = (e: ReactPointerEvent<HTMLButtonElement>) => {
    const current=drag.current;
    if(current&&current.pointerId===e.pointerId&&current.active)commitOrder(current.kind,current.id,current.targetId,current.after);
    clearDrag();
  };
  const keyMove = (id: string, kind: "source" | "resolver", direction: -1 | 1) => {
    const ids=orderIds(kind), index=ids.indexOf(id), target=ids[index+direction];
    /* 向下移动要插到目标之后，之前传反了，按方向键往下永远不动 */
    if(target)commitOrder(kind,id,target,direction>0);
  };
  const visiblePlugins = orderedPlugins.filter(p =>
    (kindFilter === "all" || kindFilter === (p.meta.kind === "resolver" ? "resolver" : "source")) &&
    (!filter || p.meta.name.toLocaleLowerCase().includes(filter.toLocaleLowerCase())));
  const updates = !!plugins.length && <section className="hpp-subscriptions plugin-update-check" aria-label="源更新检查">
      <div className="hpp-section-title"><h2>源更新</h2><span>{updateReport ? `${updateReport.filter(i => i.status === "available").length} 个可更新` : "手动检查"}</span></div>
      <div className="hpp-subscription">
        <div><strong>检查已启用内容源</strong><small>只读取源地址的版本信息，不会自动安装</small></div>
        <button disabled={busy} onClick={() => void checkSourceUpdates()}>{busy ? "检查中…" : "检查源更新"}</button>
      </div>
      {updateReport?.map(item => <div className="hpp-subscription" key={item.id}>
        <div><strong>{item.name} · {updateStatusLabel[item.status] || item.status}</strong><small>{item.error || (item.status === "available" ? "可安装新版本，替换时会停止该源的播放" : item.status === "noSource" ? "这个源没有提供更新地址" : item.status === "installed" ? "已更新到最新版本" : "无需处理")}</small></div>
        {item.status === "available" && <button disabled={busy} onClick={() => void installUpdateIds([item.id])}>安装更新 · {item.name}</button>}
      </div>)}
      {!!updateReport?.some(i => i.status === "available") && <div className="hpp-distribution-buttons"><button className="primary" disabled={busy} onClick={() => void installUpdateIds(updateReport.filter(i => i.status === "available").map(i => i.id))}>安装全部更新（{updateReport.filter(i => i.status === "available").length}）</button></div>}
      {updateReport && !updateReport.length && <p className="hpp-muted">没有可检查的内容源。</p>}
  </section>;
  return <><header className="hpp-header"><button aria-label="返回" onClick={()=>isMobile&&selectedPlugin&&tab==="installed"?setOptions(null):onBack()}><IBack size={20}/></button><div><h1>{isMobile&&selectedPlugin&&tab==="installed"?selectedPlugin.meta.name:"插件中心"}</h1>{!isMobile&&<p>已启用 {plugins.filter(p=>p.enabled).length} / {plugins.length}</p>}</div>{isMobile&&<button className="plugin-mobile-import" aria-label="导入插件" onClick={()=>setTab("import")}><IPlus size={22}/></button>}</header><nav className="hpp-provider-tabs" aria-label="插件中心分栏" hidden={isMobile&&!!selectedPlugin&&tab==="installed"}>
    <div className="plugin-management-segments">
      <button aria-pressed={tab === "installed"} onClick={() => setTab("installed")}>{isMobile?`已安装 ${plugins.length}`:`已安装插件 (${plugins.length})`}</button>
      <button aria-pressed={tab === "import"} onClick={() => setTab("import")}>{isMobile?"导入与订阅":"导入与列表订阅"}</button>
      <button aria-pressed={tab === "health"} onClick={() => setTab("health")}>{isMobile?"检查":"健康检查"}</button>
    </div>
    <button className="primary plugin-quick-import" onClick={()=>{setTab("import");requestAnimationFrame(()=>document.querySelector<HTMLInputElement>(".hpp-distribution-location input")?.focus());}}><IPlus size={15}/>快速导入</button>
  </nav><div className="hpp-scroll"><div className="hpp-content">
    <div hidden={tab !== "import"} className="plugin-import-layout"><PluginDistribution plugins={plugins} reload={reload} /></div>
    <div hidden={tab !== "health"} className="plugin-health-layout"><PluginHealth plugins={plugins} reload={reload} /></div>
    <div hidden={tab !== "installed"}>
    <div className={`refined-plugin-workspace${selectedPlugin?" has-selection":""}`}><div className="refined-plugin-list"><PluginGroups plugins={plugins} groups={groups} onChange={next=>setPrefs({groups:next})} active={activeGroup} onActive={setActiveGroup} onBatch={(ids,enabled)=>void batchEnable(ids,enabled)} onExport={(ids,name)=>void share(installedPlugins.filter(p=>ids.includes(p.meta.id)),name)} chipOrder={prefs.chipOrder} onChipOrder={applyChipOrder} busy={busy}/><input className="refined-plugin-filter" aria-label="筛选插件名称" placeholder="筛选插件名称…" value={filter} onChange={e=>setFilter(e.target.value)}/>
    <nav className="plugin-kind-tabs" aria-label="插件类型">{[["all","全部"],["source","内容源"],["resolver","解析器"]].map(([id,label])=><button key={id} aria-pressed={kindFilter===id} onClick={()=>setKindFilter(id)}>{label} <small>{scoped.filter(p=>id==="all"||(p.meta.kind==="resolver"?"resolver":"source")===id).length}</small></button>)}</nav>
    <ErrorMessage error={error} />
    {notice && <p role="status" className="hpp-muted" style={{ color: "var(--p-primary)", fontSize: 12, margin: "0 0 8px" }}>{notice}</p>}

    {isMobile && updates}

    {!isMobile && !!plugins.length && !visiblePlugins.length && <p className="plugin-no-match" role="status">当前筛选条件下没有插件</p>}
    {!plugins.length && <div className="hpp-empty"><ICpu size={40}/><h2>还没有安装插件</h2><p>导入数据源开始观看，或添加解析器拓展播放能力。</p><button className="primary" onClick={() => setTab("import")}>导入插件</button></div>}
    {(["source","resolver"] as const).map(kind => <section className="hpp-plugin-group" key={kind}>{plugins.some(p => (p.meta.kind === "resolver") === (kind === "resolver") && (kindFilter==="all"||kindFilter===kind)) && <h2>{kind === "source" ? "数据源" : "解析器"}<small>{scoped.filter(p => (p.meta.kind === "resolver") === (kind === "resolver")).length}</small></h2>}<div className="hpp-installed">{visiblePlugins.filter(p => (p.meta.kind === "resolver") === (kind === "resolver")).map(p => <article data-plugin-id={p.meta.id} data-plugin-kind={kind} className={`hpp-plugin ${options===p.meta.id?"is-selected":""} ${dragging?.id===p.meta.id?"is-dragging":""} ${dropTarget?.id===p.meta.id?`is-drop-${dropTarget.edge}`:""}`} style={dragging?.id===p.meta.id?({"--plugin-drag-y":`${dragging.offsetY}px`} as CSSProperties):undefined} key={p.meta.id}>
      <button className="hpp-plugin-heading plugin-select" aria-label={"查看 "+p.meta.name+" 的设置与日志"} aria-pressed={options===p.meta.id} onClick={()=>setOptions(p.meta.id)}><span className="hpp-plugin-icon refined-glyph">{p.meta.name.slice(0,1)}</span><div><h3>{p.meta.name}</h3><p>v{p.meta.version} · {p.meta.kind==="resolver"?"解析器":"内容源"}</p></div><span className={`hpp-status ${p.status}`}>{statuses[p.status]}</span></button>
      <button className="plugin-enable-switch" role="switch" aria-checked={p.enabled} aria-label={"启用 "+p.meta.name} disabled={busy} onClick={()=>void perform("enable",{id:p.meta.id,enabled:!p.enabled})}><span/></button>
      <button className="plugin-reorder-handle" aria-label={`长按拖动 ${p.meta.name} 排序`} title="长按拖动排序；键盘可用上下方向键" onPointerDown={e=>beginDrag(e,p.meta.id,kind)} onPointerMove={moveDrag} onPointerUp={endDrag} onPointerCancel={clearDrag} onLostPointerCapture={clearDrag} onKeyDown={e=>{if(e.key==="ArrowUp"||e.key==="ArrowDown"){e.preventDefault();keyMove(p.meta.id,kind,e.key==="ArrowUp"?-1:1);}}}>⠿</button>

    </article>)}</div></section>)}
    </div><aside className="refined-plugin-detail" key={isMobile ? "mobile" : selectedPlugin?.meta.id}>
      {!isMobile && !selectedPlugin && updates}
      {selectedPlugin?<><div className="plugin-overview"><span className="refined-glyph">{selectedPlugin.meta.name.slice(0,1)}</span><div><h2>{selectedPlugin.meta.name} <small>v{selectedPlugin.meta.version}</small></h2><p>{selectedPlugin.meta.id} · {statuses[selectedPlugin.status]}</p><p>{selectedPlugin.meta.description}</p><small>{selectedPlugin.origin?.manifestName||selectedPlugin.source||"粘贴代码"}</small></div><button onClick={()=>setOptions(null)}>收起</button></div><ErrorMessage error={selectedPlugin.error?.message||""}/><label className="hpp-setting">所属分组<select disabled={busy} value={groupOf(groups, selectedPlugin.meta.id)?.id || ""} onChange={e=>setPrefs({groups:assignGroup(groups, selectedPlugin.meta.id, e.target.value || null)})}><option value="">未分组</option>{groups.map(g=><option key={g.id} value={g.id}>{g.name}</option>)}</select></label><label className="hpp-setting">卡片封面比例<select disabled={busy} aria-label="卡片封面比例" value={prefs.cardRatioBySource[selectedPlugin.meta.id] || "auto"} onChange={e=>{const next={...prefs.cardRatioBySource};const v=e.target.value;if(v==="auto")delete next[selectedPlugin.meta.id];else next[selectedPlugin.meta.id]=v as CardRatio;setPrefs({cardRatioBySource:next});}}><option value="auto">跟随全局（{CARD_RATIO_LABEL[prefs.cardRatio]}）</option>{CARD_RATIOS.map(r=><option key={r} value={r}>{CARD_RATIO_LABEL[r]}</option>)}</select></label><PluginOptions key={selectedPlugin.meta.id+selectedPlugin.revision} plugin={selectedPlugin} reload={reload}><section className="plugin-maintenance"><h3>版本维护</h3>{selectedPlugin.enabled&&selectedPlugin.status!=="ready"&&<button disabled={busy} onClick={()=>void perform("retry",{id:selectedPlugin.meta.id})}>重试初始化</button>}{selectedPlugin.canRestore&&<button disabled={busy} onClick={()=>void perform("restore",{id:selectedPlugin.meta.id})}>恢复上一可用版本</button>}<button onClick={()=>setTab("import")}>插件更新与订阅</button><button disabled={busy} onClick={()=>void share([selectedPlugin])}>导出此插件</button><button className="danger" disabled={busy} onClick={()=>{if(window.confirm("移除「"+selectedPlugin.meta.name+"」及其本地存储与 Cookie？"))void perform("remove",{id:selectedPlugin.meta.id});}}>移除插件</button>
              <button className="danger" disabled={busy} onClick={()=>{
                if(!window.confirm("把「"+selectedPlugin.meta.name+"」加入黑名单并移除？\n加入后即使重新导入或订阅刷新，也不会再出现在搜索和分类里。"))return;
                setPrefs({blacklist:[...new Set([...prefs.blacklist,selectedPlugin.meta.id])]});
                void perform("remove",{id:selectedPlugin.meta.id});
              }}>加入黑名单并移除</button></section></PluginOptions>{!isMobile && updates}</>:!isMobile ? <PluginDirectory plugins={visiblePlugins} select={setOptions} /> : <div className="hpp-empty"><ICpu size={32}/><h2>插件详情</h2><p>从左侧选择插件，查看账号、线路、设置与日志。</p></div>}</aside></div>
    </div>
  </div></div></>;
}

function PluginDirectory({plugins, select}: {plugins: InstalledPlugin[]; select: (id: string) => void}) {
  const sections = [
    {name:"需要处理", items:plugins.filter(p=>p.status==="failed" || p.status==="incompatible")},
    {name:"账号与授权", items:plugins.filter(p=>p.methods.includes("auth.getMethods"))},
    {name:"插件设置", items:plugins.filter(p=>p.meta.settings?.length || p.methods.includes("ui.getActions"))},
    {name:"站点线路", items:plugins.filter(p=>p.methods.includes("endpoints.list"))},
  ].filter(section=>section.items.length);
  if (!sections.length && plugins.length) sections.push({name:"分组与封面", items:plugins});
  return <div className="plugin-directory">
    {sections.map(({name,items})=><section key={name}>
      <h2>{name}<small>{items.length}</small></h2>
      <div>{items.map(p=><button key={p.meta.id} onClick={()=>select(p.meta.id)}>
        <span>{p.meta.name}</span><small>{p.status==="failed"||p.status==="incompatible"||!p.enabled ? statuses[p.status] : "›"}</small>
      </button>)}</div>
    </section>)}
  </div>;
}

function PluginOptions({ plugin: p, reload, children }: { plugin: InstalledPlugin; reload: () => Promise<void>; children?: ReactNode }) {
  const request = usePluginRequests();
  const [settings, setSettings] = useState<Record<string, unknown>>({}), [endpoints, setEndpoints] = useState<Endpoint[]>([]), [logs, setLogs] = useState<unknown[]>([]), [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [probes, setProbes] = useState<{id:string;url:string;ok:boolean;latencyMs:number;status?:number;error?:string}[]>([]);
  const [settingsLoaded, setSettingsLoaded] = useState(false), [notice, setNotice] = useState("");
  useEffect(() => {
    void request<Record<string, unknown>>("settings.get", { id: p.meta.id }).then(values => { setSettings(values); setSettingsLoaded(true); }).catch(e => setError(pluginError(e)));
    if (p.enabled && p.methods.includes("endpoints.list")) void request<Endpoint[]>("endpoint.list", { id: p.meta.id, refresh: false }).then(setEndpoints).catch(e => setError(pluginError(e)));
  }, [p.meta.id]);
  const update = async (action: string, data: Record<string, unknown>) => {
    setBusy(true); setError(""); setNotice(""); try { await request(action, { id: p.meta.id, ...data }); await reload(); setNotice("设置已保存"); } catch (e) { setError(pluginError(e)); } finally { setBusy(false); }
  };
  return <div className="hpp-options"><ErrorMessage error={error} />
    <div className="plugin-forms-column"><PluginForms plugin={p} /></div><div className="plugin-options-column">
    {!isMobile && !!p.meta.settings?.length && <h3>插件设置</h3>}
    {p.meta.settings?.map(s => <div className="hpp-setting" key={s.key}><label htmlFor={`setting-${s.key}`}>{s.label}<small>{s.description}</small></label><SettingInput setting={s} value={settings[s.key]} disabled={busy || !settingsLoaded} onChange={v => setSettings(old => ({ ...old, [s.key]: v }))} /><button disabled={busy || !settingsLoaded} onClick={() => void update("settings.set", { key: s.key, value: settings[s.key] })}>保存</button></div>)}
    {notice && <p role="status" className="hpp-muted">{notice}</p>}
    {!!endpoints.length && <label className="hpp-setting">站点线路<select value={p.endpoint?.id || ""} disabled={busy} onChange={e => void update("endpoint.set", { endpointId: e.target.value })}>{endpoints.map(e => <option value={e.id} key={e.id}>{e.label || e.id} · {e.url}</option>)}</select></label>}
    {p.enabled && p.methods.includes("endpoints.list") && <div className="hpp-distribution-buttons"><button disabled={busy} onClick={() => {
      setBusy(true); setError(""); void request<Endpoint[]>("endpoint.list", {id:p.meta.id,refresh:true}).then(async r=>{setEndpoints(r);setProbes([]);await reload();}).catch(e=>setError(pluginError(e))).finally(()=>setBusy(false));
    }}>刷新站点线路</button><button disabled={busy} onClick={() => {
      setBusy(true);setError("");void request<typeof probes>("endpoint.probe", {id:p.meta.id}).then(setProbes).catch(e=>setError(pluginError(e))).finally(()=>setBusy(false));
    }}>探测站点线路</button></div>}
    {!!probes.length && <ul className="hpp-probes">{probes.map(result=><li key={result.id}>{endpoints.find(e=>e.id===result.id)?.label||result.id} · {result.ok?`可达 · ${result.latencyMs} ms`:result.error||`HTTP ${result.status}`}</li>)}</ul>}
    <button onClick={() => void request<unknown[]>("logs", { id: p.meta.id }).then(setLogs).catch(e => setError(pluginError(e)))}>读取运行日志</button>
    {!!logs.length && <pre className="hpp-logs">{logs.map(x => JSON.stringify(x)).join("\n")}</pre>}{children}</div>
  </div>;
}
function SettingInput({ setting: s, value, disabled, onChange }: { setting: Setting; value: unknown; disabled: boolean; onChange: (v: unknown) => void }) {
  const id = `setting-${s.key}`;
  if (s.type === "switch") return <input id={id} type="checkbox" disabled={disabled} checked={value === true} onChange={e => onChange(e.target.checked)} />;
  if (s.type === "select") return <select id={id} disabled={disabled} value={String(value ?? "")} onChange={e => onChange(e.target.value)}>{s.options?.map(o => <option key={o.value} value={o.value}>{o.label}</option>)}</select>;
  return <input id={id} type={s.type === "number" ? "number" : s.type === "password" ? "password" : "text"} disabled={disabled} placeholder={s.placeholder} min={s.min} max={s.max} value={String(value ?? "")} onChange={e => onChange(s.type === "number" ? Number(e.target.value) : e.target.value)} />;
}

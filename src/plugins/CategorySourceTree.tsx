import { useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import type { InstalledPlugin } from "./client";
import type { CardRatio, PluginGroup } from "./HostContext";
import { ALL_CHIP, UNGROUPED, groupOf, orderedChipIds, orderedSources, assignGroup } from "./groups";
import { SourceGroupMenu } from "./SourceGroupMenu";
import { IChevR } from "../icons";
import { useDragAutoScroll } from "./useDragAutoScroll";

/** 桌面端分类页左侧树：分组 → 片源 → 该片源的其他内容入口。移动端仍用顶部胶囊布局。 */
export function CategorySourceTree({ sources, groups, chipOrder, sourceOrder, activeGroup, onActive, selectedId, onSelect, assign, counts, onReorderGroups, onReorderSources, onManage, cardRatio, cardRatioBySource, onRatio }: {
  sources: InstalledPlugin[]; groups: PluginGroup[]; chipOrder: string[]; sourceOrder: string[];
  activeGroup: string | null; onActive: (id: string | null) => void;
  selectedId?: string; onSelect: (id: string) => void;
  assign: (next: PluginGroup[]) => void;
  counts: { all: number; ungrouped: number; byGroup: Record<string, number> };
  onReorderGroups: (ids: string[]) => void;
  onReorderSources: (parent: string, ids: string[]) => void;
  onManage: (pluginId: string) => void;
  cardRatio: CardRatio; cardRatioBySource: Record<string, CardRatio | "auto">;
  onRatio: (pluginId: string, ratio: CardRatio | "auto") => void;
}) {
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const [menu, setMenu] = useState<{ id: string; name: string; x: number; y: number } | null>(null);
  const [dragId, setDragId] = useState<string | null>(null), [overId, setOverId] = useState<string | null>(null);
  const navRef = useRef<HTMLElement>(null);
  const drag = useRef<{ kind: "group" | "source"; id: string; parent: string; x: number; y: number; el: HTMLElement; pointerId: number } | null>(null);
  const timer = useRef<number | null>(null), dragging = useRef(false);
  // 拖拽目标用 ref 保存：pointerup 可能和最后一次 pointermove 同批渲染，读 state 会拿到旧值。
  const overRef = useRef<string | null>(null), lastPoint = useRef({ x: 0, y: 0 });
  const point = useRef<{ x: number; y: number } | null>(null), updateTargetRef = useRef<(x: number, y: number) => void>(() => {});
  const autoScroll = useDragAutoScroll(dragging, point, () => { if (point.current) updateTargetRef.current(point.current.x, point.current.y); });
  useEffect(() => { if (activeGroup) setExpanded(old => ({ ...old, [activeGroup]: true })); }, [activeGroup]);
  /* 同一个源会出现在「全部」和它所属的分组里。以前按 id 全局高亮，
     返回分类时眼见的是排在最前的「全部」那一项被点亮，实际上人是从「未分组」进去的。
     只高亮当前分组内的那一项，并把它滚到可视区。 */
  useEffect(() => {
    if (!selectedId) return;
    const target = navRef.current?.querySelector<HTMLElement>(".category-tree-source.is-selected");
    target?.scrollIntoView({ block: "nearest" });
  }, [selectedId, activeGroup]);
  useEffect(() => () => { if (timer.current !== null) window.clearTimeout(timer.current); }, []);

  const nodes = orderedChipIds(chipOrder, groups);
  const label = (id: string) => id === ALL_CHIP ? "全部" : id === UNGROUPED ? "未分组" : groups.find(g => g.id === id)?.name || "分组";
  const count = (id: string) => id === ALL_CHIP ? counts.all : id === UNGROUPED ? counts.ungrouped : counts.byGroup[id] || 0;
  // 和右侧内容区共用 orderedSources，保证「第一个片源」两边是同一个。
  const sourcesOf = (id: string) => orderedSources(
    id === ALL_CHIP ? sources : id === UNGROUPED ? sources.filter(p => !groupOf(groups, p.meta.id))
      : sources.filter(p => groupOf(groups, p.meta.id)?.id === id),
    id === ALL_CHIP ? null : id,
    groups,
    sourceOrder,
  );

  const clearTimer = () => { if (timer.current !== null) { window.clearTimeout(timer.current); timer.current = null; } };
  const begin = (kind: "group" | "source", id: string, parent: string) => (e: ReactPointerEvent<HTMLElement>) => {
    if (e.button !== 0) return;
    clearTimer();
    drag.current = { kind, id, parent, x: e.clientX, y: e.clientY, el: e.currentTarget, pointerId: e.pointerId };
    lastPoint.current = { x: e.clientX, y: e.clientY };
    point.current = { x: e.clientX, y: e.clientY };
    overRef.current = null;
    dragging.current = false;
    timer.current = window.setTimeout(() => {
      dragging.current = true; setDragId(id); setOverId(id);
      autoScroll.start(navRef.current);
    }, 350);
    e.currentTarget.setPointerCapture(e.pointerId);
  };
  const updateTarget = (x: number, y: number) => {
    const d = drag.current;
    if (!d || !dragging.current) return;
    const el = document.elementsFromPoint(x, y)
      .map(node => node.closest<HTMLElement>("[data-tree-item]")).find(Boolean);
    if (!el || el.dataset.treeKind !== d.kind || el.dataset.treeId === d.id) return;
    // 片源只能和同一个分组里的片源交换
    if (d.kind === "source" && el.dataset.treeParent !== d.parent) return;
    const id = el.dataset.treeId || null;
    if (id !== overRef.current) { overRef.current = id; setOverId(id); }
  };
  updateTargetRef.current = updateTarget;
  const move = (e: ReactPointerEvent<HTMLElement>) => {
    const d = drag.current;
    if (!d) return;
    if (!dragging.current && Math.hypot(e.clientX - d.x, e.clientY - d.y) > 8) { clearTimer(); drag.current = null; return; }
    if (!dragging.current) return;
    lastPoint.current = { x: e.clientX, y: e.clientY };
    point.current = { x: e.clientX, y: e.clientY };
    updateTarget(e.clientX, e.clientY);
  };
  const finish = () => {
    clearTimer();
    autoScroll.stop(); point.current = null;
    const d = drag.current;
    if (dragging.current && d) {
      if (d.el.hasPointerCapture(d.pointerId)) d.el.releasePointerCapture(d.pointerId);
      let target = overRef.current;
      if (!target) {
        const fallback = document.elementsFromPoint(lastPoint.current.x, lastPoint.current.y)
          .map(node => node.closest<HTMLElement>("[data-tree-item]")).find(Boolean);
        if (fallback?.dataset.treeKind === d.kind && fallback.dataset.treeParent === d.parent) target = fallback.dataset.treeId || null;
      }
      if (target && target !== d.id) {
        if (d.kind === "group") {
          const ids = Array.from(document.querySelectorAll<HTMLElement>('[data-tree-item][data-tree-kind="group"]'))
            .map(el => el.dataset.treeId).filter((id): id is string => !!id);
          const from = ids.indexOf(d.id), to = ids.indexOf(target);
          if (from >= 0 && to >= 0) { ids.splice(from, 1); ids.splice(to, 0, d.id); onReorderGroups(ids); }
        } else {
          const parent = document.querySelector(`[data-tree-parent="${CSS.escape(d.parent)}"]`)?.closest(".category-tree-children");
          const ids = Array.from(parent?.querySelectorAll<HTMLElement>('[data-tree-item][data-tree-kind="source"]') || [])
            .map(el => el.dataset.treeId).filter((id): id is string => !!id);
          const from = ids.indexOf(d.id), to = ids.indexOf(target);
          if (from >= 0 && to >= 0) { ids.splice(from, 1); ids.splice(to, 0, d.id); onReorderSources(d.parent, ids); }
        }
      }
    }
    drag.current = null; overRef.current = null; setDragId(null); setOverId(null);
    window.setTimeout(() => { dragging.current = false; }, 0);
  };
  const itemProps = (kind: "group" | "source", id: string, parent = "") => ({
    "data-tree-item": "", "data-tree-kind": kind, "data-tree-id": id, "data-tree-parent": parent,
    onPointerDown: begin(kind, id, parent), onPointerMove: move, onPointerUp: finish, onPointerCancel: finish,
  });
  const dragClass = (id: string) => dragId === id ? " is-dragging" : overId === id && dragId !== id ? " is-drop-target" : "";

  return <aside className="category-source-tree" aria-label="按分组选择片源">
    <div className="category-tree-heading">片源分组 <small>长按拖动排序</small></div>
    <nav className="category-tree-nav" ref={navRef}>
      {nodes.map(id => {
        const isActive = activeGroup === (id === ALL_CHIP ? null : id);
        /* 默认只展开排序后的第一个节点；以前写死 id === ALL_CHIP，
           导致「全部」即使被拖到后面也总是展开着。 */
        const open = expanded[id] ?? (activeGroup === null ? id === nodes[0] : isActive);
        const gp = itemProps("group", id);
        return <div className="category-tree-node" key={id}>
          <button {...gp} className={`category-tree-group${isActive ? " is-active" : ""}${dragClass(id)}`}
            aria-pressed={isActive} aria-expanded={!!open}
            onClick={() => { if (!dragging.current) { setExpanded(old => ({ ...old, [id]: !open })); onActive(id === ALL_CHIP ? null : id); } }}>
            <IChevR size={13} className={open ? "is-open" : ""} />
            <span>{label(id)}</span><small>{count(id)}</small>
          </button>
          {open && <div className="category-tree-children">
            {sourcesOf(id).length ? sourcesOf(id).map(p => {
              const selected = selectedId === p.meta.id && (activeGroup === null ? id === ALL_CHIP : id === activeGroup);
              const sp = itemProps("source", p.meta.id, id);
              return <div key={p.meta.id}>
                <button {...sp} className={`category-tree-source${selected ? " is-selected" : ""}${dragClass(p.meta.id)}`}
                  aria-pressed={selected}
                  onClick={() => { if (!dragging.current) { onSelect(p.meta.id); onActive(id === ALL_CHIP ? null : id); } }}
                  onContextMenu={e => { e.preventDefault(); setMenu({ id: p.meta.id, name: p.meta.name, x: e.clientX, y: e.clientY }); }}
                  title={`${p.meta.name} · 右键改分组，长按拖动排序`}>
                  <span className="category-tree-glyph">{p.meta.name.slice(0, 1)}</span>
                  <span className="category-tree-name">{p.meta.name}</span>
                </button>
              </div>;
            }) : <p className="category-tree-empty">暂无片源</p>}
          </div>}
        </div>;
      })}
    </nav>
    {menu && <SourceGroupMenu menu={menu} groups={groups} chipOrder={chipOrder} cardRatio={cardRatio} cardRatioBySource={cardRatioBySource} onClose={() => setMenu(null)}
      assign={groupId => {
        const pluginId = menu.id;
        const node = navRef.current?.querySelector<HTMLElement>(`[data-tree-item][data-tree-kind="source"][data-tree-id="${CSS.escape(pluginId)}"]`);
        const parent = node?.dataset.treeParent || "";
        // 记下它原来在同一分组里的前后邻居：移走之后高亮顺延到下一个，没有就用上一个
        const siblings = parent ? [...(navRef.current?.querySelectorAll<HTMLElement>(`[data-tree-item][data-tree-kind="source"][data-tree-parent="${CSS.escape(parent)}"]`) || [])] : [];
        const index = siblings.findIndex(el => el.dataset.treeId === pluginId);
        const nextId = siblings[index + 1]?.dataset.treeId || siblings[index - 1]?.dataset.treeId || "";
        assign(assignGroup(groups, pluginId, groupId));
        if (pluginId === selectedId && nextId) onSelect(nextId);
      }}
      setRatio={ratio => onRatio(menu.id, ratio)}
      onManage={() => onManage(menu.id)} />}
  </aside>;
}

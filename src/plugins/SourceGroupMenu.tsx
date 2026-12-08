import { useRef, useState } from "react";
import type { PluginGroup } from "./HostContext";
import { ALL_CHIP, UNGROUPED, groupOf, orderedChipIds } from "./groups";

/**
 * 片源右键菜单：一级只有「分组」「插件管理」两项，分组悬停才展开二级的分组列表。
 * 以前右键直接铺一长串分组，源一多就分不清是在改分组还是别的操作。
 */
export function SourceGroupMenu({ menu, groups, chipOrder, onClose, assign, onManage }: {
  menu: { id: string; name: string; x: number; y: number };
  groups: PluginGroup[]; chipOrder: string[];
  onClose: () => void;
  /** 归入分组：null 表示未分组。 */
  assign: (groupId: string | null) => void;
  onManage: () => void;
}) {
  const [sub, setSub] = useState<{ x: number; y: number } | null>(null);
  const itemRef = useRef<HTMLButtonElement>(null), hideTimer = useRef(0);
  const ids = orderedChipIds(chipOrder, groups).filter(id => id !== ALL_CHIP);
  const currentId = groupOf(groups, menu.id)?.id || UNGROUPED;

  const cancelHide = () => { if (hideTimer.current) { window.clearTimeout(hideTimer.current); hideTimer.current = 0; } };
  const showSub = () => {
    cancelHide();
    const rect = itemRef.current?.getBoundingClientRect();
    if (!rect) return;
    setSub({
      x: Math.max(8, Math.min(rect.right + 4, window.innerWidth - 232)),
      y: Math.max(8, Math.min(rect.top, window.innerHeight - 300)),
    });
  };
  const hideSoon = () => {
    cancelHide();
    hideTimer.current = window.setTimeout(() => setSub(null), 140);
  };

  return <>
    <div className="source-menu-backdrop" onClick={onClose} onContextMenu={e => { e.preventDefault(); onClose(); }} />
    <div className="source-menu" role="menu" aria-label={`${menu.name} 操作`}
      style={{ left: Math.max(8, Math.min(menu.x, window.innerWidth - 220)), top: Math.max(8, Math.min(menu.y, window.innerHeight - 140)) }}
      onMouseLeave={hideSoon}>
      <p>{menu.name}</p>
      <button ref={itemRef} role="menuitem" aria-haspopup="menu" aria-expanded={!!sub}
        onMouseEnter={showSub} onFocus={showSub}
        onClick={() => { cancelHide(); if (sub) setSub(null); else showSub(); }}>
        分组<span className="source-menu-caret">›</span>
      </button>
      <button role="menuitem" onClick={() => { onClose(); onManage(); }}>插件管理</button>
    </div>
    {sub && <div className="source-menu source-menu-sub" role="menu" aria-label="选择分组"
      style={{ left: sub.x, top: sub.y }} onMouseEnter={cancelHide} onMouseLeave={hideSoon}>
      {ids.map(id => {
        const name = id === UNGROUPED ? "未分组" : groups.find(g => g.id === id)?.name;
        if (!name) return null;
        return <button key={id} role="menuitemradio" aria-checked={currentId === id}
          onClick={() => { onClose(); assign(id === UNGROUPED ? null : id); }}>{name}</button>;
      })}
    </div>}
  </>;
}

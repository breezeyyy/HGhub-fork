import type { PluginGroup } from "./HostContext";
import { ALL_CHIP, UNGROUPED, assignGroup, groupOf, orderedChipIds } from "./groups";

/** 片源右键「归入分组」菜单：按用户自定义的胶囊顺序排列，未分组显示，全部不显示。 */
export function SourceGroupMenu({ menu, groups, chipOrder, onClose, assign }: {
  menu: { id: string; name: string; x: number; y: number };
  groups: PluginGroup[]; chipOrder: string[];
  onClose: () => void;
  assign: (next: PluginGroup[]) => void;
}) {
  const ids = orderedChipIds(chipOrder, groups).filter(id => id !== ALL_CHIP);
  const currentId = groupOf(groups, menu.id)?.id || UNGROUPED;
  return <>
    <div className="source-menu-backdrop" onClick={onClose} onContextMenu={e => { e.preventDefault(); onClose(); }} />
    <div className="source-menu" role="menu" aria-label={`把 ${menu.name} 归入分组`}
      style={{ left: Math.max(8, Math.min(menu.x, window.innerWidth - 216)), top: Math.max(8, Math.min(menu.y, window.innerHeight - 280)) }}>
      <p>{menu.name}</p>
      {ids.map(id => {
        const name = id === UNGROUPED ? "未分组" : groups.find(g => g.id === id)?.name;
        if (!name) return null;
        return <button key={id} role="menuitemradio" aria-checked={currentId === id}
          onClick={() => { assign(assignGroup(groups, menu.id, id === UNGROUPED ? null : id)); onClose(); }}>{name}</button>;
      })}
    </div>
  </>;
}

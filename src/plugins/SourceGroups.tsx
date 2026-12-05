import type { PluginGroup } from "./HostContext";
import { ALL_CHIP, UNGROUPED, orderedChipIds } from "./groups";
import { useChipReorder } from "./useChipReorder";

/** 分类页顶部的分组筛选胶囊，复用插件中心的分组数据。归组动作在片源标签上右键完成。 */
export function SourceGroupFilter({ groups, active, onActive, counts, chipOrder, onChipOrder }: {
  groups: PluginGroup[]; active: string | null; onActive: (id: string | null) => void;
  counts: { all: number; ungrouped: number; byGroup: Record<string, number> };
  chipOrder: string[]; onChipOrder: (ids: string[]) => void;
}) {
  const reorder = useChipReorder(onChipOrder);
  if (!groups.length) return null;
  return <div className="hpp-group-chips source-group-chips" aria-label="按分组筛选片源">
    {orderedChipIds(chipOrder, groups).map(id => {
      if (id === ALL_CHIP) return <button key={id} {...reorder.chipProps(id)} aria-pressed={active === null} onClick={() => { if (!reorder.wasDragged()) onActive(null); }}>全部 <small>{counts.all}</small></button>;
      if (id === UNGROUPED) return <button key={id} {...reorder.chipProps(id)} aria-pressed={active === UNGROUPED} onClick={() => { if (!reorder.wasDragged()) onActive(UNGROUPED); }}>未分组 <small>{counts.ungrouped}</small></button>;
      const group = groups.find(g => g.id === id);
      if (!group) return null;
      return <button key={id} {...reorder.chipProps(id)} aria-pressed={active === group.id} onClick={() => { if (!reorder.wasDragged()) onActive(group.id); }}>{group.name} <small>{counts.byGroup[group.id] || 0}</small></button>;
    })}
  </div>;
}

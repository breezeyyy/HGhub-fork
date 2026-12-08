import type { PluginGroup } from "./HostContext";

/** 伪分组 ID：用于筛选「还没归组」的插件，不与真实分组 ID 冲突。 */
export const UNGROUPED = "__ungrouped__";
/** 「全部」胶囊的伪 ID，和 UNGROUPED 一样参与自定义排序。 */
export const ALL_CHIP = "__all__";
/** 按用户保存的顺序返回胶囊 ID；新增的分组自动补到末尾，已删除的不出现。 */
export function orderedChipIds(order: string[], groups: PluginGroup[]): string[] {
  const known = [ALL_CHIP, UNGROUPED, ...groups.map(g => g.id)];
  return [...new Set([...order.filter(id => known.includes(id)), ...known])];
}

export function newGroupId(): string {
  return `g${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
}

/** 一个插件同时只属于一个分组，查找时取第一个命中的。 */
export function groupOf(groups: PluginGroup[], pluginId: string): PluginGroup | undefined {
  return groups.find(group => group.pluginIds.includes(pluginId));
}

/** 把插件移到指定分组；groupId 传 null 表示移出分组。加入新组时自动从其他组移除。 */
export function assignGroup(groups: PluginGroup[], pluginId: string, groupId: string | null): PluginGroup[] {
  return groups.map(group => {
    const member = group.pluginIds.includes(pluginId);
    if (group.id === groupId) return member ? group : { ...group, pluginIds: [...group.pluginIds, pluginId] };
    return member ? { ...group, pluginIds: group.pluginIds.filter(id => id !== pluginId) } : group;
  });
}

export function dropPlugin(groups: PluginGroup[], pluginId: string): PluginGroup[] {
  return groups.map(group => group.pluginIds.includes(pluginId)
    ? { ...group, pluginIds: group.pluginIds.filter(id => id !== pluginId) }
    : group);
}

/** 清掉已卸载插件的残留 ID，避免分组里出现点不开的幽灵条目。 */
export function pruneGroups(groups: PluginGroup[], installedIds: string[]): PluginGroup[] {
  const alive = new Set(installedIds);
  return groups.map(group => group.pluginIds.some(id => !alive.has(id))
    ? { ...group, pluginIds: group.pluginIds.filter(id => alive.has(id)) }
    : group);
}

export function sameGroups(a: PluginGroup[], b: PluginGroup[]): boolean {
  if (a.length !== b.length) return false;
  return a.every((group, index) => {
    const other = b[index];
    return group.id === other.id && group.name === other.name
      && group.pluginIds.length === other.pluginIds.length
      && group.pluginIds.every((id, i) => id === other.pluginIds[i]);
  });
}

/**
 * 按用户自定义顺序排列某个分组里的片源。
 * 左侧树和右侧内容区必须用同一个函数，否则「显示第一个片源」和「高亮第一个片源」
 * 会指向不同的条目。分组内用 group.pluginIds，全部/未分组用 sourceOrder。
 */
export function orderedSources<T extends { meta: { id: string } }>(
  list: T[],
  groupId: string | null,
  groups: PluginGroup[],
  sourceOrder: string[],
): T[] {
  const order = groupId === null || groupId === UNGROUPED
    ? sourceOrder
    : groups.find(g => g.id === groupId)?.pluginIds || [];
  if (!order.length) return list;
  return [...list].sort((a, b) => {
    const ai = order.indexOf(a.meta.id), bi = order.indexOf(b.meta.id);
    return (ai < 0 ? 1e6 : ai) - (bi < 0 ? 1e6 : bi);
  });
}

/**
 * 把一组 id 的新顺序合并进全局 order：这些 id 只在自己原来占的槽位里重排，
 * 其它 id 的位置不受影响。用于「左侧树拖动排序」——插件中心是按 prefs.order 排的，
 * 只改分组内的 pluginIds 那边不会变。
 */
export function mergeOrder(order: string[], ids: string[]): string[] {
  const slots = order.reduce<number[]>((acc, id, index) => { if (ids.includes(id)) acc.push(index); return acc; }, []);
  const next = [...order];
  ids.forEach((id, k) => { const at = slots[k]; if (at !== undefined) next[at] = id; });
  return [...next, ...ids.filter(id => !order.includes(id))];
}

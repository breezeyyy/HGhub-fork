import { useSyncExternalStore } from "react";

/**
 * 检索结果来源列表（左侧树用）。
 *
 * 结果状态都活在 `PluginSearch` 里，但左侧树是它的兄弟节点（挂在桌面侧栏上），
 * 所以这里开一个极小的外部 store：搜索页 publish，树 subscribe。
 */
export interface SearchSourceNode {
  id: string;
  name: string;
  count: number;
  state: "ok" | "busy" | "error";
}

let snapshot: { nodes: SearchSourceNode[]; total: number } = { nodes: [], total: 0 };
const listeners = new Set<() => void>();

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function publishSearchSources(nodes: SearchSourceNode[], total: number) {
  snapshot = { nodes, total };
  for (const listener of listeners) listener();
}

export function useSearchSources() {
  return useSyncExternalStore(subscribe, () => snapshot, () => snapshot);
}

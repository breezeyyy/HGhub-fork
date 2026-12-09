import { useEffect, useRef, useState } from "react";
import type { Page } from "./protocol";
import { pluginError, type InstalledPlugin } from "./client";
import { usePluginRequests } from "./usePluginRequests";

/** Append by opaque ID; consumed cursors belong to one query, including under StrictMode. */
export function usePagedPlugin<T extends { id: string }>({ plugin, method, args = {}, limit = 40, enabled = true }: {
  plugin: InstalledPlugin; method: string; args?: Record<string, unknown>; limit?: number; enabled?: boolean;
}) {
  const request = usePluginRequests(), epoch = useRef(0), lock = useRef(false), consumed = useRef(new Set<string>());
  const current = useRef<Page<T> | null>(null), failed = useRef<string | undefined>(undefined), retried = useRef(false);
  const [page, setPage] = useState<Page<T> | null>(null), [busy, setBusy] = useState(false), [error, setError] = useState(""), [warning, setWarning] = useState("");
  const key = JSON.stringify([plugin.meta.id, plugin.revision, method, args, limit, enabled]);
  const load = async (cursor?: string, refresh = false) => {
    if (!enabled || lock.current || cursor !== undefined && consumed.current.has(cursor)) return;
    lock.current = true; const n = epoch.current;
    failed.current = cursor; setBusy(true); setError(""); setWarning("");
    try {
      const result = ['catalog.list', 'home.getSections', 'home.listSection'].includes(method)
        ? await request.read<Page<T>>(plugin, method, { ...args, cursor, limit }, refresh)
        : await request<Page<T>>("call", { id: plugin.meta.id, method, args: { ...args, cursor, limit } });
      if (n !== epoch.current) return;
      if (cursor === undefined) consumed.current.clear(); else consumed.current.add(cursor);
      const oldItems = cursor === undefined ? [] : current.current?.items || [], ids = new Set(oldItems.map(i => i.id));
      const items = [...oldItems, ...result.items.filter(item => { if (ids.has(item.id)) return false; ids.add(item.id); return true; })];
      const repeated = result.next !== undefined && result.next !== null && consumed.current.has(result.next);
      /* 翻页翻回来全是已有的条目：说明这个源的分页游标在空转（常见于「过滤后没有命中」的源）。
         以前只看游标是否重复，游标每次都变就永远停不下来，滚到底会一直请求。 */
      const stalled = cursor !== undefined && items.length === oldItems.length;
      if (repeated) setWarning("来源返回了重复分页游标，已停止继续加载。");
      else if (stalled) setWarning("来源没有返回新内容，已停止继续加载。");
      current.current = { ...result, items, next: repeated || stalled ? null : result.next }; setPage(current.current);
    } catch (e) {
      if (n !== epoch.current || (e as { code?: string }).code === "CANCELLED") return;
      /* 有些源会偶发吐一次「暫時不可用」类的上游错误，紧接着就好了。
         首屏失败先静默重试一次，别把红条挂在明明已经能播的卡片上面。 */
      if (!retried.current && cursor === undefined && !refresh) {
        retried.current = true;
        window.setTimeout(() => { if (n === epoch.current) void load(undefined, true); }, 900);
        return;
      }
      setError(pluginError(e));
    }
    finally { if (n === epoch.current) { lock.current = false; setBusy(false); } }
  };
  useEffect(() => {
    epoch.current++; lock.current = false; retried.current = false; consumed.current.clear(); current.current = null;
    setPage(null); setError(""); setWarning(""); setBusy(false);
    if (enabled) void load();
    return () => { epoch.current++; lock.current = false; request.cancelAll(); };
  }, [key, request]);
  return { page, busy, error, warning, refresh: () => load(undefined, true), retry: () => load(failed.current, true), more: () => load(current.current?.next || undefined) };
}

export function PageLoadMore({ next, busy, error, more, label = "加载更多", auto = true }: {
  next?: string | null; busy: boolean; error: string; more: () => void; label?: string; auto?: boolean;
}) {
  const sentinel = useRef<HTMLDivElement>(null), latest = useRef(more); latest.current = more;
  useEffect(() => {
    const node = sentinel.current;
    if (!auto || !node || !next || busy || error) return;
    const observer = new IntersectionObserver(entries => {
      if (entries.some(entry => entry.isIntersecting)) latest.current();
    }, { root: node.closest(".hpp-scroll, .refined-category-results"), rootMargin: "0px 0px 700px 0px" });
    observer.observe(node); return () => observer.disconnect();
  }, [next, busy, error, auto]);
  return <><div ref={sentinel} className="hpp-page-sentinel" aria-hidden="true"/><button className="hpp-more" disabled={busy || !next} onClick={more}>{busy ? "正在加载…" : next ? label : "没有更多内容"}</button></>;
}

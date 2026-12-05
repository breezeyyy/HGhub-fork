import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { pluginError, type InstalledPlugin } from "./client";
import type { Endpoint } from "./protocol";
import { usePluginRequests } from "./usePluginRequests";
import "./health.css";

type Probe = { id: string; url: string; ok: boolean; latencyMs: number; status?: number; error?: string };
type RowState = "pending" | "ok" | "warn" | "fail";

export interface Row {
  id: string;
  name: string;
  kind: "source" | "resolver";
  state: RowState;
  endpoints: number;
  best?: Probe & { label?: string };
  elapsed: number;
  error?: string;
  probeable: boolean;
}

/** 同时进行的探测数。插件请求本身有宿主的每插件配额，这里只控制界面并发，避免一次性打满。 */
const LIMIT = 3;
const STATE_LABEL: Record<RowState, string> = { pending: "检查中", ok: "正常", warn: "线路异常", fail: "不可用" };
const RANK: Record<RowState, number> = { fail: 0, warn: 1, pending: 2, ok: 3 };

function kindOf(p: InstalledPlugin): "source" | "resolver" {
  return p.meta.kind === "resolver" ? "resolver" : "source";
}

function baseRow(p: InstalledPlugin): Row {
  return { id: p.meta.id, name: p.meta.name, kind: kindOf(p), state: "pending", endpoints: 0, elapsed: 0, probeable: false };
}

export default function PluginHealth({ plugins, reload }: { plugins: InstalledPlugin[]; reload: () => Promise<void> }) {
  const request = usePluginRequests();
  const [rows, setRows] = useState<Row[]>([]);
  const [running, setRunning] = useState(false);
  const [error, setError] = useState("");
  const [checkedAt, setCheckedAt] = useState<number | null>(null);
  const alive = useRef(true);

  useEffect(() => {
    alive.current = true;
    return () => { alive.current = false; };
  }, []);

  const candidates = useMemo(() => plugins.filter(p => p.enabled), [plugins]);

  const check = useCallback(async (p: InstalledPlugin): Promise<Row> => {
    const base = baseRow(p);
    const started = performance.now();
    const elapsed = () => Math.round(performance.now() - started);
    if (p.status === "failed" || p.status === "incompatible") {
      return { ...base, state: "fail", error: p.error?.message || `插件状态：${p.status}`, elapsed: elapsed() };
    }
    if (!p.methods.includes("endpoints.list")) {
      return { ...base, state: "ok", elapsed: elapsed() };
    }
    try {
      const list = await request<Endpoint[]>("endpoint.list", { id: p.meta.id, refresh: false });
      const probes = await request<Probe[]>("endpoint.probe", { id: p.meta.id });
      const labels = new Map(list.map(e => [e.id, e.label || e.id]));
      const reachable = probes.filter(x => x.ok).sort((a, b) => a.latencyMs - b.latencyMs);
      const row: Row = { ...base, endpoints: list.length, probeable: true, elapsed: elapsed() };
      if (!list.length) return { ...row, state: "warn", error: "插件没有返回任何线路" };
      if (!reachable.length) return { ...row, state: "fail", error: probes[0]?.error || "全部线路不可达" };
      const best = reachable[0];
      return { ...row, state: "ok", best: { ...best, label: labels.get(best.id) || best.url } };
    } catch (e) {
      return { ...base, state: "fail", error: pluginError(e), elapsed: elapsed() };
    }
  }, [request]);

  const runAll = useCallback(async () => {
    setRunning(true); setError(""); setCheckedAt(null);
    const queue = [...candidates];
    setRows(queue.map(baseRow));
    const worker = async () => {
      for (;;) {
        const plugin = queue.shift();
        if (!plugin || !alive.current) return;
        const row = await check(plugin);
        if (!alive.current) return;
        setRows(prev => prev.map(r => (r.id === row.id ? row : r)));
      }
    };
    try {
      await Promise.all(Array.from({ length: Math.min(LIMIT, queue.length) }, worker));
      if (alive.current) setCheckedAt(Date.now());
    } catch (e) {
      if (alive.current) setError(pluginError(e));
    } finally {
      if (alive.current) setRunning(false);
    }
  }, [candidates, check]);

  const retry = useCallback(async (row: Row) => {
    setError("");
    setRows(prev => prev.map(r => (r.id === row.id ? { ...r, state: "pending", error: undefined } : r)));
    try {
      await request("retry", { id: row.id });
      await reload();
    } catch (e) {
      if (alive.current) setRows(prev => prev.map(r => (r.id === row.id ? { ...r, state: "fail", error: pluginError(e) } : r)));
      return;
    }
    const plugin = candidates.find(p => p.meta.id === row.id);
    if (!plugin || !alive.current) return;
    const next = await check(plugin);
    if (alive.current) setRows(prev => prev.map(r => (r.id === next.id ? next : r)));
  }, [candidates, check, reload, request]);

  const sorted = useMemo(() => [...rows].sort((a, b) => RANK[a.state] - RANK[b.state] || a.name.localeCompare(b.name)), [rows]);
  const counts = useMemo(() => ({
    ok: rows.filter(r => r.state === "ok").length,
    warn: rows.filter(r => r.state === "warn").length,
    fail: rows.filter(r => r.state === "fail").length,
    pending: rows.filter(r => r.state === "pending").length,
  }), [rows]);
  const broken = rows.filter(r => r.state === "fail" || r.state === "warn");

  if (!candidates.length) {
    return <div className="hpp-empty"><h2>没有启用的插件</h2><p>先安装并启用插件，才能运行健康检查。</p></div>;
  }

  return <section className="hpp-health">
    <header className="hpp-health-bar">
      <div>
        <h2>插件健康检查</h2>
        <p>逐个确认插件能否初始化，并探测各站点线路的延迟。检查只读，不会修改插件配置。</p>
      </div>
      <button className="primary" disabled={running} onClick={() => void runAll()}>{running ? "检查中…" : rows.length ? "重新检查" : "开始检查"}</button>
    </header>
    {error && <div className="hpp-error" role="alert">{error}</div>}
    {!!rows.length && <div className="hpp-health-summary" aria-live="polite">
      <span className="hpp-health-chip ok">正常 {counts.ok}</span>
      {counts.warn > 0 && <span className="hpp-health-chip warn">线路异常 {counts.warn}</span>}
      {counts.fail > 0 && <span className="hpp-health-chip fail">不可用 {counts.fail}</span>}
      {counts.pending > 0 && <span className="hpp-health-chip pending">待检查 {counts.pending}</span>}
      <small className="hpp-muted">{checkedAt ? `完成于 ${new Date(checkedAt).toLocaleTimeString()}` : `共 ${rows.length} 个启用插件`}</small>
      {!!broken.length && !running && <button className="hpp-health-retry-all" disabled={running} onClick={() => void Promise.all(broken.map(r => retry(r)))}>重试全部异常项</button>}
    </div>}
    {!!rows.length && <div className="hpp-health-table" role="table" aria-label="插件健康检查结果">
      <div className="hpp-health-row head" role="row">
        <span role="columnheader">插件</span><span role="columnheader">类型</span><span role="columnheader">状态</span>
        <span role="columnheader">线路</span><span role="columnheader">最快线路</span><span role="columnheader">耗时</span><span role="columnheader" />
      </div>
      {sorted.map(row => <div className={`hpp-health-row ${row.state}`} role="row" key={row.id}>
        <span className="hpp-health-name" role="cell"><b>{row.name}</b><small>{row.id}</small></span>
        <span role="cell">{row.kind === "resolver" ? "解析器" : "内容源"}</span>
        <span role="cell"><span className={`hpp-status ${row.state === "ok" ? "ready" : row.state === "fail" ? "failed" : ""}`}>{STATE_LABEL[row.state]}</span></span>
        <span role="cell">{row.probeable ? row.endpoints : "—"}</span>
        <span className="hpp-health-line" role="cell" title={row.error || row.best?.url}>{row.best ? `${row.best.label} · ${row.best.latencyMs} ms` : row.error || "—"}</span>
        <span role="cell">{row.state === "pending" ? "…" : `${row.elapsed} ms`}</span>
        <span role="cell">{row.state === "fail" && <button disabled={running} onClick={() => void retry(row)}>重试</button>}</span>
      </div>)}
    </div>}
  </section>;
}

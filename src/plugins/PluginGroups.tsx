import { useEffect, useRef, useState } from "react";
import type { InstalledPlugin } from "./client";
import type { PluginGroup } from "./HostContext";
import { ALL_CHIP, UNGROUPED, groupOf, newGroupId, orderedChipIds } from "./groups";
import { useChipReorder } from "./useChipReorder";
import "./groups.css";

interface Props {
  plugins: InstalledPlugin[];
  groups: PluginGroup[];
  onChange: (groups: PluginGroup[]) => void;
  active: string | null;
  onActive: (id: string | null) => void;
  onBatch: (ids: string[], enabled: boolean) => void;
  onExport: (ids: string[], name: string) => void;
  chipOrder: string[];
  onChipOrder: (ids: string[]) => void;
  busy: boolean;
}

export default function PluginGroups({ plugins, groups, onChange, active, onActive, onBatch, onExport, chipOrder, onChipOrder, busy }: Props) {
  const [creating, setCreating] = useState(false);
  const [renaming, setRenaming] = useState<string | null>(null);
  const [draft, setDraft] = useState("");
  const input = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (active && active !== UNGROUPED && !groups.some(g => g.id === active)) onActive(null);
  }, [groups, active, onActive]);

  useEffect(() => { if (creating || renaming) input.current?.focus(); }, [creating, renaming]);

  const reorder = useChipReorder(onChipOrder);
  const count = (group: PluginGroup) => plugins.filter(p => group.pluginIds.includes(p.meta.id)).length;
  const ungrouped = plugins.filter(p => !groupOf(groups, p.meta.id)).length;
  const current = active && active !== UNGROUPED ? groups.find(g => g.id === active) : undefined;

  const submit = () => {
    const name = draft.trim();
    if (renaming) {
      if (name) onChange(groups.map(g => (g.id === renaming ? { ...g, name } : g)));
      setRenaming(null);
    } else if (creating && name) {
      const group = { id: newGroupId(), name, pluginIds: [] as string[] };
      onChange([...groups, group]);
      onActive(group.id);
      setCreating(false);
    }
    setDraft("");
    if (!name) { setCreating(false); setRenaming(null); }
  };

  const remove = (group: PluginGroup) => {
    if (!window.confirm(`删除分组「${group.name}」？组内 ${count(group)} 个插件不会被卸载，只会变成未分组。`)) return;
    onChange(groups.filter(g => g.id !== group.id));
    if (active === group.id) onActive(null);
  };

  const editor = (value: string, onCancel: () => void) => (
    <input
      ref={input}
      className="hpp-group-input"
      value={draft || value}
      placeholder="分组名称"
      maxLength={24}
      onChange={e => setDraft(e.target.value)}
      onKeyDown={e => {
        if (e.key === "Enter") submit();
        if (e.key === "Escape") { setDraft(""); setCreating(false); setRenaming(null); onCancel(); }
      }}
      onBlur={submit}
    />
  );

  return <section className="hpp-groups" aria-label="插件分组">
    <div className="hpp-group-chips">
      {orderedChipIds(chipOrder, groups).map(id => {
        if (id === ALL_CHIP) return <button key={id} {...reorder.chipProps(id)} aria-pressed={active === null} onClick={() => { if (!reorder.wasDragged()) onActive(null); }}>全部 <small>{plugins.length}</small></button>;
        if (id === UNGROUPED) return <button key={id} {...reorder.chipProps(id)} aria-pressed={active === UNGROUPED} onClick={() => { if (!reorder.wasDragged()) onActive(UNGROUPED); }}>未分组 <small>{ungrouped}</small></button>;
        const group = groups.find(g => g.id === id);
        if (!group) return null;
        return renaming === group.id
          ? <span className="hpp-group-chip editing" key={id}>{editor(group.name, () => setRenaming(null))}</span>
          : <button key={id} {...reorder.chipProps(id)} aria-pressed={active === group.id} onClick={() => { if (!reorder.wasDragged()) onActive(group.id); }}>{group.name} <small>{count(group)}</small></button>;
      })}
      {creating
        ? <span className="hpp-group-chip editing">{editor("", () => setCreating(false))}</span>
        : <button className="hpp-group-add" onClick={() => { setCreating(true); setDraft(""); }}>+ 新建分组</button>}
      {groups.length > 1 && <small className="hpp-group-hint">长按分组可排序</small>}
    </div>
    {current && <div className="hpp-group-actions">
      <span className="hpp-group-actions-name">{current.name}</span>
      <small>{count(current)} 个插件</small>
      <div className="hpp-group-actions-buttons">
        <button disabled={busy || !count(current)} onClick={() => onBatch(current.pluginIds, true)}>整组启用</button>
        <button disabled={busy || !count(current)} onClick={() => onBatch(current.pluginIds, false)}>整组停用</button>
        <button disabled={busy} onClick={() => { setRenaming(current.id); setDraft(current.name); }}>重命名</button>
        <button disabled={busy || !count(current)} onClick={() => onExport(current.pluginIds, current.name)}>导出分组</button>
        <button className="danger" disabled={busy} onClick={() => remove(current)}>删除分组</button>
      </div>
    </div>}
  </section>;
}

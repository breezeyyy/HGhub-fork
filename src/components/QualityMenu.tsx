import { useState } from "react";

export interface QualityOption { key: string; label: string; hint?: string; tag?: string; disabled?: boolean }
export interface LineOption { id: string; label: string; tag?: string; disabled?: boolean }

/**
 * B 站式画质面板：默认画质页，顶部一行「主线 ›」进线路页，返回箭头回画质页。
 * 只有一档 / 一条线路时仍把当前项列出来，用禁用态 + 标签区分「看得到但切不了」。
 */
export default function QualityMenu({ qualities, currentQuality, onQuality, lines, currentLine, onLine, note }: {
  qualities: QualityOption[]; currentQuality: string; onQuality: (key: string) => void;
  lines: LineOption[]; currentLine: string; onLine: (id: string) => void;
  note?: string;
}) {
  const [view, setView] = useState<"quality" | "lines">("quality");
  const line = lines.find(l => l.id === currentLine);

  if (view === "lines") return <div className="hg-quality-menu">
    <button className="hg-quality-back" onClick={() => setView("quality")}><span aria-hidden="true">‹</span> 主线</button>
    <div className="hg-quality-list">
      {lines.map(l => <button key={l.id} className={`hg-quality-item ${l.id === currentLine ? "is-current" : ""}`}
        disabled={l.disabled || l.id === currentLine} aria-pressed={l.id === currentLine}
        onClick={() => { onLine(l.id); setView("quality"); }}>
        <span>{l.label}</span>{l.tag && <em>{l.tag}</em>}
      </button>)}
    </div>
  </div>;

  return <div className="hg-quality-menu">
    <button className={`hg-quality-line-entry ${lines.length <= 1 ? "is-single" : ""}`}
      disabled={lines.length <= 1} onClick={() => setView("lines")}>
      <span>{line?.label || "主线"}</span><span className="hg-quality-arrow" aria-hidden="true">›</span>
    </button>
    {note && <p className="hg-quality-note">{note}</p>}
    <div className="hg-quality-list">
      {qualities.map(q => <button key={q.key}
        className={`hg-quality-item ${q.key === currentQuality ? "is-current" : ""} ${q.disabled ? "is-disabled" : ""}`}
        disabled={q.disabled || q.key === currentQuality} aria-pressed={q.key === currentQuality}
        onClick={() => onQuality(q.key)}>
        <span>{q.label}{q.hint && <small>{q.hint}</small>}</span>{q.tag && <em>{q.tag}</em>}
      </button>)}
    </div>
  </div>;
}

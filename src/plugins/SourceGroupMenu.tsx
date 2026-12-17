import { useRef, useState } from "react";
import { createPortal } from "react-dom";
import { CARD_RATIOS, CARD_RATIO_LABEL, type CardRatio, type PluginGroup } from "./HostContext";
import { ALL_CHIP, UNGROUPED, groupOf, orderedChipIds } from "./groups";

type SubKind = "group" | "ratio";

/**
 * 片源右键菜单：一级是「分组」「卡片比例」「插件管理」，前两项悬停展开二级列表。
 * 以前右键直接铺一长串分组，源一多就分不清是在改分组还是别的操作。
 */
export function SourceGroupMenu({ menu, groups, chipOrder, cardRatio, cardRatioBySource, onClose, assign, setRatio, onManage }: {
  menu: { id: string; name: string; x: number; y: number };
  groups: PluginGroup[]; chipOrder: string[];
  /** 全局卡片比例，用于「跟随全局」的说明文案。 */
  cardRatio: CardRatio;
  cardRatioBySource: Record<string, CardRatio | "auto">;
  onClose: () => void;
  /** 归入分组：null 表示未分组。 */
  assign: (groupId: string | null) => void;
  /** 卡片比例：auto 表示跟随全局。 */
  setRatio: (ratio: CardRatio | "auto") => void;
  onManage: () => void;
}) {
  const [sub, setSub] = useState<{ kind: SubKind; x: number; y: number } | null>(null);
  const groupRef = useRef<HTMLButtonElement>(null), ratioRef = useRef<HTMLButtonElement>(null), menuRef = useRef<HTMLDivElement>(null), hideTimer = useRef(0);
  const ids = orderedChipIds(chipOrder, groups).filter(id => id !== ALL_CHIP);
  const currentGroup = groupOf(groups, menu.id)?.id || UNGROUPED;
  const currentRatio = cardRatioBySource[menu.id] || "auto";

  const cancelHide = () => { if (hideTimer.current) { window.clearTimeout(hideTimer.current); hideTimer.current = 0; } };
  const showSub = (kind: SubKind) => {
    cancelHide();
    const rect = (kind === "group" ? groupRef : ratioRef).current?.getBoundingClientRect();
    if (!rect) return;
    /* 二级菜单贴着一级菜单的右边缘，而不是按钮文字边缘，避免压住菜单的圆角/内边距 */
    const right = menuRef.current?.getBoundingClientRect().right ?? rect.right;
    setSub({
      kind,
      x: Math.max(8, Math.min(right + 4, window.innerWidth - 232)),
      y: Math.max(8, Math.min(rect.top, window.innerHeight - 260)),
    });
  };
  const hideSoon = () => {
    cancelHide();
    hideTimer.current = window.setTimeout(() => setSub(null), 140);
  };
  const toggle = (kind: SubKind) => { cancelHide(); if (sub?.kind === kind) setSub(null); else showSub(kind); };

  /* 用 portal 挂到 body：侧栏现在带 backdrop-filter，fixed 元素会被困在侧栏的包含块里，
     菜单就会按侧栏坐标定位，离鼠标十万八千里。 */
  return createPortal(<>
    <div className="source-menu-backdrop" onClick={onClose} onContextMenu={e => { e.preventDefault(); onClose(); }} />
    <div ref={menuRef} className="source-menu" role="menu" aria-label={`${menu.name} 操作`}
      style={{ left: Math.max(8, Math.min(menu.x, window.innerWidth - 220)), top: Math.max(8, Math.min(menu.y, window.innerHeight - 170)) }}
      onMouseLeave={hideSoon}>
      <p>{menu.name}</p>
      {/* 二级列表只跟着自己那一项：鼠标移到别的项上要收起，别一直挂在旁边 */}
      <button ref={groupRef} role="menuitem" aria-haspopup="menu" aria-expanded={sub?.kind === "group"}
        onMouseEnter={() => showSub("group")} onMouseLeave={hideSoon} onFocus={() => showSub("group")}
        onClick={() => toggle("group")}>
        分组<span className="source-menu-caret">›</span>
      </button>
      <button ref={ratioRef} role="menuitem" aria-haspopup="menu" aria-expanded={sub?.kind === "ratio"}
        onMouseEnter={() => showSub("ratio")} onMouseLeave={hideSoon} onFocus={() => showSub("ratio")}
        onClick={() => toggle("ratio")}>
        卡片比例<span className="source-menu-caret">›</span>
      </button>
      <button role="menuitem" onClick={() => { onClose(); onManage(); }}>插件管理</button>
    </div>
    {sub?.kind === "group" && <div className="source-menu source-menu-sub" role="menu" aria-label="选择分组"
      style={{ left: sub.x, top: sub.y }} onMouseEnter={cancelHide} onMouseLeave={hideSoon}>
      {ids.map(id => {
        const name = id === UNGROUPED ? "未分组" : groups.find(g => g.id === id)?.name;
        if (!name) return null;
        return <button key={id} role="menuitemradio" aria-checked={currentGroup === id}
          onClick={() => { onClose(); assign(id === UNGROUPED ? null : id); }}>{name}</button>;
      })}
    </div>}
    {sub?.kind === "ratio" && <div className="source-menu source-menu-sub" role="menu" aria-label="选择卡片比例"
      style={{ left: sub.x, top: sub.y }} onMouseEnter={cancelHide} onMouseLeave={hideSoon}>
      <button role="menuitemradio" aria-checked={currentRatio === "auto"}
        onClick={() => { onClose(); setRatio("auto"); }}>跟随全局（{CARD_RATIO_LABEL[cardRatio]}）</button>
      {CARD_RATIOS.map(ratio => <button key={ratio} role="menuitemradio" aria-checked={currentRatio === ratio}
        onClick={() => { onClose(); setRatio(ratio); }}>{CARD_RATIO_LABEL[ratio]}</button>)}
    </div>}
  </>, document.body);
}

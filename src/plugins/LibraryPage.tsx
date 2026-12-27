import Dropdown from "../components/Dropdown";
import { useTabPanel } from "./useTabPanel";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useDragAutoScroll } from "./useDragAutoScroll";
import { BrowseFrame, EmptySources, Notice, type OpenMedia } from "./BrowsePages";
import { useHost, libraryKey, type LibraryEntry } from "./HostContext";
import { onPluginAuthFailure, onPluginAuthSuccess, pluginCommand, pluginError, type InstalledPlugin } from "./client";
import { invoke } from "@tauri-apps/api/core";
import { usePluginRequests } from "./usePluginRequests";
import { cardDurationKey } from "./cardDurations";
import { DurationBadge, durationForCard, FavoriteMark, isMultiCard, mayPreview, titleChars, useAssetUrls } from "./MediaCards";
import { cardRoute } from "./cardRoute";
import { useStore } from "../store";
import CardPreview from "./CardPreview";
import { STOP_PREVIEW_ITEM, type PreviewIdentity } from "./previewBus";
import { captureCoverForItem, coverFileToDataUrl } from "./coverImage";
import type { UserProfile } from "./protocol";
import type { MediaItem } from "./protocol";
import CloudLibrary from "./CloudLibrary";
import { isMobile } from "../environment";
import { pendingUpdates } from "./updateClient";
import { ICpu, IChevR, IChevronDown, ICheck, IClose, ISettings, IStar, IHist, IUser } from "../icons";
import { fmtTime } from "../format";

/** 标题 → 几个可能命中的搜索词。
 *  站点搜索是整串匹配的，带空格/标点就搜不到，所以按分隔符切成几段，
 *  整串、首段、相邻两段拼起来、后面几段分别试，哪个先命中用哪个。 */
function coverQueries(raw: string): string[] {
  const title = raw.replace(/\s+/g, " ").trim();
  if (!title) return [];
  const parts = title.split(/[\s·|｜—–\-\/、,，。.!！?？:：；;（）()\[\]【】"“”'‘’]+/).filter(p => p.length >= 2);
  const out: string[] = [];
  const push = (value?: string) => {
    const q = (value || "").trim();
    if (q.length >= 2 && !out.includes(q)) out.push(q);
  };
  push(title.slice(0, 20));
  push(parts[0]?.slice(0, 12));
  push(parts[0]?.slice(0, 8));
  if (parts[0] && parts[1]) push((parts[0] + parts[1]).slice(0, 16));
  for (const part of parts.slice(1, 4)) push(part.slice(0, 12));
  push(parts[0]?.slice(0, 6));
  for (const part of parts.slice(1, 4)) push(part.slice(0, 8));
  return out.slice(0, 8);
}

/** 封面补全的失败记录：同一个条目 30 分钟内不重复请求（按会话保存，重启后清空）。 */
function readCoverAttempts(): Record<string, number> {
  try { return JSON.parse(sessionStorage.getItem("hpp.coverBackfill") || "{}"); } catch { return {}; }
}
function writeCoverAttempts(map: Record<string, number>) {
  try { sessionStorage.setItem("hpp.coverBackfill", JSON.stringify(map)); } catch { /* 忽略配额错误 */ }
}

export default function LibraryPage({ open, manage, settings }: { open: OpenMedia; manage: (id?: string) => void; settings: () => void }) {
  const host = useHost(), request = usePluginRequests(), app = useStore(), [kind, setKind] = useState<"favorite" | "cloud" | "history">("favorite");
  const showCloudLibrary = host.prefs.showCloudLibrary;
  const activeKind = showCloudLibrary || kind !== "cloud" ? kind : "favorite";
  const [trackingOnly, setTrackingOnly] = useState(false);
  const [source, setSource] = useState("");
  const [sourceSheet, setSourceSheet] = useState(false);
  const [libraryTabsHidden, setLibraryTabsHidden] = useState(false);
  const [controlStuck, setControlStuck] = useState(false);
  const controlBarRef = useRef<HTMLDivElement | null>(null);
  const [filter,setFilter]=useState("");
  const [selecting, setSelecting] = useState(false), [selected, setSelected] = useState<string[]>([]);
  const [error, setError] = useState(""), [busy, setBusy] = useState(false), [notice, setNotice] = useState("");
  /* 右键 / 长按菜单提到页面级：同一时间只存在一个，右键别的卡片会直接换过去 */
  const [menu, setMenu] = useState<{ entry: LibraryEntry; x: number; y: number; src: string } | null>(null);
  const [confirming, setConfirming] = useState<LibraryEntry | null>(null);
  const coverInput = useRef<HTMLInputElement | null>(null), coverTarget = useRef<LibraryEntry | null>(null);
  useEffect(() => {
    if (!menu) return;
    const close = () => setMenu(null);
    window.addEventListener("pointerdown", close);
    window.addEventListener("scroll", close, true);
    window.addEventListener("resize", close);
    const key = (e: KeyboardEvent) => { if (e.key === "Escape") close(); };
    window.addEventListener("keydown", key);
    return () => { window.removeEventListener("pointerdown", close); window.removeEventListener("scroll", close, true); window.removeEventListener("resize", close); window.removeEventListener("keydown", key); };
  }, [menu]);
  /* 片库页 keep-alive：进详情页 / 切页签时它只是被 hidden，不会卸载。
     菜单挂在 body 上，不跟着隐藏，所以路由变化时必须主动收掉。 */
  useEffect(() => { setMenu(null); setSourceSheet(false); }, [app.tab, app.stack.length]);
  const saveCover = async (entry: LibraryEntry, src: string) => {
    if (!src) { setError("这张卡片还没有封面可保存"); return; }
    try {
      const response = await fetch(src);
      const buffer = new Uint8Array(await response.arrayBuffer());
      let binary = "";
      for (let i = 0; i < buffer.length; i += 0x8000) binary += String.fromCharCode(...buffer.subarray(i, i + 0x8000));
      const name = (entry.item.title || "封面").replace(/[\\/:*?"<>|]/g, "_").slice(0, 40);
      const saved = await invoke<boolean>("save_binary_file", { suggestedName: `${name}.jpg`, dataBase64: btoa(binary), filterName: "图片", filterExts: ["jpg"] });
      if (saved) setNotice("封面已保存");
    } catch { setError("保存封面失败"); }
  };
  /* 选本地图片做封面：统一到与自动抓取相同的尺寸和质量，旧图也会按新规格重建。 */
  const pickCover = (file: File) => {
    const target = coverTarget.current;
    if (!target) return;
    void coverFileToDataUrl(file)
      .then(data => host.put(target.pluginId, target.item, { customCover: data }))
      .then(() => setNotice("封面已更新，同步后其它设备也会生效"))
      .catch(() => setError("这张图片无法读取"));
  };
  const favoriteOrder = host.prefs.favoriteOrder;
  const orderIndex = new Map(favoriteOrder.map((key, index) => [key, index]));
  /* 收藏默认按收藏时间倒序；用户手动拖过顺序后优先按手动顺序，
     不在手动顺序里的（新收藏）按收藏时间排在最前面。 */
  const favoriteRank = (a: LibraryEntry, b: LibraryEntry) => {
    const ia = orderIndex.get(libraryKey(a.pluginId, a.mediaId)), ib = orderIndex.get(libraryKey(b.pluginId, b.mediaId));
    if (ia !== undefined && ib !== undefined) return ia - ib;
    if (ia !== undefined) return 1;
    if (ib !== undefined) return -1;
    return (b.favoritedAt ?? b.updatedAt) - (a.favoritedAt ?? a.updatedAt);
  };
  const favoriteSources = [...new Set(host.library.filter(entry => entry.favorite).map(entry => entry.pluginId))].map(id => ({
    id,
    name: host.sources.find(plugin => plugin.meta.id === id)?.meta.name || host.plugins.find(plugin => plugin.meta.id === id)?.meta.name || `${id}（来源已移除）`,
    count: host.library.filter(entry => entry.favorite && entry.pluginId === id).length,
  })).sort((a, b) => a.name.localeCompare(b.name, "zh-CN"));
  const favoriteTotal = favoriteSources.reduce((sum, option) => sum + option.count, 0);
  const selectedSourceName = favoriteSources.find(option => option.id === source)?.name || "全部视频源";
  useEffect(() => {
    if (source && !favoriteSources.some(option => option.id === source)) setSource("");
  }, [source, favoriteSources]);
  useEffect(() => {
    if (activeKind !== "favorite" || favoriteSources.length <= 1) setSourceSheet(false);
  }, [activeKind, favoriteSources.length]);
  useEffect(() => {
    if (!showCloudLibrary && kind === "cloud") setKind("favorite");
  }, [showCloudLibrary, kind]);
  /* 被「显示成人内容」隐藏的条目也不该算进分栏计数/来源计数，否则标签上写着有、点进去是空的 */
  const allowedLibrary = host.library.filter(e => host.prefs.mature || !host.plugins.find(p => p.meta.id === e.pluginId)?.meta.mature);
  const filtered = filter.trim() || (activeKind === "favorite" && source);
  const visible = allowedLibrary.filter(e => activeKind === "history" ? !!e.lastProgress : trackingOnly ? e.tracking : e.favorite)
    .filter(e => activeKind !== "favorite" || !source || e.pluginId === source)
    .filter(e=>e.item.title.toLocaleLowerCase().includes(filter.trim().toLocaleLowerCase()))
    .sort((a, b) => activeKind === "history" ? (b.lastProgress?.at || 0) - (a.lastProgress?.at || 0) : favoriteRank(a, b));

  /* ── 收藏页：长按拖动排序（电脑端 + 手机端）────────────────────────
     长按拎起卡片：原位置变成占位槽，指针/手指下跟一张放大/略倾斜的幽灵卡片；
     拖到别的卡片上时两张卡实时交换位置（FLIP 滑动），松手后幽灵吸附回槽并落盘
     hpp.preferences.favoriteOrder。靠近滚动区上下边缘会自动滚动。
     手机端：长按后不移动直接松手 = 原来的长按菜单；移动了 = 排序。 */
  const canDragFavorites = activeKind === "favorite" && !trackingOnly && !selecting;
  const gridRef = useRef<HTMLElement | null>(null);
  const [dragKey, setDragKey] = useState<string | null>(null), [dragOrder, setDragOrder] = useState<string[] | null>(null);
  const dragKeyRef = useRef<string | null>(null), dragOrderRef = useRef<string[] | null>(null);
  const dragActiveRef = useRef(false), dragPointRef = useRef<{ x: number; y: number } | null>(null);
  const ghostRef = useRef<HTMLElement | null>(null), ghostLayerRef = useRef<HTMLElement | null>(null), dragOffset = useRef({ x: 0, y: 0 }), dragLast = useRef({ x: 0, t: 0, rot: 0 });
  const suppressClickUntil = useRef(0), flipFrom = useRef<Map<string, { left: number; top: number; width: number; height: number }> | null>(null);
  const updateDropRef = useRef<(x: number, y: number) => void>(() => {});
  const autoScroll = useDragAutoScroll(dragActiveRef, dragPointRef, () => {
    const point = dragPointRef.current;
    if (point) updateDropRef.current(point.x, point.y);
  });
  const visibleKeys = visible.map(entry => libraryKey(entry.pluginId, entry.mediaId));
  const visibleKeysRef = useRef(visibleKeys); visibleKeysRef.current = visibleKeys;
  const visibleByKey = new Map(visible.map(entry => [libraryKey(entry.pluginId, entry.mediaId), entry]));
  /* 拖动中按交换后的预览顺序渲染；没在拖时就是 visible 本身 */
  const shown = dragOrder ? dragOrder.map(key => visibleByKey.get(key)).filter((entry): entry is LibraryEntry => !!entry) : visible;
  /* 卡片在网格里的布局位置：offsetLeft/Top 相对同一个 offsetParent（.hpp-page），
     不含 FLIP 动画的 transform；再用网格自身的视口矩形换算，滚动后也准。 */
  const cardSlot = (el: HTMLElement) => {
    const grid = gridRef.current;
    const gridRect = grid?.getBoundingClientRect();
    return {
      left: (gridRect?.left || 0) + el.offsetLeft - (grid?.offsetLeft || 0),
      top: (gridRect?.top || 0) + el.offsetTop - (grid?.offsetTop || 0),
      width: el.offsetWidth, height: el.offsetHeight,
    };
  };
  const cardElements = () => Array.from(gridRef.current?.querySelectorAll<HTMLElement>(":scope > [data-lib-key]") || []);
  useLayoutEffect(() => {
    const before = flipFrom.current;
    if (!before) return;
    flipFrom.current = null;
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    for (const el of cardElements()) {
      const key = el.dataset.libKey;
      const previous = key ? before.get(key) : undefined;
      if (!key || !previous) continue;
      const next = cardSlot(el);
      const dx = previous.left - next.left, dy = previous.top - next.top;
      if (Math.abs(dx) < 1 && Math.abs(dy) < 1) continue;
      el.animate([{ transform: `translate(${dx}px, ${dy}px)` }, { transform: "none" }], { duration: 240, easing: "cubic-bezier(.2,.8,.2,1)" });
    }
  }, [dragOrder]);
  useEffect(() => {
    const block = (e: MouseEvent) => {
      if (Date.now() >= suppressClickUntil.current) return;
      e.stopPropagation(); e.preventDefault();
    };
    window.addEventListener("click", block, true);
    return () => window.removeEventListener("click", block, true);
  }, []);
  const moveGhost = (x: number, y: number) => {
    const ghost = ghostRef.current;
    if (!ghost) return;
    const now = performance.now(), last = dragLast.current;
    const speed = (x - last.x) / Math.max(16, now - last.t);
    const target = Math.max(-3.5, Math.min(3.5, speed * 8));
    const rot = last.rot + (target - last.rot) * 0.4;
    dragLast.current = { x, t: now, rot };
    ghost.style.transform = `translate3d(${x - dragOffset.current.x}px, ${y - dragOffset.current.y}px, 0) scale(1.04) rotate(${rot.toFixed(2)}deg)`;
  };
  const beginDrag = (card: HTMLElement, key: string, startX: number, startY: number) => {
    const keys = visibleKeysRef.current;
    if (!keys.includes(key)) return;
    const rect = card.getBoundingClientRect();
    const ghost = card.cloneNode(true) as HTMLElement;
    ghost.removeAttribute("data-lib-key");
    ghost.removeAttribute("style");
    ghost.classList.add("hg-lib-drag-ghost");
    ghost.setAttribute("aria-hidden", "true");
    ghost.style.width = `${rect.width}px`;
    ghost.style.height = `${rect.height}px`;
    ghost.style.transform = `translate3d(${rect.left}px, ${rect.top}px, 0) scale(1.04) rotate(0deg)`;
    /* 幽灵卡片要沿用页面的作用域样式（.hpp-page/.refined-page 下的按钮、卡片规则），
       所以挂到一个带同样 class 的透明覆盖层里，而不是直接挂 body */
    const layer = document.createElement("div");
    layer.className = "hpp-page hpp-library-page refined-page hg-lib-drag-layer";
    layer.style.cssText = "position:fixed;inset:0;background:transparent;pointer-events:none;z-index:9998;";
    layer.appendChild(ghost);
    document.body.appendChild(layer);
    ghostLayerRef.current = layer;
    ghostRef.current = ghost;
    dragOffset.current = { x: startX - rect.left, y: startY - rect.top };
    dragLast.current = { x: startX, t: performance.now(), rot: 0 };
    dragPointRef.current = { x: startX, y: startY };
    dragKeyRef.current = key; dragOrderRef.current = keys;
    dragActiveRef.current = true;
    suppressClickUntil.current = Number.POSITIVE_INFINITY;
    document.body.style.cursor = "grabbing";
    setDragKey(key); setDragOrder(keys);
    autoScroll.start(card.closest<HTMLElement>(".hpp-scroll") || gridRef.current);
  };
  const updateDrop = (x: number, y: number) => {
    const key = dragKeyRef.current, order = dragOrderRef.current;
    if (!key || !order) return;
    const cards = cardElements();
    let target: string | null = null;
    for (const el of cards) {
      const other = el.dataset.libKey;
      if (!other || other === key) continue;
      const slot = cardSlot(el);
      if (x >= slot.left && x <= slot.left + slot.width && y >= slot.top && y <= slot.top + slot.height) { target = other; break; }
    }
    if (!target) return;
    const from = order.indexOf(key), to = order.indexOf(target);
    if (from < 0 || to < 0 || from === to) return;
    const next = [...order];
    next[from] = target; next[to] = key;
    const rects = new Map<string, { left: number; top: number; width: number; height: number }>();
    for (const el of cards) { const k = el.dataset.libKey; if (k) rects.set(k, cardSlot(el)); }
    flipFrom.current = rects;
    dragOrderRef.current = next;
    setDragOrder(next);
  };
  updateDropRef.current = updateDrop;
  const mobileTouchBlock = useRef<((e: TouchEvent) => void) | null>(null);
  const finishDrag = (commit: boolean) => {
    const key = dragKeyRef.current, order = dragOrderRef.current, ghost = ghostRef.current, layer = ghostLayerRef.current;
    ghostRef.current = null; ghostLayerRef.current = null;
    if (mobileTouchBlock.current) {
      document.removeEventListener("touchmove", mobileTouchBlock.current, { capture: true } as EventListenerOptions);
      mobileTouchBlock.current = null;
    }
    const dropGhost = () => { layer?.remove(); ghost?.remove(); };
    autoScroll.stop();
    dragActiveRef.current = false; dragPointRef.current = null;
    /* 长按松手直接开菜单时父级已经推后了拦截窗口，这里不要把它缩短 */
    suppressClickUntil.current = suppressClickUntil.current === Number.POSITIVE_INFINITY
      ? Date.now() + 250
      : Math.max(suppressClickUntil.current, Date.now() + 250);
    document.body.style.cursor = "";
    const clear = () => {
      if (dragKeyRef.current !== key) return; // 已经在拖下一张了
      dragKeyRef.current = null; dragOrderRef.current = null;
      setDragKey(null); setDragOrder(null);
    };
    if (!commit || !key || !order) {
      if (ghost) { ghost.style.transition = "opacity .14s ease"; ghost.style.opacity = "0"; window.setTimeout(dropGhost, 160); }
      else dropGhost();
      clear();
      return;
    }
    /* 写回完整收藏顺序：只替换可见槽位，筛选/只看追更时其它收藏的相对位置不动 */
    if (order.join("|") !== visibleKeysRef.current.join("|")) {
      const all = host.library.filter(e => e.favorite).sort(favoriteRank).map(e => libraryKey(e.pluginId, e.mediaId));
      const visibleSet = new Set(order);
      const slots: number[] = [];
      all.forEach((item, index) => { if (visibleSet.has(item)) slots.push(index); });
      if (slots.length === order.length) {
        const merged = [...all];
        slots.forEach((slot, index) => { merged[slot] = order[index]; });
        host.setPrefs({ favoriteOrder: merged });
      }
    }
    /* 幽灵卡片滑回占位槽，落稳后再把占位槽恢复成真实卡片 */
    const placeholder = gridRef.current?.querySelector<HTMLElement>(`[data-lib-key="${CSS.escape(key)}"]`);
    if (ghost && placeholder) {
      const slot = cardSlot(placeholder);
      ghost.style.transition = "transform .22s cubic-bezier(.2,.8,.2,1)";
      ghost.style.transform = `translate3d(${slot.left}px, ${slot.top}px, 0) scale(1) rotate(0deg)`;
      /* 幽灵卡保持不透明直到吸附结束：旧写法让它先淡出、占位槽晚一帧才恢复，
         中间会出现卡片瞬间消失再出现的闪烁。同一帧内移除幽灵并恢复占位槽。 */
      window.setTimeout(() => { dropGhost(); placeholder.classList.remove("is-placeholder"); clear(); }, 230);
    } else {
      dropGhost();
      clear();
    }
  };
  /* 手机端：由卡片长按（480ms）触发拎起，这里挂窗口监听跟随手指；松手时根据是否移动决定落盘还是取消 */
  const startMobileDrag = (card: HTMLElement, key: string, startX: number, startY: number) => {
    if (!canDragFavorites || dragKeyRef.current) return;
    beginDrag(card, key, startX, startY);
    let moved = false;
    /* 拎起后阻止页面跟着手指滚动；不拦截的话 touchmove 会被浏览器拿去滚列表 */
    const block = (ev: TouchEvent) => { if (ev.cancelable) ev.preventDefault(); };
    mobileTouchBlock.current = block;
    document.addEventListener("touchmove", block, { passive: false, capture: true });
    const detach = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", cancel);
    };
    const move = (ev: PointerEvent) => {
      if (Math.hypot(ev.clientX - startX, ev.clientY - startY) > 6) moved = true;
      ev.preventDefault();
      dragPointRef.current = { x: ev.clientX, y: ev.clientY };
      moveGhost(ev.clientX, ev.clientY);
      updateDropRef.current(ev.clientX, ev.clientY);
    };
    const up = () => { detach(); finishDrag(moved); };
    const cancel = () => { detach(); finishDrag(false); };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
    window.addEventListener("pointercancel", cancel);
  };
  const onGridPointerDown = (e: React.PointerEvent) => {
    if (!canDragFavorites || e.button !== 0 || isMobile) return;
    const card = (e.target as HTMLElement).closest<HTMLElement>("[data-lib-key]");
    if (!card || !gridRef.current) return;
    const key = card.dataset.libKey!;
    const startX = e.clientX, startY = e.clientY;
    let active = false, cancelled = false;
    const timer = window.setTimeout(() => {
      if (cancelled) return;
      active = true;
      beginDrag(card, key, startX, startY);
    }, 320);
    const detach = () => {
      cancelled = true;
      window.clearTimeout(timer);
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", cancel);
      window.removeEventListener("blur", cancel);
      window.removeEventListener("keydown", onKey, true);
    };
    const move = (ev: PointerEvent) => {
      if (!active) {
        if (Math.hypot(ev.clientX - startX, ev.clientY - startY) > 8) detach();
        return;
      }
      ev.preventDefault();
      dragPointRef.current = { x: ev.clientX, y: ev.clientY };
      moveGhost(ev.clientX, ev.clientY);
      updateDropRef.current(ev.clientX, ev.clientY);
    };
    const up = () => { detach(); if (active) finishDrag(true); };
    const cancel = () => { detach(); if (active) finishDrag(false); };
    const onKey = (ev: KeyboardEvent) => { if (ev.key === "Escape") { ev.preventDefault(); ev.stopPropagation(); cancel(); } };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
    window.addEventListener("pointercancel", cancel);
    window.addEventListener("blur", cancel);
    window.addEventListener("keydown", onKey, true);
  };
  useEffect(() => { setSelecting(false); setSelected([]); }, [activeKind]);
  /* 老条目的封面补全：以前详情页写回 library.put 时用的是 media.getDetail 的结果，
     而 avtoday / 51吃瓜 这类插件的 getDetail 根本不返回封面，就把列表里本来有的封面覆盖没了。
     新写入已经会保留旧值（Rust 侧合并）；这里给已经丢掉的补回来 ——
     这些源只有列表/搜索结果里才带封面，所以按标题搜、按 id 对上再取封面。

     收藏和历史用的是同一套卡片，所以这里按「所有缺封面的条目」处理，不区分收藏/历史。
     失败记录写在 sessionStorage（30 分钟内不重试），避免每次进页面都对着一个挂掉的源猛打。 */
  const attempted = useRef<Record<string, number>>(readCoverAttempts());
  const backfilling = useRef(false);
  useEffect(() => {
    if (!host.library.length || backfilling.current) return;
    backfilling.current = true;
    let live = true;
    void (async () => {
      let fixed = 0;
      /* 分批跑完所有缺封面的条目（手机上历史条目可能有几百条），每批 6 条、间隔 200ms */
      for (let round = 0; round < 60 && live; round += 1) {
        const now = Date.now();
        const batch = host.library
          .filter(entry => !entry.cover && !entry.customCover && !entry.item.cover && !entry.item.backdrop && entry.item.title)
          .filter(entry => {
            const last = attempted.current[`${entry.pluginId}:${entry.mediaId}`];
            return !last || now - last > 30 * 60 * 1000;
          })
          .slice(0, 6);
        if (!batch.length) break;
        for (const entry of batch) {
          if (!live) return;
          const key = `${entry.pluginId}:${entry.mediaId}`;
          attempted.current[key] = Date.now();
          const plugin = host.plugins.find(p => p.meta.id === entry.pluginId);
          if (!plugin || !["ready", "unloaded"].includes(plugin.status) || !plugin.methods.includes("search.search")) continue;
          /* 站点搜索按整串匹配，带空格/标点就搜不到：按分隔符切段后轮着试 */
          const queries = coverQueries(entry.item.title || "");
          try {
            for (const query of queries) {
              const page = await pluginCommand<{ items?: MediaItem[] }>("call", {
                id: plugin.meta.id, method: "search.search", args: { query, limit: 40 },
                requestId: crypto.randomUUID(),
              });
              const hit = page?.items?.find(i => i.id === entry.mediaId);
              const cover = hit?.cover || hit?.backdrop;
              if (!cover) continue;
              await pluginCommand("library.put", {
                pluginId: entry.pluginId,
                item: { ...entry.item, cover, backdrop: entry.item.backdrop || hit?.backdrop },
              });
              fixed += 1;
              break;
            }
          } catch { /* 单个失败不影响其它条目，30 分钟后会再试 */ }
        }
        writeCoverAttempts(attempted.current);
        await new Promise(resolve => setTimeout(resolve, 200));
      }
      writeCoverAttempts(attempted.current);
      if (live && fixed) await host.refreshLibrary().catch(() => {});
      backfilling.current = false;
    })();
    return () => { live = false; backfilling.current = false; };
  }, [host.library.length, host.plugins, host.refreshLibrary]);
  const selectedEntries = visible.filter(entry => selected.includes(libraryKey(entry.pluginId, entry.mediaId)));
  const removeHistory = async (all: boolean) => {
    if (!window.confirm(all ? "清空本机观看历史？收藏不会被删除。" : `删除选中的 ${selectedEntries.length} 条观看历史？收藏不会被删除。`)) return;
    setBusy(true); setError("");
    try {
      if (all) await pluginCommand("library.history.clear");
      else await host.removeHistory(selectedEntries);
      await host.refreshLibrary(); setSelected([]); setSelecting(false);
    } catch (e) { setError(pluginError(e)); } finally { setBusy(false); }
  };
  const checkUpdates = async () => {
    setBusy(true); setError(""); setNotice(""); let count = 0;
    try {
      for (const source of host.sources.filter(p => p.methods.includes("updates.check"))) {
        const entries = host.library.filter(e => e.pluginId === source.meta.id && e.tracking);
        for (let i = 0; i < entries.length; i += 50) {
          const batch = entries.slice(i, i + 50);
          try {
            const results = await request<{ mediaId: string; latestLabel?: string; episodeCount?: number; updatedAt?: number }[]>("call", { id: source.meta.id, method: "updates.check", args: { items: batch.map(e => ({ mediaId: e.mediaId, episodeCount: e.item.episodeCount, updatedAt: e.item.updatedAt })) } });
            for (const result of results) {
              const entry = batch.find(e => e.mediaId === result.mediaId); if (!entry) continue;
              await pluginCommand("library.put", { pluginId: source.meta.id, item: { ...entry.item, episodeCount: result.episodeCount ?? entry.item.episodeCount, updatedAt: result.updatedAt ?? entry.item.updatedAt }, latestLabel: result.latestLabel || "有更新" }); count++;
            }
          } catch (e) { setError(`${source.meta.name}：${pluginError(e)}`); }
        }
      }
      await host.refreshLibrary(); setNotice(`已检查追更，${count} 部作品有变化`);
    } finally { setBusy(false); }
  };
  const accounts = host.sources.filter(p => p.methods.includes("auth.getProfile") || p.methods.includes("library.listMedia"));
  const panelRef = useTabPanel(activeKind);
  useEffect(() => {
    if (!isMobile || !host.prefs.autoHideTabBar || app.tab !== "profile" || app.stack.length) {
      setLibraryTabsHidden(false);
      return;
    }
    const panel = panelRef.current;
    if (!panel) return;
    let last = panel.scrollTop, distance = 0, previousMax = panel.scrollHeight - panel.clientHeight;
    const update = () => {
      const max = Math.max(0, panel.scrollHeight - panel.clientHeight);
      const y = Math.max(0, Math.min(panel.scrollTop, max));
      if (max < previousMax) last = Math.min(last, max);
      previousMax = max;
      const delta = y - last;
      if (distance * delta < 0) distance = 0;
      distance += delta;
      last = y;
      if (y <= 4 || distance < -12) setLibraryTabsHidden(false);
      else if (distance > 22 && y > 32 && max > 48) setLibraryTabsHidden(true);
    };
    panel.addEventListener("scroll", update, { passive: true });
    return () => panel.removeEventListener("scroll", update);
  }, [panelRef, activeKind, host.prefs.autoHideTabBar, app.tab, app.stack.length]);
  /* 电脑端控制栏吸顶后把顶部圆角收平，避免圆角处露出下面滚过的卡片。 */
  useEffect(() => {
    if (isMobile) { setControlStuck(false); return; }
    const panel = panelRef.current, bar = controlBarRef.current;
    if (!panel || !bar) return;
    const update = () => setControlStuck(bar.getBoundingClientRect().top <= panel.getBoundingClientRect().top + 0.5);
    update();
    panel.addEventListener("scroll", update, { passive: true });
    window.addEventListener("resize", update);
    return () => { panel.removeEventListener("scroll", update); window.removeEventListener("resize", update); };
  }, [panelRef, activeKind]);
  const tabItems = [
    ["favorite", "收藏", IStar],
    ...(showCloudLibrary ? [["cloud", "来自片源", IUser] as const] : []),
    ["history", "历史", IHist],
  ] as const;
  const tabs = <nav className="hpp-library-tabs" aria-label="片库分栏" data-hidden={isMobile && host.prefs.autoHideTabBar && libraryTabsHidden}>{tabItems.map(([id,label,Icon])=><button key={id} aria-pressed={activeKind===id} onClick={()=>setKind(id)}><Icon size={15}/>{label}{!isMobile&&id!=="cloud"&&" ("+allowedLibrary.filter(e=>id==="history"?e.lastProgress:e.favorite).length+")"}</button>)}</nav>;
  const pluginEntry = <button className="library-plugin-entry" onClick={()=>manage()}>
    <span className="library-plugin-icon"><ICpu size={19}/></span>
    <strong>{isMobile ? "插件中心" : "管理片源插件"}</strong>
    {pendingUpdates(host.updates).length>0 && <span className="library-update-badge">{pendingUpdates(host.updates).length} 个更新</span>}
    {!isMobile && <IChevR size={16}/>}
  </button>;
  return <div className={"hpp-page hpp-library-page refined-page"+(isMobile?" refined-mobile":"")}>
    <header className="hpp-header">
      <h1>{isMobile ? "我的" : "我的片库"}</h1>
      {pluginEntry}
      <button aria-label="设置" onClick={settings} className="library-settings"><ISettings size={21}/></button>
    </header>
    {isMobile && tabs}
    <div className="hpp-scroll" ref={panelRef}><div className="hpp-content">
    <div ref={controlBarRef} className={"library-control-bar"+(controlStuck?" is-stuck":"")+(isMobile&&activeKind==="favorite"&&favoriteSources.length>1?" has-source-filter":"")}>{!isMobile&&tabs}
<input className="library-filter" aria-label="筛选片库作品" placeholder="筛选片库作品…" value={filter} onChange={e=>setFilter(e.target.value)} hidden={activeKind==="cloud"}/><span className="library-count" hidden={activeKind==="cloud"}>{visible.length} {activeKind==="history"?"条记录":"部作品"}</span>{activeKind==="favorite"&&favoriteSources.length>1&&(isMobile
        ? <button type="button" className={"library-source-trigger"+(source?" is-active":"")} aria-label="按视频源筛选收藏" aria-haspopup="dialog" aria-expanded={sourceSheet} onClick={()=>setSourceSheet(true)}>
            <span>视频源</span><strong>{selectedSourceName}</strong><IChevronDown size={14}/>
          </button>
        : <label className="library-source-filter"><span>视频源</span><Dropdown label="按视频源筛选收藏" value={source} onChange={setSource}
          options={[{value:"",label:"全部视频源"}, ...favoriteSources.map(o => ({value:o.id, label:o.name}))]}/></label>)}      <div className="hpp-library-toolbar" hidden={activeKind==="cloud"}>{activeKind==="favorite"?<><button aria-pressed={trackingOnly} onClick={()=>setTrackingOnly(v=>!v)}>只看追更</button>{(!isMobile||trackingOnly)&&<button disabled={busy} onClick={()=>void checkUpdates()}>{busy?"检查中…":"检查追更"}</button>}</>:<>{selecting?<><button disabled={busy} onClick={()=>setSelected(visible.slice(0,500).map(e=>libraryKey(e.pluginId,e.mediaId)))}>{visible.length>500?"选择前 500 条":"全选当前列表"}</button><button disabled={busy||!selectedEntries.length} onClick={()=>void removeHistory(false)}>删除所选 ({selectedEntries.length})</button><button disabled={busy} onClick={()=>{setSelecting(false);setSelected([]);}}>取消选择</button></>:<><button disabled={busy||!visible.length} onClick={()=>setSelecting(true)}>选择历史</button><button disabled={busy||!visible.length} onClick={()=>void removeHistory(true)}>清空观看历史</button></>}</>}</div></div>    <Notice error={error || host.error}/>{notice && <p role="status">{notice}</p>}
    {activeKind === "cloud" ? <><p className="hpp-library-caption">登录各片源，查看它们的收藏与观看记录。</p>{accounts.map(p=><Account key={p.meta.id+p.revision} plugin={p} open={open} manage={()=>manage(p.meta.id)}/>)}{!accounts.length&&<div className="hpp-empty"><IUser size={36}/><h2>还没有可用的片源账号</h2><p>添加支持账号或云端片库的数据源后，即可在这里查看。</p><button onClick={()=>manage()}>前往插件中心</button></div>}</> : <>

      {activeKind==="favorite"&&!trackingOnly&&visible.some(e=>e.tracking)&&<section className="library-tracking"><h2>正在追更 · 最新动态</h2><div>{visible.filter(e=>e.tracking).map(entry=><LibraryCard key={libraryKey(entry.pluginId,entry.mediaId)} entry={entry} open={open} history={true} favoritePage fail={setError} compact onLongPress={()=>{suppressClickUntil.current=Date.now()+600;}} onMenu={(e,x,y,src)=>setMenu({entry:e,x,y,src})}/>)}</div></section>}
      <h2 className="library-grid-title">{activeKind==="history"?"观看历史":trackingOnly?"追更中的作品":"全部收藏"}</h2><section ref={gridRef} className={"hpp-local-library"+(activeKind==="history"?" library-history":"")+(canDragFavorites?" is-sortable":"")+(dragKey?" is-sorting":"")} onPointerDown={onGridPointerDown}>{shown.map(entry=>{const key=libraryKey(entry.pluginId,entry.mediaId);return <LibraryCard key={key} libKey={key} drag={dragKey===key?"placeholder":undefined} entry={entry} open={open} history={activeKind==="history"} favoritePage={activeKind==="favorite"} fail={setError} onLongPress={()=>{suppressClickUntil.current=Date.now()+600;}} onDragStart={isMobile&&canDragFavorites?((card,x,y)=>startMobileDrag(card,key,x,y)):undefined} onMenu={(e,x,y,src)=>setMenu({entry:e,x,y,src})} selection={activeKind==="history"&&selecting?{checked:selected.includes(key),disabled:busy||selected.length>=500&&!selected.includes(key),change:checked=>setSelected(old=>checked?[...old,key]:old.filter(k=>k!==key))}:undefined}/>;})}</section>
      {!visible.length&&<div className="hpp-empty">{activeKind==="history"?<IHist size={38}/>:<IStar size={38}/>}<h2>{filtered ? "没有匹配的作品" : activeKind==="history"?"还没有观看记录":trackingOnly?"还没有追更作品":"还没有收藏"}</h2><p>{filtered ? "试试其他关键词或片源。" : activeKind==="history"?"播放过的作品与观看进度会自动保存。":"在播放器或作品详情中收藏，无需登录。"}</p></div>}
    </>}
  </div></div>
  <input ref={coverInput} type="file" accept="image/*" hidden onChange={e=>{ const file=e.target.files?.[0]; e.target.value=""; if (file) pickCover(file); }}/>
  {/* 菜单挂到 body，避免被带 backdrop-filter 的祖先改变 fixed 定位基准 */}
  {menu&&createPortal(<div className="library-card-menu library-card-menu-fixed" role="menu"
      style={{ left: Math.min(menu.x, Math.max(12, window.innerWidth - 240)), top: Math.min(menu.y, Math.max(12, window.innerHeight - 300)) }}
      onPointerDown={e=>e.stopPropagation()} onClick={e=>e.stopPropagation()}>
    <button onClick={()=>{ const entry=menu.entry; setMenu(null); open(entry.pluginId, entry.mediaId); }}>播放 / 查看作品</button>
    {menu.entry.favorite?<button onClick={()=>{ const entry=menu.entry; setMenu(null); setConfirming(entry); }}>取消收藏</button>:<button onClick={()=>{ const {entry,src}=menu; setMenu(null); const plugin=host.plugins.find(plugin=>plugin.meta.id===entry.pluginId); void host.put(entry.pluginId, entry.item, { favorite: true }).then(()=>{ setNotice("已收藏"); if(entry.customCover) return; return captureCoverForItem(plugin, entry.item, src).then(cover=>cover?host.put(entry.pluginId, entry.item, { customCover: cover, customCoverIfAbsent: true }):undefined).catch(()=>undefined); }).catch(e=>setError(pluginError(e))); }}>收藏</button>}
    <button onClick={()=>{ coverTarget.current=menu.entry; setMenu(null); coverInput.current?.click(); }}>指定封面…</button>
    {menu.entry.customCover&&<button onClick={()=>{ const entry=menu.entry; setMenu(null); void host.put(entry.pluginId, entry.item, { customCover: "" }).then(()=>setNotice("已恢复来源封面")).catch(e=>setError(pluginError(e))); }}>恢复默认封面</button>}
    <button onClick={()=>{ const {entry,src}=menu; setMenu(null); void saveCover(entry, src); }}>保存封面图片</button>
    <AssociatedSources entry={menu.entry} open={open}/>
  </div>, document.body)}
  {confirming&&<div className="library-confirm-mask" role="dialog" aria-modal="true" onPointerDown={()=>setConfirming(null)}>
    <div className="library-confirm" onPointerDown={e=>e.stopPropagation()}>
      <h3>取消收藏</h3>
      <p>确定要从收藏里移除「{confirming.item.title}」吗？观看进度会保留。</p>
      <div>
        <button onClick={()=>setConfirming(null)}>取消</button>
        <button className="danger" onClick={()=>{ const entry=confirming; setConfirming(null); void host.put(entry.pluginId, entry.item, { favorite: false }).catch(e=>setError(pluginError(e))); }}>确认取消收藏</button>
      </div>
    </div>
  </div>}
  {sourceSheet&&isMobile&&<SourceFilterSheet total={favoriteTotal} options={favoriteSources} value={source} onSelect={setSource} onClose={()=>setSourceSheet(false)}/>}
</div>;
}
/** 手机端视频源筛选：底部弹层，替代原生 select 的系统选择器。 */
function SourceFilterSheet({ options, total, value, onSelect, onClose }: {
  options: { id: string; name: string; count: number }[];
  total: number; value: string; onSelect: (value: string) => void; onClose: () => void;
}) {
  useEffect(() => {
    const key = (event: KeyboardEvent) => { if (event.key === "Escape") onClose(); };
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, [onClose]);
  return createPortal(<div className="library-source-sheet-mask" onPointerDown={event => { if (event.target === event.currentTarget) onClose(); }}>
    <section className="library-source-sheet" role="dialog" aria-modal="true" aria-labelledby="library-source-sheet-title">
      <div className="library-source-sheet-handle" aria-hidden="true"/>
      <header className="library-source-sheet-head">
        <div><h2 id="library-source-sheet-title">选择视频源</h2><p>只看这个来源的收藏</p></div>
        <button type="button" className="library-source-sheet-close" aria-label="关闭" onClick={onClose}><IClose size={18}/></button>
      </header>
      <div className="library-source-sheet-list" role="listbox" aria-label="视频源">
        {[{ id: "", name: "全部视频源", count: total }, ...options].map(option => {
          const selected = value === option.id;
          return <button key={option.id || "all"} type="button" role="option" aria-selected={selected}
            className={"library-source-option"+(selected ? " is-selected" : "")}
            onClick={() => { onSelect(option.id); onClose(); }}>
            <span className="library-source-option-radio" aria-hidden="true">{selected && <ICheck size={14}/>}</span>
            <span className="library-source-option-name">{option.name}</span>
            <span className="library-source-option-count">{option.count}</span>
          </button>;
        })}
      </div>
    </section>
  </div>, document.body);
}
function LibraryCard({entry,open,history,fail,compact=false,favoritePage=false,selection,onMenu,onLongPress,onDragStart,libKey,drag}:{compact?:boolean;entry:LibraryEntry;open:OpenMedia;history:boolean;fail:(error:string)=>void;favoritePage?:boolean;selection?:{checked:boolean;disabled:boolean;change:(checked:boolean)=>void};onMenu:(entry:LibraryEntry,x:number,y:number,src:string)=>void;onLongPress?:()=>void;onDragStart?:(card:HTMLElement,x:number,y:number)=>void;libKey?:string;drag?:"placeholder"}) {
  const host=useHost(),app=useStore(),plugin=host.sources.find(p=>p.meta.id===entry.pluginId),installed=host.plugins.find(p=>p.meta.id===entry.pluginId);
  /* 优先用条目顶层那份「永不覆盖」的封面快照，其次才看 item 里的 */
  const cover=entry.cover||entry.item.cover;
  const urls=useAssetUrls(entry.pluginId,plugin&&cover?[cover]:[]),progress=entry.lastProgress;
  /* 封面还没加载完（lazy）或加载失败（加密图源失效）时都显示首字占位，
     不然卡片就是一整块灰底，什么都看不到。 */
  const [imgFailed,setImgFailed]=useState(false);
  /* 用户指定的本地封面优先（data URI 直接能显示，不走资源管道） */
  const coverSrc=entry.customCover||urls[0]||"";
  useEffect(()=>setImgFailed(false),[coverSrc]);
  /* 和首页/分类页一样：点一次在封面上静音预览，再点一次才进播放页。
     追更那种紧凑卡片不放预览，它们只是「有更新」的提示条。 */
  const [previewing,setPreviewing]=useState(false),[previewFailed,setPreviewFailed]=useState(false),[multi,setMulti]=useState(false);
  const press=useRef<{timer:number|null;x:number;y:number;fired:boolean;moved:boolean}>({timer:null,x:0,y:0,fired:false,moved:false});
  const canPreview=!compact&&mayPreview(entry.item);
  const clearPress=()=>{ if(press.current.timer!==null){window.clearTimeout(press.current.timer);press.current.timer=null;} };
  useEffect(()=>()=>clearPress(),[]);
  useEffect(()=>{
    const stop=(e:Event)=>{const d=(e as CustomEvent<PreviewIdentity>).detail;if(d&&d.pluginId===entry.pluginId&&!d.episodeId&&d.mediaId===entry.mediaId)setPreviewing(false);};
    window.addEventListener(STOP_PREVIEW_ITEM,stop);
    return()=>window.removeEventListener(STOP_PREVIEW_ITEM,stop);
  },[entry.pluginId,entry.mediaId]);
  /* 手机端长按出卡片菜单（收藏/历史都能用）：卡片本身要能滑动列表，位移超过 8px 就当作滚动，不触发 */
  const pressStart=(e:React.PointerEvent)=>{
    if(!isMobile)return;
    clearPress();
    const card=e.currentTarget as HTMLElement;
    press.current={timer:null,x:e.clientX,y:e.clientY,fired:false,moved:false};
    press.current.timer=window.setTimeout(()=>{
      press.current.timer=null;press.current.fired=true;
      if(onDragStart){
        /* 收藏页可排序：长按先「拎起」进入拖动；松手时没移动才当成长按菜单 */
        onDragStart(card, press.current.x, press.current.y);
        return;
      }
      /* 长按只出菜单（和桌面右键同一个），取消收藏再二次确认。
         用卡片本身而不是事件 target：target 可能是封面图或内部 span，它们布局变化时菜单会跳位。 */
      const rect=card.getBoundingClientRect();
      /* 松手时浏览器还会补一次 click；菜单正好开在手指下方，不拦掉会被当成点了菜单项。
         由父级把 click 拦截窗口往后推一点。 */
      onLongPress?.();
      onMenu(entry, rect.left+24, rect.top+24, coverSrc);
    },onDragStart?480:520);
  };
  const pressMove=(e:React.PointerEvent)=>{
    if(press.current.timer===null){
      if(press.current.fired&&!press.current.moved&&Math.hypot(e.clientX-press.current.x,e.clientY-press.current.y)>6)press.current.moved=true;
      return;
    }
    if(Math.hypot(e.clientX-press.current.x,e.clientY-press.current.y)>8)clearPress();
  };
  /* 松手：可排序卡片长按后没有移动 → 当作长按菜单打开；移动过 → 由父级完成排序 */
  const pressEnd=(e:React.PointerEvent)=>{
    if(!isMobile)return;
    const p=press.current;
    if(p.timer!==null){window.clearTimeout(p.timer);p.timer=null;}
    if(!p.fired||!onDragStart)return;
    if(p.moved||Math.hypot(e.clientX-p.x,e.clientY-p.y)>6)return;
    const card=e.currentTarget as HTMLElement;
    const rect=card.getBoundingClientRect();
    onLongPress?.();
    onMenu(entry, rect.left+24, rect.top+24, coverSrc);
  };
  const activate=()=>{
    if(press.current.fired){press.current.fired=false;return;}
    /* 和多集的海报卡片一致：预览过后再点，多集回详情选集，单集直接起播 */
    if(previewing){setPreviewing(false);open(entry.pluginId,entry.mediaId,!multi);return;}
    // 预览失败过就不再重试，再点直接进详情页
    if(previewFailed){open(entry.pluginId,entry.mediaId);return;}
    if(!canPreview){open(entry.pluginId,entry.mediaId);return;}
    /* 多集作品直接进详情页（详情页里的分集卡片自己会预览），单集才在卡片上预览 */
    const target=host.plugins.find(p=>p.meta.id===entry.pluginId);
    void cardRoute(target,entry.item).then(route=>{
      if(route==="detail"){app.push({kind:"detail",pluginId:entry.pluginId,mediaId:entry.mediaId,cover:entry.cover||entry.item.cover||entry.item.backdrop});return;}
      setPreviewing(true);
    });
  };
  const badge=!plugin?"来源不可用":entry.latestLabel||(history?"继续观看":entry.tracking?"追更中":favoritePage?"":"已收藏");
  return <article data-lib-key={libKey} className={"hpp-local-entry"+(compact?" library-tracking-card":"")+(drag?" is-"+drag:"")}
    onPointerDown={pressStart} onPointerMove={pressMove} onPointerUp={pressEnd} onPointerCancel={clearPress} onPointerLeave={clearPress}
    onContextMenu={e=>{ e.preventDefault(); /* 手机长按已经由 pressStart 处理；原生 contextmenu 晚几百毫秒再用另一组坐标开一次，菜单会瞬间跳走 */ if(!isMobile) onMenu(entry,e.clientX,e.clientY,coverSrc); }}>
    {selection&&<label className="history-selection"><input type="checkbox" aria-label={"选择历史 · "+entry.item.title} checked={selection.checked} disabled={selection.disabled} onChange={e=>selection.change(e.target.checked)}/>选择</label>}
    <button className="hpp-library-cover" aria-label={entry.item.title + " · " + (canPreview ? (previewing ? "预览中，再次点击播放" : "点击预览片段") : (history ? "继续观看" : "查看作品"))} disabled={!plugin?.methods.includes("media.getDetail")} onClick={activate}>
      <div className="hpp-poster"><span>{titleChars(entry.item.title)}</span>{coverSrc&&!imgFailed&&<img src={coverSrc} alt="" loading="eager" onError={()=>setImgFailed(true)}/>}{!compact&&badge&&<small>{badge}</small>}{progress?.durationSec&&<progress max={progress.durationSec} value={progress.positionSec}/>}<DurationBadge seconds={durationForCard(entry.item, progress?.durationSec)} cacheKey={isMultiCard(entry.item) ? undefined : cardDurationKey(entry.pluginId, entry.mediaId)}/>
        {previewing&&<CardPreview pluginId={entry.pluginId} mediaId={entry.mediaId} preview={entry.item.preview} onNotSingle={()=>{setPreviewing(false);open(entry.pluginId,entry.mediaId);}} onKind={setMulti} onFail={()=>{setPreviewing(false);setPreviewFailed(true);}}/>}
      </div>
      <h3>{!favoritePage&&<FavoriteMark pluginId={entry.pluginId} mediaId={entry.mediaId}/>}{entry.item.title}</h3>
    </button>
    <p className="hpp-muted">{installed?.meta.name||"来源已移除"}{history&&progress?` · 看到 ${fmtTime(progress.positionSec)}`:""}</p>
    {compact&&<button className="primary library-continue" disabled={!plugin?.methods.includes("media.getDetail")} onClick={()=>open(entry.pluginId,entry.mediaId)}>{progress?"继续观看":"查看作品"}</button>}
  </article>;
}
/** 右键菜单里的「关联来源」：同一部作品在其它片源里的条目。 */
function AssociatedSources({ entry, open }: { entry: LibraryEntry; open: OpenMedia }) {
  const host = useHost(), request = usePluginRequests(), [expanded, setExpanded] = useState(false);
  const [sources, setSources] = useState<LibraryEntry[]>([]), [error, setError] = useState("");
  useEffect(() => {
    if (!expanded) return;
    let live = true;
    void request<LibraryEntry[]>("library.sources.get", { pluginId: entry.pluginId, mediaId: entry.mediaId }).then(result => { if (live) setSources(result); }).catch(e => { if (live) setError(pluginError(e)); });
    return () => { live = false; request.cancelAll(); };
  }, [expanded, entry.pluginId, entry.mediaId, request]);
  return <div className="library-menu-section">
    <button aria-expanded={expanded} onClick={() => setExpanded(v => !v)}>关联来源</button>
    {expanded && <>
      <Notice error={error}/>
      {sources.filter(e => host.prefs.mature || !host.plugins.find(p => p.meta.id === e.pluginId)?.meta.mature).map(source => {
        const plugin = host.sources.find(p => p.meta.id === source.pluginId);
        return <p key={libraryKey(source.pluginId, source.mediaId)}>
          <button disabled={!plugin?.methods.includes("media.getDetail")} onClick={() => open(source.pluginId, source.mediaId)}>{source.item.title} · {plugin?.meta.name || source.pluginId}{plugin ? "" : " · 来源不可用"}</button>
        </p>;
      })}
      {!sources.length && !error && <p className="hpp-muted">尚未关联其他来源</p>}
    </>}
  </div>;
}
function Account({ plugin: p, open, manage }: { plugin: InstalledPlugin; open: OpenMedia; manage: () => void }) {
  const request = usePluginRequests(), epoch = useRef(0);
  const [profile, setProfile] = useState<UserProfile | null>(null), [error, setError] = useState("");
  const avatar = useAssetUrls(p.meta.id, profile?.avatar ? [profile.avatar] : []);
  const getProfile = () => {
    const n = ++epoch.current;
    if (p.methods.includes("auth.getProfile")) void request<UserProfile | null>("call", { id: p.meta.id, method: "auth.getProfile", args: {} }).then(r => { if (n === epoch.current) setProfile(r); }).catch(e => { if (n === epoch.current) setError(pluginError(e)); });
  };
  useEffect(() => { getProfile(); return () => { epoch.current++; }; }, [p.meta.id]);
  useEffect(() => onPluginAuthFailure(f => { if (f.id === p.meta.id) { epoch.current++; setProfile(null); if (!f.silent) setError(f.message); } }), [p.meta.id]);
  useEffect(() => onPluginAuthSuccess(id => { if (id === p.meta.id) { setError(""); getProfile(); } }), [p.meta.id]);
  return <section className="hpp-account"><div className="hpp-section-title"><h3>{p.meta.name}</h3><button onClick={manage}>账号与操作</button></div><Notice error={error}/>{profile ? <div className="hpp-profile">{avatar[0] && <img src={avatar[0]} alt=""/>}<strong>{profile.name}</strong><p>{profile.description}</p></div> : p.methods.includes("auth.getProfile") && <p className="hpp-muted">未登录此插件</p>}
    {p.methods.includes("library.listMedia") && (!p.methods.includes("auth.getProfile") || profile) && <CloudLibrary plugin={p} open={open}/>}
  </section>;
}

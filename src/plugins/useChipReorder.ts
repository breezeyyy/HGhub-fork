import { useEffect, useRef, useState, type PointerEvent } from "react";

/**
 * 胶囊长按拖拽排序。短按照常点击；按住 350ms 后进入拖拽，
 * 拖到另一个胶囊上松手即重排。返回的顺序只包含带 data-chip-id 的真实分组，
 * 不包含「全部 / 未分组 / 新建」这些固定项。
 * 拖到横向滚动条两端时自动滚动，手机端分组很多时也能拖到屏幕外的位置。
 */
export function useChipReorder(onReorder: (ids: string[]) => void) {
  const [dragId, setDragId] = useState<string | null>(null);
  const [overId, setOverId] = useState<string | null>(null);
  const start = useRef<{ id: string; x: number; y: number; pointerId: number; el: HTMLElement } | null>(null);
  const timer = useRef<number | null>(null);
  const dragging = useRef(false);
  const point = useRef<{ x: number; y: number } | null>(null);
  const scroller = useRef<HTMLElement | null>(null);
  const raf = useRef(0);

  const clearTimer = () => {
    if (timer.current !== null) { window.clearTimeout(timer.current); timer.current = null; }
  };
  const blockDragScroll = useRef((event: TouchEvent) => {
    if (dragging.current && event.cancelable) event.preventDefault();
  }).current;
  /** 找到胶囊所在的横向滚动容器（不一定是直接父级，中间可能包了一层） */
  const findScroller = (el: HTMLElement) => {
    let node = el.parentElement;
    while (node && node !== document.body) {
      const style = getComputedStyle(node);
      if (node.scrollWidth > node.clientWidth + 2 && /(auto|scroll)/.test(style.overflowX)) return node;
      node = node.parentElement;
    }
    return null;
  };
  const updateOver = (x: number, y: number, keepIfNone = false) => {
    const el = document.elementFromPoint(x, y)?.closest<HTMLElement>("[data-chip-id]");
    const id = el?.dataset.chipId ?? null;
    if (id === null && keepIfNone) return;
    setOverId(old => (old === id ? old : id));
  };
  const stopAutoScroll = () => {
    if (raf.current) cancelAnimationFrame(raf.current);
    raf.current = 0;
    point.current = null;
    scroller.current = null;
  };
  const tick = () => {
    raf.current = 0;
    if (!dragging.current || !point.current) return;
    const sc = scroller.current;
    if (sc && sc.isConnected && sc.scrollWidth > sc.clientWidth + 2) {
      const rect = sc.getBoundingClientRect();
      const edge = Math.min(56, Math.max(30, rect.width * 0.18));
      let dx = 0;
      if (point.current.x < rect.left + edge) dx = -Math.max(4, Math.round((rect.left + edge - point.current.x) / 4));
      else if (point.current.x > rect.right - edge) dx = Math.max(4, Math.round((point.current.x - (rect.right - edge)) / 4));
      if (dx) {
        const before = sc.scrollLeft;
        sc.scrollLeft = Math.max(0, Math.min(sc.scrollWidth - sc.clientWidth, before + dx));
        if (sc.scrollLeft !== before) updateOver(point.current.x, point.current.y, true);
      }
    }
    raf.current = requestAnimationFrame(tick);
  };
  const release = () => {
    clearTimer();
    stopAutoScroll();
    document.removeEventListener("touchmove", blockDragScroll, true);
    start.current = null;
  };
  useEffect(() => release, []);
  const wasDragged = () => {
    const result = dragging.current;
    dragging.current = false;
    return result;
  };

  const onPointerDown = (id: string) => (e: PointerEvent<HTMLElement>) => {
    if (e.button !== 0 || !e.isPrimary) return;
    release();
    const el = e.currentTarget;
    if (e.pointerType === "touch") {
      /* 挂在 document 捕获阶段：挂在胶囊自己身上时，进入拖动态后 React 重渲染，
         浏览器仍可能先把这次手势判成横向滚动并发出 pointercancel。 */
      document.addEventListener("touchmove", blockDragScroll, { passive: false, capture: true });
    }
    start.current = { id, x: e.clientX, y: e.clientY, pointerId: e.pointerId, el };
    dragging.current = false;
    timer.current = window.setTimeout(() => {
      dragging.current = true;
      point.current = { x: e.clientX, y: e.clientY };
      scroller.current = findScroller(el);
      setDragId(id); setOverId(id);
      if (!raf.current) raf.current = requestAnimationFrame(tick);
    }, 350);
    el.setPointerCapture(e.pointerId);
  };

  const onPointerMove = (e: PointerEvent<HTMLElement>) => {
    const s = start.current;
    if (!s || e.pointerId !== s.pointerId) return;
    // 还没进入长按就明显移动了 → 当成普通滚动/点击，取消计时。
    if (!dragging.current && Math.hypot(e.clientX - s.x, e.clientY - s.y) > 8) { release(); return; }
    if (!dragging.current) return;
    point.current = { x: e.clientX, y: e.clientY };
    updateOver(e.clientX, e.clientY);
  };

  const finish = (event: PointerEvent<HTMLElement>) => {
    const s = start.current;
    if (!s || event.pointerId !== s.pointerId) return;
    release();
    if (dragging.current && event.type === "pointerup") {
      if (s.el.hasPointerCapture(s.pointerId)) s.el.releasePointerCapture(s.pointerId);
      const target = overId && overId !== s.id ? overId : null;
      const strip = target ? s.el.parentElement : null;
      if (strip) {
        const ids = Array.from(strip.querySelectorAll<HTMLElement>("[data-chip-id]"))
          .map(el => el.dataset.chipId).filter((id): id is string => !!id);
        const from = ids.indexOf(s.id), to = ids.indexOf(target!);
        if (from >= 0 && to >= 0) {
          ids.splice(from, 1); ids.splice(to, 0, s.id);
          onReorder(ids);
        }
      }
    }
    setDragId(null); setOverId(null);
    if (event.type === "pointercancel") dragging.current = false;
  };

  const chipProps = (id: string) => ({
    "data-chip-id": id,
    onPointerDown: onPointerDown(id),
    onPointerMove,
    onPointerUp: finish,
    onPointerCancel: finish,
    className: [dragId === id ? "is-dragging" : "", overId === id && dragId !== id ? "is-drop-target" : ""].filter(Boolean).join(" "),
  });

  return { chipProps, wasDragged };
}

import { useEffect, useRef, useState, type PointerEvent } from "react";

/**
 * 胶囊长按拖拽排序。短按照常点击；按住 350ms 后进入拖拽，
 * 拖到另一个胶囊上松手即重排。返回的顺序只包含带 data-chip-id 的真实分组，
 * 不包含「全部 / 未分组 / 新建」这些固定项。
 */
export function useChipReorder(onReorder: (ids: string[]) => void) {
  const [dragId, setDragId] = useState<string | null>(null);
  const [overId, setOverId] = useState<string | null>(null);
  const start = useRef<{ id: string; x: number; y: number; pointerId: number; el: HTMLElement } | null>(null);
  const timer = useRef<number | null>(null);
  const dragging = useRef(false);

  const clearTimer = () => {
    if (timer.current !== null) { window.clearTimeout(timer.current); timer.current = null; }
  };
  const blockDragScroll = useRef((event: TouchEvent) => {
    if (dragging.current && event.cancelable) event.preventDefault();
  }).current;
  const release = () => {
    clearTimer();
    start.current?.el.removeEventListener("touchmove", blockDragScroll);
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
    if (e.pointerType === "touch") {
      e.currentTarget.addEventListener("touchmove", blockDragScroll, { passive: false });
    }
    start.current = { id, x: e.clientX, y: e.clientY, pointerId: e.pointerId, el: e.currentTarget };
    dragging.current = false;
    timer.current = window.setTimeout(() => {
      dragging.current = true;
      setDragId(id); setOverId(id);
    }, 350);
    e.currentTarget.setPointerCapture(e.pointerId);
  };

  const onPointerMove = (e: PointerEvent<HTMLElement>) => {
    const s = start.current;
    if (!s || e.pointerId !== s.pointerId) return;
    // 还没进入长按就明显移动了 → 当成普通滚动/点击，取消计时。
    if (!dragging.current && Math.hypot(e.clientX - s.x, e.clientY - s.y) > 8) { release(); return; }
    if (!dragging.current) return;
    const el = document.elementFromPoint(e.clientX, e.clientY)?.closest<HTMLElement>("[data-chip-id]");
    const id = el?.dataset.chipId;
    if (id !== overId) setOverId(id ?? null);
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

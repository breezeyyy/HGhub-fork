import { useCallback, useEffect, useRef, type MutableRefObject } from "react";

/**
 * 长按拖动排序时的边缘自动滚动。
 *
 * 拖动项被 setPointerCapture 锁住后，手指停在列表顶部/底部不会再产生新的 pointermove，
 * 原来只能先滚好位置再拖。这里在拖动期间跑一个 rAF：指针进入容器上下边缘时持续滚动
 * 最近的滚动容器，并在滚动后重新计算落点（否则高亮的目标会停在旧位置）。
 */
function scrollableParent(from: HTMLElement | null): HTMLElement | null {
  let node = from;
  while (node && node !== document.body) {
    const style = getComputedStyle(node);
    if (/(auto|scroll)/.test(style.overflowY) && node.scrollHeight > node.clientHeight + 2) return node;
    node = node.parentElement;
  }
  return (document.scrollingElement as HTMLElement | null) || null;
}

export function useDragAutoScroll(
  active: MutableRefObject<boolean>,
  point: MutableRefObject<{ x: number; y: number } | null>,
  onScroll?: () => void,
) {
  const raf = useRef(0), container = useRef<HTMLElement | null>(null), callback = useRef(onScroll);
  callback.current = onScroll;

  const tick = useCallback(() => {
    raf.current = 0;
    if (!active.current || !point.current) return;
    let el = container.current;
    if (el && (!el.isConnected || el.scrollHeight <= el.clientHeight + 2)) el = container.current = null;
    if (!el) {
      const under = document.elementFromPoint(point.current.x, point.current.y) as HTMLElement | null;
      el = container.current = scrollableParent(under);
    }
    if (el) {
      const rect = el.getBoundingClientRect(), y = point.current.y;
      const zone = Math.min(72, Math.max(28, rect.height * 0.2));
      let dy = 0;
      if (y > rect.top - 36 && y < rect.top + zone) dy = -Math.max(3, Math.round((rect.top + zone - y) / 5));
      else if (y < rect.bottom + 36 && y > rect.bottom - zone) dy = Math.max(3, Math.round((y - (rect.bottom - zone)) / 5));
      if (dy) {
        const before = el.scrollTop;
        el.scrollTop = Math.max(0, Math.min(el.scrollHeight - el.clientHeight, before + dy));
        if (el.scrollTop !== before) callback.current?.();
      }
    }
    raf.current = requestAnimationFrame(tick);
  }, [active, point]);

  useEffect(() => () => { if (raf.current) cancelAnimationFrame(raf.current); }, []);

  return {
    start: (el?: HTMLElement | null) => {
      container.current = el || null;
      if (!raf.current) raf.current = requestAnimationFrame(tick);
    },
    stop: () => {
      if (raf.current) cancelAnimationFrame(raf.current);
      raf.current = 0;
      container.current = null;
    },
  };
}

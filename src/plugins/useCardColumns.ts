import { useEffect, useRef, useState } from "react";

/**
 * 量出容器在当前卡片尺寸下一行能排几张卡片。
 * 骨架屏按这个数量铺满一整行，列宽就和真实卡片完全一致，
 * 加载完成的瞬间不会因为列数变化而整片跳一下。
 */
export function useCardColumns<T extends HTMLElement>(gap = 20, fallback = 6) {
  const ref = useRef<T>(null);
  const [count, setCount] = useState(0);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const measure = () => {
      const style = getComputedStyle(el);
      // 列数完全由卡片最小宽度推导，和 CSS 里的 auto-fill 用同一个值。
      const min = parseFloat(style.getPropertyValue("--hg-card-min")) || 220;
      const width = el.clientWidth;
      if (!width) return;
      setCount(Math.max(1, Math.floor((width + gap) / (min + gap))));
    };
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    measure();
    return () => observer.disconnect();
  }, [gap]);
  return { ref, count: count || fallback };
}

import { useLayoutEffect, useRef } from "react";

// Keep the panel mounted so selection changes don't restart its data or media effects.
export function useTabPanel(selection: string | null) {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const panel = ref.current;
    if (!panel) return;
    panel.scrollTop = 0;
    if (matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    const animation = panel.animate([
      { opacity: .64, transform: "translateY(5px)" },
      { opacity: 1, transform: "none" },
    ], { duration: 200, easing: "cubic-bezier(.2,.8,.2,1)" });
    return () => animation.cancel();
  }, [selection]);
  return ref;
}

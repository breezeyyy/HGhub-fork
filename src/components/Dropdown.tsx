import { useId, useLayoutEffect, useRef, useState, type KeyboardEvent } from "react";
import { createPortal } from "react-dom";
import { registerBackHandler } from "../back";
import { isMobile } from "../environment";
import { ICheck, IChevR } from "../icons";

type DropdownProps<T> = {
  id?: string;
  label: string;
  prefix?: string;
  value: T;
  options: { value: T; label: string; disabled?: boolean }[];
  onChange: (value: T) => void;
  disabled?: boolean;
  required?: boolean;
};

export default function Dropdown<const T extends string | number>({
  id, label, prefix, value, options, onChange, disabled, required,
}: DropdownProps<T>) {
  const listId = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const [active, setActive] = useState<number | null>(null);
  const selected = options.findIndex(o => o.value === value);
  const first = options.findIndex(o => !o.disabled);
  const current = selected < 0 ? first : selected;
  const open = active !== null && !disabled && !!options[active];
  const close = () => setActive(null);
  const show = () => setActive(selected >= 0 && !options[selected].disabled ? selected : first);
  const choose = (index: number) => {
    close();
    if (index !== selected) onChange(options[index].value);
  };

  useLayoutEffect(() => {
    if (!open) return;
    const button = trigger.current!, list = menu.current!;
    const rect = button.getBoundingClientRect();
    list.style.minWidth = Math.min(innerWidth - 16, Math.max(180, rect.width)) + "px";
    const below = innerHeight - rect.bottom - 14, above = rect.top - 14;
    const up = below < list.offsetHeight && above > below;
    list.style.maxHeight = Math.min(360, up ? above : below) + "px";
    const left = rect.left + list.offsetWidth > innerWidth - 8 ? rect.right - list.offsetWidth : rect.left;
    list.style.left = Math.max(8, Math.min(left, innerWidth - list.offsetWidth - 8)) + "px";
    list.style.top = (up ? rect.top - 6 - list.offsetHeight : rect.bottom + 6) + "px";

    const dismiss = (e: PointerEvent) => {
      if (e.target instanceof Node && (list.contains(e.target) || button.contains(e.target))) return;
      close();
    };
    const onScroll = (e: Event) => {
      // 聚焦时容器可能已滚动，延迟到达的 scroll 不应关掉刚打开的菜单。
      if (e.target === list) return;
      const now = button.getBoundingClientRect();
      if (now.top !== rect.top || now.left !== rect.left) close();
    };
    const unregister = registerBackHandler(() => { close(); return true; }, 20);
    window.addEventListener("pointerdown", dismiss, true);
    window.addEventListener("scroll", onScroll, true);
    window.addEventListener("resize", close);
    document.addEventListener("fullscreenchange", close);
    return () => {
      unregister();
      window.removeEventListener("pointerdown", dismiss, true);
      window.removeEventListener("scroll", onScroll, true);
      window.removeEventListener("resize", close);
      document.removeEventListener("fullscreenchange", close);
    };
  }, [open]);

  useLayoutEffect(() => {
    if (!open) return;
    const list = menu.current!, item = list.children[active] as HTMLElement;
    if (item.offsetTop < list.scrollTop) list.scrollTop = item.offsetTop;
    else if (item.offsetTop + item.offsetHeight > list.scrollTop + list.clientHeight) {
      list.scrollTop = item.offsetTop + item.offsetHeight - list.clientHeight;
    }
  }, [open, active]);

  const keyDown = (e: KeyboardEvent<HTMLButtonElement>) => {
    if (e.key === "Tab" || (e.key === "Escape" && !open)) return;
    e.stopPropagation();
    if (!["ArrowDown", "ArrowUp", "Home", "End", "Escape", "Enter", " "].includes(e.key)) return;
    e.preventDefault();
    if (e.key === "Escape") return close();
    if (e.key === "Enter" || e.key === " ") return open ? choose(active) : show();
    if (!open && e.key.startsWith("Arrow")) return show();
    const step = e.key === "Home" || e.key === "ArrowDown" ? 1 : -1;
    let next = e.key === "Home" ? 0 : e.key === "End" ? options.length - 1 : active! + step;
    while (options[next]?.disabled) next += step;
    if (options[next]) setActive(next);
  };

  return <>
    <button ref={trigger} type="button" id={id} className="hg-dropdown" role="combobox"
      aria-label={label} aria-expanded={open} aria-haspopup="listbox" aria-required={required}
      aria-controls={open ? listId : undefined} aria-activedescendant={open ? listId + "-" + active : undefined}
      disabled={disabled || first < 0} value={value} onKeyDown={keyDown} onBlur={close}
      onClick={e => { e.currentTarget.focus({ preventScroll: true }); open ? close() : show(); }}>
      <span>{prefix}{options[current]?.label}</span><IChevR size={15}/>
    </button>
    {open && createPortal(
      <div ref={menu} id={listId} className={isMobile ? "hg-dropdown-menu is-mobile" : "hg-dropdown-menu"} role="listbox" aria-label={label}
        onMouseDown={e => e.preventDefault()}>
        {options.map((option, index) => (
          <button key={option.value} id={listId + "-" + index} type="button" role="option" tabIndex={-1}
            value={option.value} disabled={option.disabled} aria-selected={index === current}
            className={index === active ? "is-active" : undefined} onClick={() => choose(index)}>
            <span>{option.label}</span>{index === current && <ICheck size={15}/>}
          </button>
        ))}
      </div>, document.fullscreenElement || document.body
    )}
  </>;
}

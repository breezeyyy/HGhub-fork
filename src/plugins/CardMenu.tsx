import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { invoke } from "@tauri-apps/api/core";
import { pluginError } from "./client";
import { captureCoverForItem, coverFileToDataUrl } from "./coverImage";
import { useHost } from "./HostContext";
import { useStore } from "../store";
import { isMobile } from "../environment";
import type { MediaItem } from "./protocol";

/** 手机端长按卡片弹出的菜单目标：任意列表卡片都能复用同一套操作。 */
export type CardMenuTarget = { pluginId: string; item: MediaItem; coverSrc?: string; play: () => void };
type MenuState = CardMenuTarget & { x: number; y: number };

const CardMenuContext = createContext<{
  open: (target: CardMenuTarget, rect: DOMRect, point?: { x: number; y: number }, guard?: boolean) => void;
  blocked: () => boolean;
  release: () => void;
  dismiss: () => void;
} | null>(null);

/** 整页共用一个卡片菜单：同一时间只存在一个，切页签/进出栈页时自动收起。 */
export function CardMenuProvider({ children }: { children: ReactNode }) {
  const app = useStore();
  const [menu, setMenu] = useState<MenuState | null>(null);
  const suppress = useRef(0), ignoreTap = useRef(0);
  useEffect(() => { setMenu(null); }, [app.tab, app.stack.length]);
  useEffect(() => {
    if (!menu) return;
    const close = () => setMenu(null);
    /* 不再用全屏遮罩挡住页面：点到菜单外或开始滑动/滚动都直接收起，
       手指仍能正常滚动底下的卡片列表。点其它卡片时把随后的 click 吞掉，
       避免关闭菜单同时误触卡片预览。 */
    const outside = (e: PointerEvent) => {
      const target = e.target;
      if (target instanceof Element && target.closest(".library-card-menu, .library-confirm-mask")) return;
      suppress.current = Date.now() + 450;
      setMenu(null);
    };
    const key = (e: KeyboardEvent) => { if (e.key === "Escape") close(); };
    window.addEventListener("pointerdown", outside);
    window.addEventListener("scroll", close, true);
    window.addEventListener("resize", close);
    window.addEventListener("keydown", key);
    return () => { window.removeEventListener("pointerdown", outside); window.removeEventListener("scroll", close, true); window.removeEventListener("resize", close); window.removeEventListener("keydown", key); };
  }, [menu]);
  const open = (target: CardMenuTarget, rect: DOMRect, point?: { x: number; y: number }, guard = true) => {
    /* 长按松手后浏览器还会补一次 click；把卡片 click 拦到菜单出来之后。
       只拦卡片自己的 click（卡片里检查 blocked()），不拦菜单按钮。
       桌面右键没有「松手补 click」的问题，不需要拦。 */
    if (guard) {
      suppress.current = Date.now() + 650;
      /* 菜单是在手指还按着时弹出的：松手那一下的 click 不能当成用户点了菜单项。 */
      ignoreTap.current = Date.now() + 800;
    }
    setMenu({ ...target, x: point?.x ?? rect.left + 24, y: point?.y ?? rect.top + 24 });
  };
  return <CardMenuContext.Provider value={{
    open,
    blocked: () => Date.now() < suppress.current,
    release: () => { suppress.current = Date.now() + 450; ignoreTap.current = Date.now() + 400; },
    dismiss: () => { suppress.current = Date.now() + 450; setMenu(null); },
  }}>
    {children}
    {menu && createPortal(<CardMenu menu={menu} onClose={() => setMenu(null)} isGuarded={() => Date.now() < ignoreTap.current} />, document.body)}
  </CardMenuContext.Provider>;
}

/** 手机端长按绑定：计时 500ms 出菜单；移动超过 8px 当作滚动取消；桌面不介入。 */
export function useCardPress() {
  const ctx = useContext(CardMenuContext);
  if (!ctx) throw new Error("useCardPress 必须在 CardMenuProvider 内使用");
  const press = useRef<{ timer: number; x: number; y: number; fired: boolean } | null>(null);
  useEffect(() => () => { if (press.current) { window.clearTimeout(press.current.timer); press.current = null; } }, []);
  const cancel = () => { if (press.current) { window.clearTimeout(press.current.timer); press.current = null; } };
  const fire = (target: CardMenuTarget, el: HTMLElement, point?: { x: number; y: number }, guard?: boolean) => { ctx.open(target, el.getBoundingClientRect(), point, guard); };
  const bind = (target: CardMenuTarget) => ({
    onPointerDown: (e: React.PointerEvent<HTMLElement>) => {
      if (!isMobile || (e.pointerType === "mouse" && e.button !== 0)) return;
      cancel();
      const el = e.currentTarget;
      const state = { timer: 0, x: e.clientX, y: e.clientY, fired: false };
      state.timer = window.setTimeout(() => {
        if (press.current !== state) return;
        state.fired = true; state.timer = 0;
        fire(target, el);
      }, 500);
      press.current = state;
    },
    onPointerMove: (e: React.PointerEvent) => {
      const s = press.current; if (!s) return;
      if (Math.hypot(e.clientX - s.x, e.clientY - s.y) <= 8) return;
      /* 已经出了菜单还继续拖动：当成滚动操作，菜单立即收起。 */
      if (s.fired) { ctx.dismiss(); press.current = null; }
      else cancel();
    },
    onPointerUp: () => { if (press.current?.fired) ctx.release(); cancel(); },
    onPointerCancel: () => { if (press.current?.fired) ctx.release(); cancel(); },
    onPointerLeave: () => { if (press.current && !press.current.fired) cancel(); },
    onContextMenu: (e: React.MouseEvent<HTMLElement>) => {
      e.preventDefault();
      if (!isMobile) {
        /* 电脑端右键：同一套卡片菜单，菜单坐标用鼠标位置；不设长按的点击拦截。 */
        cancel();
        fire(target, e.currentTarget, { x: e.clientX, y: e.clientY }, false);
        return;
      }
      /* 安卓 WebView 长按会再补一次原生 contextmenu：保留它作为兜底出菜单，
         已经出过菜单或刚关闭时不要重复开。 */
      if (press.current?.fired || ctx.blocked()) return;
      cancel();
      fire(target, e.currentTarget);
    },
  });
  return { bind, blocked: ctx.blocked };
}

function CardMenu({ menu, onClose, isGuarded }: { menu: MenuState; onClose: () => void; isGuarded: () => boolean }) {
  const host = useHost();
  const entry = host.library.find(e => e.pluginId === menu.pluginId && e.mediaId === menu.item.id);
  const item = entry?.item || menu.item;
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const fileRef = useRef<HTMLInputElement | null>(null);
  /* 长按菜单可能正好弹在手指下方：松手那一下的 click 如果没有先在菜单上 pointerdown，
     就不能当成用户点了菜单项。 */
  const armed = useRef(false);
  const run = async (action: () => Promise<void>) => {
    if (busy) return;
    setBusy(true); setError("");
    try { await action(); onClose(); }
    catch (e) { setError(pluginError(e)); }
    finally { setBusy(false); }
  };
  const pickCover = (file: File) => {
    void coverFileToDataUrl(file)
      .then(data => run(() => host.put(menu.pluginId, item, { customCover: data })))
      .catch(() => setError("这张图片无法读取"));
  };
  /* 收藏时默认把当前封面存成指定封面（本地 data URI，随收藏同步）；
     已经指定过封面就不覆盖。抓封面失败不影响收藏本身。 */
  const addFavorite = async () => {
    const plugin = host.plugins.find(plugin => plugin.meta.id === menu.pluginId);
    await host.put(menu.pluginId, item, { favorite: true });
    if (entry?.customCover) return;
    void captureCoverForItem(plugin, item, menu.coverSrc)
      .then(cover => cover ? host.put(menu.pluginId, item, { customCover: cover, customCoverIfAbsent: true }) : undefined)
      .catch(() => undefined);
  };
  const saveCover = async () => {
    if (!menu.coverSrc) throw new Error("这张卡片还没有封面可保存");
    const response = await fetch(menu.coverSrc);
    const buffer = new Uint8Array(await response.arrayBuffer());
    let binary = "";
    for (let i = 0; i < buffer.length; i += 0x8000) binary += String.fromCharCode(...buffer.subarray(i, i + 0x8000));
    const name = (menu.item.title || "封面").replace(/[\\/:*?"<>|]/g, "_").slice(0, 40);
    await invoke<boolean>("save_binary_file", { suggestedName: `${name}.jpg`, dataBase64: btoa(binary), filterName: "图片", filterExts: ["jpg"] });
  };
  return <>
    <div className="library-card-menu library-card-menu-fixed" role="menu"
      style={{ left: Math.min(menu.x, Math.max(12, window.innerWidth - 240)), top: Math.min(menu.y, Math.max(12, window.innerHeight - 300)) }}
      onPointerDown={e => { e.stopPropagation(); armed.current = true; }}
      onClickCapture={e => { if (!armed.current && isGuarded()) e.stopPropagation(); armed.current = false; }}
      onClick={e => e.stopPropagation()}>
      <button disabled={busy} onClick={() => { onClose(); menu.play(); }}>播放 / 查看作品</button>
      {entry?.favorite
        ? <button disabled={busy} onClick={() => setConfirming(true)}>取消收藏</button>
        : <button disabled={busy} onClick={() => void run(addFavorite)}>收藏</button>}
      {entry && <button disabled={busy} onClick={() => { setError(""); fileRef.current?.click(); }}>指定封面…</button>}
      {entry?.customCover && <button disabled={busy} onClick={() => void run(() => host.put(menu.pluginId, item, { customCover: "" }))}>恢复默认封面</button>}
      <button disabled={busy} onClick={() => void run(saveCover)}>保存封面图片</button>
      {error && <p role="alert" className="card-menu-error">{error}</p>}
      <input ref={fileRef} type="file" accept="image/*" hidden onChange={e => { const file = e.target.files?.[0]; e.target.value = ""; if (file) pickCover(file); }} />
    </div>
    {confirming && <div className="library-confirm-mask" role="dialog" aria-modal="true" onPointerDown={() => setConfirming(false)}>
      <div className="library-confirm" onPointerDown={e => e.stopPropagation()}>
        <h3>取消收藏</h3>
        <p>确定要从收藏里移除「{menu.item.title}」吗？观看进度会保留。</p>
        <div>
          <button onClick={() => setConfirming(false)}>取消</button>
          <button className="danger" onClick={() => { setConfirming(false); void run(() => host.put(menu.pluginId, item, { favorite: false })); }}>确认取消收藏</button>
        </div>
      </div>
    </div>}
  </>;
}

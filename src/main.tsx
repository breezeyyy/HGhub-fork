import "./legacyRuntime";
import "./index.css";
import React from "react";
import ReactDOM from "react-dom/client";
import App from "./App";
import { AppProvider } from "./store";
import { invoke } from "@tauri-apps/api/core";


/* 运行期错误统一落到 debug.log，便于自查 */
function report(kind: string, msg: string) {
  invoke("debug_log", { msg: `[${kind}] ${msg}` }).catch(() => {});
}
/* 启动留痕：这一行能写进 debug.log，就说明前端脚本确实执行了。
   排查「窗口起来了但一片空白」时，用它和 Rust 侧的 [boot] 记录对齐时间线。 */
report("boot", "前端脚本已执行");
window.addEventListener("error", (e) => {
  report("error", `${e.message} @ ${e.filename}:${e.lineno}:${e.colno}`);
});
window.addEventListener("unhandledrejection", (e) => {
  report("reject", String((e.reason && (e.reason.stack || e.reason.message)) || e.reason));
});
/* 资源 404（尤其是更新后缓存指向旧哈希）在捕获阶段才拿得到，单独记下来 */
window.addEventListener("error", (e) => {
  const t = e.target;
  if (t && t !== window && t instanceof Element) {
    report("resource", `${t.tagName} ${t.getAttribute("src") || t.getAttribute("href") || ""}`);
  }
}, true);

/** 任何子组件抛错时显示可读信息，而不是留一片黑屏，同时把堆栈写进 debug.log。 */
class ErrorBoundary extends React.Component<{ children: React.ReactNode }, { error: Error | null }> {
  state = { error: null as Error | null };
  static getDerivedStateFromError(error: Error) { return { error }; }
  componentDidCatch(error: Error) { report("boundary", error.stack || error.message); }
  render() {
    if (!this.state.error) return this.props.children;
    return <div style={{ position: "absolute", inset: 0, background: "#141414", color: "#eee", padding: 32, fontFamily: "monospace", fontSize: 13, overflow: "auto" }}>
      <h2 style={{ margin: "0 0 16px" }}>界面加载失败</h2>
      <pre style={{ whiteSpace: "pre-wrap", color: "#ff8a8a" }}>{this.state.error.stack || this.state.error.message}</pre>
      <p style={{ opacity: .6 }}>错误已写入 debug.log，重启应用可重试。</p>
    </div>;
  }
}

ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <ErrorBoundary>
      <AppProvider>
        <App />
      </AppProvider>
    </ErrorBoundary>
  </React.StrictMode>,
);

/* 回前台 / 重新聚焦 / 网络恢复后清一次连接池：休眠或切后台久了的旧连接可能已半开，
   继续复用会让起播、缓冲卡到读超时。Rust 侧窗口焦点也会做同样的事，前端这条覆盖安卓等窗口事件缺失的场景。 */
let lastPoolEvict = 0;
function evictNetworkPool() {
  const now = Date.now();
  if (now - lastPoolEvict < 2500) return;
  lastPoolEvict = now;
  invoke("evict_network_pool").catch(() => {});
}
document.addEventListener("visibilitychange", () => { if (!document.hidden) evictNetworkPool(); });
window.addEventListener("focus", evictNetworkPool);
window.addEventListener("online", evictNetworkPool);

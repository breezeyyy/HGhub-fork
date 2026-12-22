import { invoke, isTauri } from "@tauri-apps/api/core";
import { platform } from "./environment";

/** 仅 Android 原生窗口支持真实屏幕亮度调节；其它平台退回视频层 CSS 亮度。 */
export const hasNativeScreenBrightness = platform === "android" && isTauri();

export async function setScreenBrightness(value: number): Promise<void> {
  if (!hasNativeScreenBrightness) return;
  await invoke("set_screen_brightness", { value });
}

export async function getScreenBrightness(): Promise<number | null> {
  if (!hasNativeScreenBrightness) return null;
  try {
    const value = await invoke<number>("get_screen_brightness");
    return typeof value === "number" && Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : null;
  } catch { return null; }
}

/** 传 -1 恢复为系统默认亮度（退出全屏 / 离开播放页时调用）。 */
export async function resetScreenBrightness(): Promise<void> {
  if (!hasNativeScreenBrightness) return;
  try { await setScreenBrightness(-1); } catch { /* 恢复失败不打断退出流程 */ }
}

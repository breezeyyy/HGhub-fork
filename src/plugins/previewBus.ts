import { isMobile } from "../environment";

/**
 * 卡片封面预览的全局开关。
 *
 * 每张正在预览的卡片都持有一个独立的媒体会话（宿主侧上限 64 个）。进播放页之前
 * 必须先让所有预览停播并释放会话，否则播放器请求新会话时会被
 * 「媒体会话数量超限，请关闭闲置播放」拒掉——手机上点进播放页播不了就是这个原因。
 */
export const STOP_PREVIEWS = "hpp.stopPreviews";

export function stopAllPreviews() {
  activePreviews.clear();
  window.dispatchEvent(new Event(STOP_PREVIEWS));
}

/** 超出同时预览上限时，只停掉最早那张卡（其余卡片继续播）。 */
export const STOP_PREVIEW_ITEM = "hpp.stopPreviewItem";
export type PreviewIdentity = { pluginId: string; mediaId: string; episodeId?: string };

const activePreviews = new Map<string, { identity: PreviewIdentity; stop: () => void }>();
const previewIdentityKey = (identity: PreviewIdentity) => `${identity.pluginId}|${identity.mediaId}|${identity.episodeId || ""}`;
/** 手机只保留 1 个预览，桌面最多 2 个：带宽和媒体会话都留给当前看的那张。 */
const maxActivePreviews = () => (isMobile ? 1 : 2);

export function registerPreview(identity: PreviewIdentity, stop: () => void): () => void {
  const key = previewIdentityKey(identity);
  activePreviews.set(key, { identity, stop });
  while (activePreviews.size > maxActivePreviews()) {
    const oldest = activePreviews.entries().next().value;
    if (!oldest) break;
    const [oldestKey, entry] = oldest;
    activePreviews.delete(oldestKey);
    entry.stop();
    window.dispatchEvent(new CustomEvent<PreviewIdentity>(STOP_PREVIEW_ITEM, { detail: entry.identity }));
  }
  return () => {
    const current = activePreviews.get(key);
    if (current?.stop === stop) activePreviews.delete(key);
  };
}

/**
 * 只暂停、不释放：窗口被切到后台、整页被 hidden 保活时用。
 * 播放暂停 + 停掉 HLS 拉流，回到前台/滚回视口后自己接着播。
 */
export const PAUSE_PREVIEWS = "hpp.pausePreviews";

export function pauseAllPreviews() {
  window.dispatchEvent(new Event(PAUSE_PREVIEWS));
}

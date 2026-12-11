import { readMetadata } from "./metadataCache";
import type { InstalledPlugin } from "./client";
import type { MediaDetail, MediaItem } from "./protocol";

/**
 * 卡片第一次点击前的分流。
 *
 * 多集作品现在有独立详情页，而详情页里的分集卡片本身就能预览——
 * 外面再预览一次等于让用户点三下才看到内容，所以多集直接进详情页；
 * 单集作品没有详情页可用，保持原来的「点一次预览、再点播放」。
 */
export async function cardRoute(plugin: InstalledPlugin | undefined, item: MediaItem): Promise<"detail" | "preview"> {
  if (!plugin) return "preview";
  try {
    const detail = await readMetadata<MediaDetail>(plugin, "media.getDetail", { id: item.id });
    const multi = !!detail?.playlists?.some(list => list.next || list.episodes.length > 1);
    return multi ? "detail" : "preview";
  } catch {
    /* 拿不到详情就按单集处理，保持老行为，别把卡片点成死路 */
    return "preview";
  }
}

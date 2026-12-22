import { pluginCommand, releaseMedia, type InstalledPlugin } from "./client";
import { readMetadata } from "./metadataCache";
import type { ImageRef, MediaDetail } from "./protocol";

const MAX_COVER_SIDE = 1280;
const COVER_QUALITY = 0.9;

/** 把图片统一到最长边 1280px 并转 JPEG data URI。小图也放大到上限，
    多次重采样再轻量锐化，避免收藏卡和同步后的其它设备继续看到糊图。
    用 FileReader 转 data URL 再交给 Image：WebView2 的 CSP 可能拦 blob: 图片，data: 一直可用。 */
function blobToCoverDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error("这张图片无法读取"));
    reader.onload = () => {
      const image = new Image();
      image.onload = () => {
        try {
          const width = image.naturalWidth || image.width;
          const height = image.naturalHeight || image.height;
          if (!width || !height) throw new Error("图片尺寸无效");
          /* 长边统一到 1280：横版约 1280×720，竖版约 500×1280。
             不再按面积额外放大，避免 640×360 的来源被撑成 2000 多像素的虚胖图。 */
          const scale = MAX_COVER_SIDE / Math.max(width, height);
          const targetWidth = Math.max(1, Math.round(width * scale));
          const targetHeight = Math.max(1, Math.round(height * scale));
          const canvas = document.createElement("canvas");
          canvas.width = targetWidth;
          canvas.height = targetHeight;
          const context = canvas.getContext("2d");
          if (!context) throw new Error("无法处理图片");
          context.imageSmoothingEnabled = true;
          context.imageSmoothingQuality = "high";
          if (scale > 1.02) {
            /* 逐级两倍放大再回落到目标尺寸：比一步放大保留更多边缘，也避免小图直接糊成色块。 */
            let source: CanvasImageSource = image, sourceWidth = width, sourceHeight = height;
            for (let pass = 0; pass < 8 && sourceWidth < targetWidth; pass++) {
              const next = document.createElement("canvas");
              next.width = Math.min(targetWidth, sourceWidth * 2);
              next.height = Math.round(next.width * height / width);
              const nextContext = next.getContext("2d");
              if (!nextContext) throw new Error("无法处理图片");
              nextContext.imageSmoothingEnabled = true;
              nextContext.imageSmoothingQuality = "high";
              nextContext.drawImage(source, 0, 0, next.width, next.height);
              source = next; sourceWidth = next.width; sourceHeight = next.height;
            }
            context.drawImage(source, 0, 0, sourceWidth, sourceHeight, 0, 0, targetWidth, targetHeight);
          } else {
            context.drawImage(image, 0, 0, targetWidth, targetHeight);
          }
          if (scale > 1) sharpen(context, targetWidth, targetHeight, scale);
          resolve(canvas.toDataURL("image/jpeg", COVER_QUALITY));
        } catch (error) { reject(error); }
      };
      image.onerror = () => reject(new Error("这张图片无法读取"));
      image.src = String(reader.result || "");
    };
    reader.readAsDataURL(blob);
  });
}

/** 轻量 3×3 锐化：放大的缩略图边缘会变软，加一点对比让卡片不显得蒙。 */
function sharpen(context: CanvasRenderingContext2D, width: number, height: number, scale: number) {
  const strength = Math.min(0.55, 0.22 + (scale - 1) * 0.08);
  const source = context.getImageData(0, 0, width, height);
  const output = context.createImageData(width, height);
  const pixels = source.data, target = output.data;
  const center = 1 + strength * 4, edge = -strength;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const index = (y * width + x) * 4;
      for (let channel = 0; channel < 3; channel++) {
        const at = (xx: number, yy: number) => pixels[((Math.min(height - 1, Math.max(0, yy)) * width) + Math.min(width - 1, Math.max(0, xx))) * 4 + channel];
        target[index + channel] = Math.max(0, Math.min(255,
          at(x, y) * center + at(x - 1, y) * edge + at(x + 1, y) * edge + at(x, y - 1) * edge + at(x, y + 1) * edge));
      }
      target[index + 3] = 255;
    }
  }
  context.putImageData(output, 0, 0);
}

/** 图片代理常把封面标成 application/octet-stream，按文件头识别真实格式后再交给 Image 解码。 */
function sniffImageType(bytes: Uint8Array): string | undefined {
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xd8) return "image/jpeg";
  if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return "image/png";
  if (bytes.length >= 12 && bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46
    && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50) return "image/webp";
  if (bytes.length >= 4 && bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38) return "image/gif";
  return undefined;
}

function typedImageBlob(blob: Blob, bytes: Uint8Array) {
  const type = blob.type.startsWith("image/") ? blob.type : sniffImageType(bytes);
  return type ? new Blob([blob], { type }) : null;
}

export async function coverFileToDataUrl(file: File) {
  const bytes = new Uint8Array(await file.arrayBuffer());
  const blob = typedImageBlob(file, bytes);
  if (!blob) throw new Error("这张图片无法读取");
  return blobToCoverDataUrl(blob);
}

/** 已经是新规格的封面原样保留，避免重建时把清晰图再压一遍。 */
async function normalizeCover(data: string): Promise<string | undefined> {
  return coverNeedsEnlarge(data) ? dataUrlToCover(data) : data;
}

/** 抓取一张已经解析好的封面地址并转成本地 data URI；失败返回 undefined，不阻断收藏。 */
export async function captureCoverDataUrl(
  src?: string,
  quality: (data: string) => boolean = () => true,
): Promise<string | undefined> {
  if (!src) return undefined;
  if (/^data:image\//i.test(src)) {
    const data = await normalizeCover(src);
    return data && quality(data) ? data : undefined;
  }
  const response = await fetch(src, { credentials: "omit" }).catch(() => null);
  if (!response?.ok) return undefined;
  const buffer = await response.arrayBuffer();
  const bytes = new Uint8Array(buffer);
  const mime = (response.headers.get("content-type") || "").split(";")[0].trim().toLowerCase();
  const blob = typedImageBlob(new Blob([buffer], { type: mime }), bytes);
  if (!blob) return undefined;
  const data = await blobToCoverDataUrl(blob);
  return quality(data) ? data : undefined;
}

/** data URI 也按当前尺寸和编码重新处理，旧收藏同步后同样变清楚。 */
async function dataUrlToCover(data: string): Promise<string> {
  /* WebView2 的 CSP 不一定允许 fetch(data:)，直接解码 base64 更稳。 */
  const match = /^data:([^;,]+)?(;base64)?,([\s\S]*)$/i.exec(data);
  if (!match) throw new Error("封面数据格式无效");
  const [, mime, base64, payload] = match;
  const bytes = base64
    ? Uint8Array.from(atob(payload.replace(/\s/g, "")), char => char.charCodeAt(0))
    : new TextEncoder().encode(decodeURIComponent(payload));
  const type = sniffImageType(bytes) || (mime?.startsWith("image/") ? mime : "image/jpeg");
  return blobToCoverDataUrl(new Blob([bytes], { type: type || "image/jpeg" }));
}

/**
 * 收藏时默认把当前显示的封面存成指定封面：
 * 先向详情页要一次原图（列表卡经常只有 330px 缩略图），再尝试详情页 HTML 里的 og:image，
 * 再退回卡片已经解析好的 coverSrc，最后按 item.cover 走一次 assets.prepare。
 * 已经指定过封面的条目不覆盖。
 * 任何一步失败都只是不写 customCover，收藏本身继续。
 */
export async function captureCoverForItem(
  plugin: InstalledPlugin | undefined,
  item: { id: string; cover?: ImageRef },
  src?: string,
): Promise<string | undefined> {
  /* detail.cover 通常是 og:image 原图；列表卡的 data-src 往往是站点缩略图。 */
  let fallback: string | undefined;
  if (plugin?.methods.includes("media.getDetail")) {
    const detail = await readMetadata<MediaDetail>(plugin, "media.getDetail", { id: item.id }, false, false).catch(() => null);
    if (detail?.cover) {
      const data = await prepareAndCapture(plugin.meta.id, detail.cover);
      if (data && !coverNeedsEnlarge(data)) return data;
      fallback ||= data;
    }
  }
  const direct = await captureCoverDataUrl(src, data => !coverNeedsEnlarge(data));
  if (direct) return direct;
  if (!item.cover) return undefined;
  const covered = plugin
    ? await prepareAndCapture(plugin.meta.id, item.cover)
    : await captureCoverDataUrl(typeof item.cover === "string" ? item.cover : item.cover.url);
  if (covered && !coverNeedsEnlarge(covered)) return covered;
  if (plugin && item.cover && typeof item.cover === "object" && /\/cover-t\.[a-z0-9]+(?:[?#]|$)/i.test(item.cover.url)) {
    const hi = await prepareAndCapture(plugin.meta.id, {
      ...item.cover,
      url: item.cover.url.replace(/\/cover-t\.([^/?#]+)([?#].*)?$/i, "/cover-n.$1$2"),
    });
    if (hi && !coverNeedsEnlarge(hi)) return hi;
  }
  const chosen = fallback || covered;
  if (chosen && coverNeedsEnlarge(chosen)) return captureCoverDataUrl(chosen);
  return chosen;
}

/** 详情页偶尔只给一张横向小图；这种图交给下一候选，避免把 500×280 的缩略图当成原图。 */
function coverNeedsEnlarge(data: string) {
  return coverSize(data)?.maximum! < MAX_COVER_SIDE - 128;
}

/** 从 JPEG 头读尺寸，避免为了判断是否达标而再创建一次 Image。 */
function coverSize(data: string): { width: number; height: number; maximum: number } | null {
  const match = /^data:image\/jpeg;base64,([\s\S]+)$/i.exec(data);
  if (!match) return null;
  try {
    const bytes = Uint8Array.from(atob(match[1]), char => char.charCodeAt(0));
    for (let index = 0; index < bytes.length - 9; index++) {
      if (bytes[index] !== 0xff) continue;
      const marker = bytes[index + 1];
      if (marker < 0xc0 || marker > 0xcf || marker === 0xc4 || marker === 0xc8 || marker === 0xcc) continue;
      const height = (bytes[index + 5] << 8) + bytes[index + 6];
      const width = (bytes[index + 7] << 8) + bytes[index + 8];
      return { width, height, maximum: Math.max(width, height) };
    }
  } catch {
    return null;
  }
  return null;
}

/** 当前收藏封面是否需要按新规格重建：旧图普遍是 720px 长边，个别甚至是列表卡的 74×186。
    直接解码看实际尺寸，避免按 data URL 长度误判内容简单的清晰封面。 */
export async function coverNeedsRebuild(data: string | undefined): Promise<boolean> {
  if (!data) return false;
  if (!/^data:image\//i.test(data)) return true;
  return coverNeedsEnlarge(data);
}

async function prepareAndCapture(pluginId: string, image: ImageRef): Promise<string | undefined> {
  let session: string | undefined;
  try {
    const prepared = await pluginCommand<{ sessionId: string; urls: string[] }>("assets.prepare", {
      id: pluginId,
      assets: [image],
    });
    session = prepared.sessionId;
    return prepared.urls[0] ? await captureCoverDataUrl(prepared.urls[0]) : undefined;
  } catch {
    return undefined;
  } finally {
    if (session) releaseMedia(session);
  }
}

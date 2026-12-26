import { invoke } from "@tauri-apps/api/core";
import { compareVersions } from "../appUpdates";
import { pluginCommand, type InstalledPlugin } from "./client";
import { canonicalPluginId, libraryKey, PLUGIN_ALIASES, type LibraryEntry } from "./HostContext";
import { coverNeedsRebuild } from "./coverImage";
import { APP_VERSION } from "../environment";

/**
 * 全局设置文档格式。
 *
 * 只收录「换台设备后仍然想要」的配置：外观、首页/分类偏好、插件开关与设置、
 * 解析器站点偏好、网络策略。凭据（Cookie、插件存储）、个人片库与设备相关的
 * 窗口状态一律不写入，见 `UNSYNCED_ITEMS`。
 */
export const SETTINGS_FORMAT = "hghub-settings-v1";
export type SyncKey = "appearance" | "prefs" | "plugins" | "favorites" | "network" | "resolver" | "search";

export interface SyncItem {
  key: SyncKey;
  label: string;
  detail: string;
  /** 默认是否勾选 */
  on: boolean;
}

export const SYNC_ITEMS: SyncItem[] = [
  {
    key: "appearance",
    label: "外观和主题",
    detail: "深浅色、启动页、启动静音与音量",
    on: true,
  },
  {
    key: "prefs",
    label: "首页与分类",
    detail: "首页/搜索片源模式与顺序、隐藏分区、分组结构与组内排序",
    on: true,
  },
  {
    key: "plugins",
    label: "插件开关与设置",
    detail: "连同插件本体一起同步：另一台设备上没有的插件会自动安装，已装好的只同步开关与设置",
    on: true,
  },
  {
    key: "favorites",
    label: "收藏的视频",
    detail: "以仓库为准，不同步观看进度；一处删除会同步到其它设备，自定义封面也一起同步",
    on: true,
  },
  {
    key: "resolver",
    label: "解析器站点偏好",
    detail: "每个站点记住的解析器选择",
    on: true,
  },
  {
    key: "network",
    label: "网络与代理",
    detail: "严格安全模式、代理模式与地址；换网络环境后可能需要重新确认",
    on: false,
  },
  {
    key: "search",
    label: "搜索历史与播放服务器",
    detail: "最近 20 条搜索词、每个来源记住的播放服务器",
    on: false,
  },
];

/** 始终不同步的内容，用于在界面上解释「为什么没同步」。 */
export const UNSYNCED_ITEMS: { label: string; detail: string }[] = [
  {
    label: "卡片大小",
    detail: "手机和电脑屏幕不同，各自保留合适的卡片大小，不跟着设置同步覆盖",
  },
  {
    label: "登录 Cookie 与插件存储",
    detail: "cookies.json / storage.json 含账号凭据与令牌，提交到仓库等于把密码写进历史",
  },
  {
    label: "观看进度与追更状态",
    detail: "进度每隔十几秒就变一次，跟着设置一起传会变成高频写入；目前只同步收藏，进度留在本机",
  },
  {
    label: "窗口尺寸与位置",
    detail: "跟屏幕分辨率绑定，同步过去会打乱另一台设备的布局",
  },
  {
    label: "插件更新状态与缓存",
    detail: "updates.json 与插件索引缓存可随时重建",
  },
  {
    label: "WebView 资源缓存",
    detail: "与本机版本绑定，跨设备同步反而会白屏",
  },
];

const APP_KEYS = [
  "hpp.theme",
  "hpp.startMuted",
  "hpp.volume",
  "hpp.startPage",
] as const;
const PREFS_KEY = "hpp.preferences";
const HISTORY_KEY = "hpp.searchHistory";
const SERVERS_KEY = "hpp.playback.servers";
export const REPO_KEY = "hpp.settings.repo";
/**
 * 仓库地址的备份键。设置页以前在挂载时会把内存里的状态整体写回 localStorage，
 * 只要某次读到空值（profile 还没就绪、存储被占用等），就会把地址永久擦掉。
 * 现在地址另外存一份，主键读不出地址时用它兜底。
 */
const REPO_URL_BACKUP_KEY = "hpp.settings.repo.url";

/** 仓库里保存设置文档的固定文件名。 */
export const SYNC_FILE = "hghub-settings.json";

export interface RepoConfig {
  /** Git 仓库地址：HTTPS 或 SSH 形式都行，统一走 HTTPS REST API。 */
  url: string;
  /** 个人访问令牌（PAT）。只存本机，不写进仓库。 */
  token: string;
  /** 自动同步：启动时拉取，设置改动 30 秒后推送。 */
  auto: boolean;
  /** 最近一次成功上传的时间 */
  lastSyncAt?: number;
  /** 最近一次成功上传时文档的 exportedAt，用来判断远端是不是自己刚推的 */
  lastPushAt?: number;
}

function parseRepo(raw: string | null): RepoConfig {
  try {
    const value = JSON.parse(raw || "{}");
    return {
      url: typeof value.url === "string" ? value.url : "",
      token: typeof value.token === "string" ? value.token : "",
      auto: value.auto === true,
      lastSyncAt: typeof value.lastSyncAt === "number" ? value.lastSyncAt : undefined,
      lastPushAt: typeof value.lastPushAt === "number" ? value.lastPushAt : undefined,
    };
  } catch {
    return { url: "", token: "", auto: false };
  }
}

export function readRepo(): RepoConfig {
  try {
    const primary = parseRepo(localStorage.getItem(REPO_KEY));
    if (primary.url) return primary;
    // 主键里没有地址时，用备份补上（其余字段仍以主键为准）
    const backup = parseRepo(localStorage.getItem(REPO_URL_BACKUP_KEY));
    return backup.url ? { ...primary, url: backup.url } : primary;
  } catch {
    return { url: "", token: "", auto: false };
  }
}

export function writeRepo(config: RepoConfig) {
  try {
    localStorage.setItem(REPO_KEY, JSON.stringify(config));
    if (config.url.trim()) localStorage.setItem(REPO_URL_BACKUP_KEY, config.url.trim());
    else localStorage.removeItem(REPO_URL_BACKUP_KEY);
  } catch {
    /* 写不进去时仍然允许本次手动同步 */
  }
}

/**
 * 读取仓库配置，localStorage 里没有地址时回落到应用数据目录里的纯文本副本。
 *
 * localStorage 落在 WebView2 的 leveldb 里：异常退出会在日志尾部留下半条记录，
 * 下次启动 leveldb 恢复时会丢掉校验失败之后的全部记录，地址看起来就是「自己没了」。
 * 所以地址在应用数据目录还存了一份，读不到时补回来。
 */
export async function loadRepo(): Promise<RepoConfig> {
  const local = readRepo();
  if (local.url) return local;
  try {
    const raw = await invoke<string | null>("settings_repo_read");
    const backup = raw ? parseRepo(raw) : null;
    if (backup?.url) {
      const merged = { ...local, ...backup };
      writeRepo(merged);
      return merged;
    }
  } catch {
    /* 副本读不到就用本地值 */
  }
  return local;
}

/** 保存仓库配置：localStorage 为主，应用数据目录留一份副本。 */
export async function saveRepo(config: RepoConfig) {
  writeRepo(config);
  try {
    await invoke("settings_repo_write", { json: JSON.stringify(config) });
  } catch {
    /* 副本写失败不影响本次同步 */
  }
}

/** 用户勾选的同步范围，持久化后自动同步也会照着它执行。 */
export const SCOPE_KEY = "hpp.settings.scope";
export function readScope(): SyncKey[] {
  try {
    const raw = JSON.parse(localStorage.getItem(SCOPE_KEY) || "null");
    if (Array.isArray(raw)) {
      const known = new Set(SYNC_ITEMS.map((item) => item.key));
      return raw.filter((key): key is SyncKey => known.has(key));
    }
  } catch {
    /* 读不到就用默认范围 */
  }
  return SYNC_ITEMS.filter((item) => item.on).map((item) => item.key);
}
export function writeScope(scope: SyncKey[]) {
  try {
    localStorage.setItem(SCOPE_KEY, JSON.stringify(scope));
  } catch {
    /* 忽略：只影响下次启动的默认勾选 */
  }
}

/** 插件源码单独存一个文件：内容不带时间戳，插件没变时 Git 不会产生新提交。 */
export const PLUGINS_FILE = "hghub-plugins.json";
/** 自定义封面单独存一个文件：GitCode 对单个 JSON 请求约 10MB 就拒收，
    75 张 1280px 封面放进设置文档后整份文档超过 20MB，上传会静默失败。 */
export const FAVORITES_FILE = "hghub-favorites.json";
const COVER_CHUNK_CHARS = 2_000_000;
export interface PluginBundleDoc {
  format: "hghub-plugins-v1";
  plugins: { id: string; name: string; version: string; code: string }[];
}

export interface FavoriteCoverDoc {
  format: "hghub-favorites-v1";
  parts?: number;
  covers: { pluginId: string; mediaId: string; customCover: string }[];
}

export async function collectPluginBundle(plugins: InstalledPlugin[], onStep?: (done: number, total: number) => void): Promise<PluginBundleDoc> {
  const items: PluginBundleDoc["plugins"] = [];
  for (const [index, plugin] of plugins.entries()) {
    const code = await pluginCommand<{ code: string }>("plugin.code", { id: plugin.meta.id })
      .then((r) => r.code)
      .catch(() => "");
    if (code) items.push({ id: plugin.meta.id, name: plugin.meta.name, version: plugin.meta.version, code });
    onStep?.(index + 1, plugins.length);
  }
  return { format: "hghub-plugins-v1", plugins: items };
}

/** 只收自定义封面，收藏本体留在设置文档里，避免主文档被图片撑到无法上传。 */
export function collectFavoriteCovers(library: LibraryEntry[]): FavoriteCoverDoc {
  return {
    format: "hghub-favorites-v1",
    covers: library
      .filter((entry) => entry.favorite && entry.customCover)
      .map((entry) => ({
        pluginId: entry.pluginId,
        mediaId: entry.mediaId,
        customCover: entry.customCover!,
      })),
  };
}

/** GitCode 按请求体限制大小，单文件拆成多个 2MB 片段；读取端按清单拼回。 */
export function splitFavoriteCovers(doc: FavoriteCoverDoc): { files: { name: string; content: string }[]; manifest: FavoriteCoverDoc } {
  const text = JSON.stringify(doc, null, 1);
  const parts = Math.max(1, Math.ceil(text.length / COVER_CHUNK_CHARS));
  if (parts === 1) {
    return { files: [{ name: FAVORITES_FILE, content: text }], manifest: doc };
  }
  const files = Array.from({ length: parts }, (_, index) => ({
    name: `${FAVORITES_FILE}.${index}`,
    content: text.slice(index * COVER_CHUNK_CHARS, (index + 1) * COVER_CHUNK_CHARS),
  }));
  return { files, manifest: { format: "hghub-favorites-v1", parts, covers: [] } };
}

export function parseFavoriteCovers(text: string | null): Record<string, string> {
  if (!text) return {};
  try {
    const doc = JSON.parse(text) as FavoriteCoverDoc;
    if (doc?.format !== "hghub-favorites-v1" || !Array.isArray(doc.covers)) return {};
    return Object.fromEntries(
      doc.covers
        .filter((item) => typeof item?.pluginId === "string"
          && typeof item?.mediaId === "string"
          && typeof item.customCover === "string")
        .map((item) => [libraryKey(canonicalPluginId(item.pluginId), item.mediaId), item.customCover]),
    );
  } catch {
    return {};
  }
}

/** 解析插件源码文件，返回「插件 ID → 源码」。 */
export function parsePluginBundle(text: string | null): Record<string, string> {
  if (!text) return {};
  try {
    const doc = JSON.parse(text) as PluginBundleDoc;
    if (doc?.format !== "hghub-plugins-v1" || !Array.isArray(doc.plugins)) return {};
    return Object.fromEntries(
      doc.plugins
        .filter((p) => typeof p?.id === "string" && typeof p?.code === "string" && p.code.trim())
        .map((p) => [p.id, p.code]),
    );
  } catch {
    return {};
  }
}

export interface PluginSnapshot {
  id: string;
  name: string;
  enabled: boolean;
  settings: Record<string, unknown>;
  /** 插件本体源码：换设备时直接自动安装，不用再单独要分享包。 */
  code?: string;
  version?: string;
}

export interface SettingsDoc {
  format: string;
  version: string;
  exportedAt: number;
  scope: SyncKey[];
  app?: Record<string, unknown>;
  prefs?: unknown;
  resolver?: Record<string, string> | null;
  network?: { strict: boolean | null; proxy: unknown };
  searchHistory?: unknown;
  playbackServers?: unknown;
  plugins?: PluginSnapshot[];
  /** 收藏条目。只存最小可重建信息，不带观看进度。 */
  favorites?: FavoriteEntry[];
}

export interface FavoriteEntry {
  pluginId: string;
  mediaId: string;
  title: string;
  item: unknown;
  /** 用户指定的本地封面（data URI），跟着收藏一起同步。 */
  customCover?: string;
}

function readLocal(key: string): unknown {
  try {
    return JSON.parse(localStorage.getItem(key) || "null");
  } catch {
    return null;
  }
}

function writeLocal(key: string, value: unknown) {
  localStorage.setItem(key, JSON.stringify(value));
}

/** 把当前设备的设置收集成一份文档。
 *
 * `withCode` 为真时把插件源码内联进文档——只在导出成单个 JSON 文件时用。
 * 仓库同步不内联：源码另外写进 `hghub-plugins.json`，主文档保持小而可读，
 * 插件没改动时也不会产生新的提交。
 */
export async function collectSettings(
  scope: SyncKey[],
  plugins: InstalledPlugin[],
  library: LibraryEntry[] = [],
  withCode = false,
): Promise<SettingsDoc> {
  const doc: SettingsDoc = {
    format: SETTINGS_FORMAT,
    version: APP_VERSION,
    exportedAt: Date.now(),
    scope: [...scope],
  };
  if (scope.includes("appearance")) {
    const app: Record<string, unknown> = {};
    for (const key of APP_KEYS) {
      const value = readLocal(key);
      if (value !== null) app[key] = value;
    }
    doc.app = app;
  }
  if (scope.includes("prefs")) doc.prefs = readLocal(PREFS_KEY);
  if (scope.includes("search")) {
    doc.searchHistory = readLocal(HISTORY_KEY);
    doc.playbackServers = readLocal(SERVERS_KEY);
  }
  if (scope.includes("resolver")) {
    doc.resolver = await pluginCommand<Record<string, string>>("resolver.preferences.get").catch(
      () => null,
    );
  }
  if (scope.includes("network")) {
    const strict = await invoke<{ strict_security: boolean }>("app_boot")
      .then((v) => v.strict_security)
      .catch(() => null);
    const proxy = await pluginCommand<unknown>("proxy.get").catch(() => null);
    doc.network = { strict, proxy };
  }
  /* 封面单独上传（见 FAVORITES_FILE）；这里只留条目本身，避免主文档超出平台请求上限。
     导出成单文件时没有第二个文件，仍把封面内联进去。 */
  if (scope.includes("favorites")) {
    doc.favorites = library
      .filter((entry) => entry.favorite)
      .map((entry) => ({
        pluginId: entry.pluginId,
        mediaId: entry.mediaId,
        title: entry.item.title,
        item: entry.item,
        ...(withCode && entry.customCover ? { customCover: entry.customCover } : {}),
      }));
  }
  if (scope.includes("plugins")) {
    const snapshots: PluginSnapshot[] = [];
    for (const plugin of plugins) {
      const settings = await pluginCommand<Record<string, unknown>>("settings.get", {
        id: plugin.meta.id,
      }).catch(() => null);
      snapshots.push({
        id: plugin.meta.id,
        name: plugin.meta.name,
        version: plugin.meta.version,
        enabled: plugin.enabled,
        settings: settings ?? {},
      });
    }
    /* 导出成文件时把插件源码一起写进文档：单个 JSON 没有第二个插件包文件，
       不带上源码，换设备导入时本机没有的源就装不回来。 */
    if (withCode) {
      const bundle = await collectPluginBundle(plugins);
      const codes = parsePluginBundle(JSON.stringify(bundle));
      for (const snapshot of snapshots) {
        const code = codes[snapshot.id];
        if (code) snapshot.code = code;
      }
    }
    /* 已删除的重复源可能仍留在另一台设备的仓库里；本机不再上传旧 ID，避免重新装回来。 */
    doc.plugins = snapshots.filter(snapshot => !(snapshot.id in PLUGIN_ALIASES));
  }
  return doc;
}

/** 解析导入文本，结构不对时抛出可直接展示给用户的中文提示。 */
export function parseSettingsDoc(text: string): SettingsDoc {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new Error("文件不是有效的 JSON，可能选错了文件");
  }
  if (!raw || typeof raw !== "object") throw new Error("设置文档内容为空");
  const doc = raw as SettingsDoc;
  if (doc.format !== SETTINGS_FORMAT) {
    throw new Error("这不是 HGhub 的全局设置文档");
  }
  if (!Array.isArray(doc.scope)) throw new Error("设置文档缺少同步范围信息");
  return doc;
}

/** 文档里实际包含、并且本次允许应用的块。 */
export function availableInDoc(doc: SettingsDoc): SyncKey[] {
  const out: SyncKey[] = [];
  const scope = Array.isArray(doc.scope) ? doc.scope : [];
  if (scope.includes("appearance") && doc.app) out.push("appearance");
  if (scope.includes("prefs") && doc.prefs) out.push("prefs");
  if (scope.includes("plugins") && doc.plugins) out.push("plugins");
  if (scope.includes("favorites") && doc.favorites) out.push("favorites");
  if (scope.includes("resolver") && doc.resolver) out.push("resolver");
  if (scope.includes("network") && doc.network) out.push("network");
  if (scope.includes("search") && (doc.searchHistory || doc.playbackServers)) out.push("search");
  return out;
}

export interface ApplyResult {
  applied: SyncKey[];
  notes: string[];
}

/**
 * 把文档写回本机。写入的是 localStorage 与插件设置，
 * 外观/偏好这类在挂载时读取的项需要重新加载界面才会生效。
 */
export async function applySettings(
  doc: SettingsDoc,
  scope: SyncKey[],
  plugins: InstalledPlugin[],
  library: LibraryEntry[] = [],
  codes: Record<string, string> = {},
  covers: Record<string, string> = {},
): Promise<ApplyResult> {
  const applied: SyncKey[] = [];
  const notes: string[] = [];
  const usable = availableInDoc(doc);

  if (scope.includes("appearance") && usable.includes("appearance") && doc.app) {
    for (const key of APP_KEYS) {
      if (key in doc.app) writeLocal(key, doc.app[key]);
    }
    applied.push("appearance");
  }
  if (scope.includes("prefs") && usable.includes("prefs") && doc.prefs) {
    writeLocal(PREFS_KEY, doc.prefs);
    applied.push("prefs");
  }
  if (scope.includes("search") && usable.includes("search")) {
    if (doc.searchHistory !== undefined && doc.searchHistory !== null) {
      writeLocal(HISTORY_KEY, doc.searchHistory);
    }
    if (doc.playbackServers !== undefined && doc.playbackServers !== null) {
      writeLocal(SERVERS_KEY, doc.playbackServers);
    }
    applied.push("search");
  }
  if (scope.includes("resolver") && usable.includes("resolver") && doc.resolver) {
    const entries = Object.entries(doc.resolver).filter(
      ([site, id]) => typeof site === "string" && typeof id === "string" && !!id,
    );
    for (const [host, pluginId] of entries) {
      await pluginCommand("resolver.preferences.set", { host, pluginId }).catch(() => {
        notes.push(`站点 ${host} 的解析器偏好未能写入`);
      });
    }
    if (entries.length) applied.push("resolver");
  }
  if (scope.includes("network") && usable.includes("network") && doc.network) {
    if (typeof doc.network.strict === "boolean") {
      await invoke<boolean>("security_set", { strict: doc.network.strict }).catch(() => {
        notes.push("严格安全模式未能写入");
      });
    }
    const proxy = doc.network.proxy as { mode?: unknown; url?: unknown } | null;
    if (proxy && typeof proxy.mode === "string") {
      await pluginCommand("proxy.set", {
        mode: proxy.mode,
        url: typeof proxy.url === "string" ? proxy.url : "",
      }).catch(() => {
        notes.push("代理设置未能写入");
      });
    }
    applied.push("network");
  }
  if (scope.includes("favorites") && usable.includes("favorites") && doc.favorites) {
    /* 以仓库为准（覆盖式）：仓库里有的补成收藏，仓库里没有的取消收藏，
       这样在任意一台设备上删掉收藏，其它设备同步后也会删掉。
       只在「本机没有 / 不是收藏 / 自定义封面不同」时才写，避免几百条全量重写。 */
    const remote = new Map<string, FavoriteEntry>();
    for (const favorite of doc.favorites) {
      if (!favorite?.pluginId || !favorite?.item) continue;
      const pluginId = canonicalPluginId(favorite.pluginId);
      const key = libraryKey(pluginId, favorite.mediaId);
      const previous = remote.get(key);
      if (!previous || (!previous.customCover && favorite.customCover)) {
        remote.set(key, { ...favorite, pluginId });
      }
    }
    let added = 0, removed = 0;
    for (const [key, favorite] of remote) {
      const local = library.find((entry) => libraryKey(entry.pluginId, entry.mediaId) === key);
      const cover = covers[key] ?? favorite.customCover;
      if (cover !== undefined) favorite.customCover = cover;
      /* 旧设备或旧仓库里的缩略图不能覆盖本机已经重建的原图。
         两边都清晰时仍以仓库为准，保留用户在别的设备主动换封面的能力。 */
      const preserveCover = !!local?.customCover
        && local.customCover !== favorite.customCover
        && !(await coverNeedsRebuild(local.customCover))
        && await coverNeedsRebuild(favorite.customCover);
      if (local?.favorite && preserveCover) continue;
      if (local?.favorite && (local.customCover || "") === (favorite.customCover || "")) continue;
      try {
        await pluginCommand("library.put", {
          pluginId: favorite.pluginId,
          item: favorite.item,
          favorite: true,
          ...(favorite.customCover !== undefined && !preserveCover ? { customCover: favorite.customCover } : {}),
        });
        if (!local?.favorite) added += 1;
      } catch {
        notes.push(`收藏「${favorite.title || favorite.mediaId}」未能写入`);
      }
    }
    for (const entry of library) {
      if (!entry.favorite || remote.has(libraryKey(entry.pluginId, entry.mediaId))) continue;
      try {
        await pluginCommand("library.put", { pluginId: entry.pluginId, item: entry.item, favorite: false });
        removed += 1;
      } catch {
        notes.push(`收藏「${entry.item.title}」未能移除`);
      }
    }
    applied.push("favorites");
    if (added || removed) notes.push(`收藏已与仓库对齐：新增 ${added} 条，移除 ${removed} 条`);
  }
  if (scope.includes("plugins") && usable.includes("plugins") && doc.plugins) {
    const local = new Map(plugins.map((p) => [p.meta.id, p]));
    let touched = 0;
    const snapshots = doc.plugins.filter(snapshot => !(snapshot.id in PLUGIN_ALIASES));
    for (const snapshot of snapshots) {
      let plugin = local.get(snapshot.id);
      // 本机没有这个来源：带着源码一起装回来
      if (!plugin) {
        const code = codes[snapshot.id] || snapshot.code;
        if (!code) {
          notes.push(`${snapshot.name || snapshot.id} 本机未安装，同步文件里也没有它的源码`);
          continue;
        }
        try {
          await pluginCommand("import", {
            code,
            source: "设置同步",
            allowDowngrade: true,
            installOnly: !snapshot.enabled,
          });
          touched += 1;
        } catch {
          notes.push(`${snapshot.name || snapshot.id} 自动安装失败`);
          continue;
        }
        // 装完就不用再改启用状态了，继续同步它的设置项
        for (const [key, value] of Object.entries(snapshot.settings || {})) {
          await pluginCommand("settings.set", { id: snapshot.id, key, value }).catch(() => {
            notes.push(`${snapshot.name || snapshot.id} 的设置项 ${key} 未能写入`);
          });
        }
        continue;
      }
      /* 本地已装、但仓库里的版本更新：把源码也更新过来。
         以前只同步启用状态和设置项，所以本机打过的插件补丁永远传不到另一台设备。 */
      if (snapshot.version && compareVersions(snapshot.version, plugin.meta.version) > 0) {
        const code = codes[snapshot.id] || snapshot.code;
        if (code) {
          try {
            await pluginCommand("import", { code, source: "设置同步", allowDowngrade: false });
            notes.push(`${snapshot.name || snapshot.id} 已更新到 ${snapshot.version}`);
          } catch {
            notes.push(`${snapshot.name || snapshot.id} 更新失败`);
          }
        } else {
          /* 以前这里静默跳过：仓库里的版本更高但拿不到源码（插件包太大/没传上去），
             用户只会看到「已应用 N 项设置」，以为插件也跟着更新了。 */
          notes.push(`${snapshot.name || snapshot.id} 有新版本 ${snapshot.version}，但同步仓库里缺少它的源码，未更新`);
        }
      }
      if (plugin.enabled !== snapshot.enabled) {
        await pluginCommand("enable", { id: snapshot.id, enabled: snapshot.enabled }).catch(() => {
          notes.push(`${snapshot.name || snapshot.id} 的启用状态未能写入`);
        });
      }
      for (const [key, value] of Object.entries(snapshot.settings || {})) {
        await pluginCommand("settings.set", { id: snapshot.id, key, value }).catch(() => {
          notes.push(`${snapshot.name || snapshot.id} 的设置项 ${key} 未能写入`);
        });
      }
      touched += 1;
    }
    const missing = snapshots.length - touched;
    if (missing > 0) notes.push(`有 ${missing} 个来源本机未安装且没有源码，已跳过`);
    if (touched) applied.push("plugins");
  }
  return { applied, notes };
}

/** 把设置文档和插件源码一起推到仓库。
 *  上传前先读一次远端：同一插件远端版本更高时保留远端版本与源码，
 *  避免手机等旧设备自动上传时把电脑刚升级的插件覆盖回旧版本。 */
export async function pushToRepo(
  url: string,
  token: string,
  doc: SettingsDoc,
  plugins: InstalledPlugin[],
  library: LibraryEntry[] = [],
  onProgress?: (label: string, percent: number) => void,
) {
  let mergedDoc = doc;
  let bundle: Awaited<ReturnType<typeof collectPluginBundle>> | null = null;
  onProgress?.("正在整理设置…", 4);
  if (doc.scope.includes("plugins")) {
    const total = plugins.length || 1;
    bundle = await collectPluginBundle(plugins, (done) => onProgress?.(`正在收集插件源码（${done}/${total}）`, 4 + (done / total) * 16));
    onProgress?.("正在比对远端版本…", 22);
    try {
      const remoteText = await invoke<string | null>("settings_git_pull", { url, token, file: SYNC_FILE });
      const remoteDoc = remoteText ? parseSettingsDoc(remoteText) : null;
      if (remoteDoc?.plugins?.length && doc.plugins?.length) {
        const remoteBundleText = await invoke<string | null>("settings_git_pull", { url, token, file: PLUGINS_FILE }).catch(() => null);
        const remoteCodes = parsePluginBundle(remoteBundleText);
        const localById = new Map(bundle.plugins.map((item) => [item.id, item]));
        const mergedPlugins = doc.plugins.map((snapshot) => {
          const remote = remoteDoc.plugins!.find((item) => item.id === snapshot.id);
          if (!remote?.version || !snapshot.version) return snapshot;
          if (compareVersions(remote.version, snapshot.version) <= 0) return snapshot;
          const code = remoteCodes[snapshot.id] || remote.code;
          if (!code) return snapshot;
          const localItem = localById.get(snapshot.id);
          if (localItem) {
            localItem.version = remote.version;
            localItem.code = code;
            if (remote.name) localItem.name = remote.name;
          }
          return { ...snapshot, version: remote.version, ...(remote.name ? { name: remote.name } : {}) };
        });
        mergedDoc = { ...doc, plugins: mergedPlugins };
      }
    } catch {
      /* 远端读不到（首次上传/网络抖动）就按本机内容上传 */
    }
  }
  onProgress?.("正在生成上传文件…", 28);
  const files = [{ name: SYNC_FILE, content: JSON.stringify(mergedDoc, null, 2) }];
  if (bundle) files.push({ name: PLUGINS_FILE, content: JSON.stringify(bundle, null, 1) });
  if (doc.scope.includes("favorites")) {
    const split = splitFavoriteCovers(collectFavoriteCovers(library));
    /* 清单也写到主文件：读取端先看 parts，再取每一片。 */
    files.push({ name: FAVORITES_FILE, content: JSON.stringify(split.manifest, null, 1) });
    files.push(...split.files.filter(file => file.name !== FAVORITES_FILE));
  }
  return invoke<{ cloned: boolean; branch?: string | null; commit?: string | null }>("settings_git_push", {
    url,
    token,
    files,
    message: `HGhub 设置同步 ${new Date().toLocaleString("zh-CN")}`,
  });
}

/** 从仓库拉取设置文档，并顺带取出插件源码。插件源码包读取失败时把错误带出去，不再静默当成空。 */
export interface PulledSettings {
  doc: SettingsDoc;
  codes: Record<string, string>;
  covers: Record<string, string>;
  bundleError?: string;
}

export async function pullFromRepo(url: string, token: string): Promise<PulledSettings | null> {
  const text = await invoke<string | null>("settings_git_pull", { url, token, file: SYNC_FILE });
  if (!text) return null;
  const doc = parseSettingsDoc(text);
  let codes: Record<string, string> = {};
  let covers: Record<string, string> = {};
  let bundleError = "";
  if (doc.scope?.includes("favorites")) {
    try {
      const coversText = await invoke<string | null>("settings_git_pull", { url, token, file: FAVORITES_FILE });
      if (coversText) {
        const manifest = JSON.parse(coversText) as FavoriteCoverDoc;
        if (manifest.parts && manifest.parts > 1) {
          const pieces = await Promise.all(Array.from({ length: manifest.parts }, (_, index) =>
            invoke<string | null>("settings_git_pull", { url, token, file: `${FAVORITES_FILE}.${index}` })));
          if (pieces.some(piece => piece === null)) throw new Error("封面分片不完整");
          covers = parseFavoriteCovers(pieces.join(""));
        } else {
          covers = parseFavoriteCovers(coversText);
        }
      }
    } catch {
      /* 旧仓库没有封面文件时仍按文档里的内联封面或本机现有封面处理 */
    }
  }
  if (doc.scope?.includes("plugins")) {
    try {
      const bundle = await invoke<string | null>("settings_git_pull", { url, token, file: PLUGINS_FILE });
      codes = parsePluginBundle(bundle);
    } catch (e) {
      bundleError = e instanceof Error ? e.message : String(e);
    }
  }
  return { doc, codes, covers, ...(bundleError ? { bundleError } : {}) };
}

/** 查询远端仓库状态，用于「最近一次提交」显示。没有令牌时返回 null。 */
export async function repoStatus(
  url: string,
  token: string,
): Promise<{ cloned: boolean; branch?: string | null; commit?: string | null } | null> {
  if (!url.trim() || !token.trim()) return null;
  try {
    return await invoke("settings_git_status", { url, token });
  } catch {
    return null;
  }
}

export function docFileName(): string {
  const stamp = new Date().toISOString().slice(0, 10);
  return `HGhub-settings-${stamp}.json`;
}

export async function saveDocToFile(doc: SettingsDoc): Promise<boolean> {
  return invoke<boolean>("save_text_file", {
    suggestedName: docFileName(),
    content: JSON.stringify(doc, null, 2),
    filterName: "HGhub 全局设置",
    filterExts: ["json"],
  });
}

export async function pickDocFromFile(): Promise<string | null> {
  return invoke<string | null>("pick_text_file", {
    filterName: "HGhub 全局设置",
    filterExts: ["json"],
  });
}

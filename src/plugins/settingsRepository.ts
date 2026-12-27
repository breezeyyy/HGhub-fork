import { invoke } from "@tauri-apps/api/core";
import { compareVersions } from "../appUpdates";
import { pluginCommand, type InstalledPlugin } from "./client";
import { canonicalPluginId, libraryKey, type LibraryEntry } from "./HostContext";
import {
  FAVORITES_FILE, PLUGINS_FILE, REPO_FORMAT, SYNC_FILE, parseFavoriteCovers,
  parsePluginBundle, parseSettingsDoc, type AssetRef, type FavoriteCoverDoc,
  type RepoConfig, type SettingsDoc, type SyncKey,
} from "./settingsTransfer";

async function readFile(repo: RepoConfig, file: string) {
  return invoke<[string, string, string] | null>("settings_git_pull", {
    url: repo.url.trim(), token: repo.token.trim(), file,
  });
}

export async function readHead(repo: RepoConfig) {
  const file = await readFile(repo, SYNC_FILE);
  if (!file) return null;
  const [text, sha, branch] = file;
  const doc = parseSettingsDoc(text, true);
  if (!Number.isSafeInteger(doc.exportedAt) || doc.exportedAt <= 0) throw new Error("仓库设置缺少有效的导出时间");
  return { doc, sha, branch };
}

export type Head = NonNullable<Awaited<ReturnType<typeof readHead>>>;

const encoder = new TextEncoder();
async function digest(value: string) {
  const bytes = await crypto.subtle.digest("SHA-256", encoder.encode(value));
  return Array.from(new Uint8Array(bytes), b => b.toString(16).padStart(2, "0")).join("");
}

const packName = (hash: string) => `hghub-assets-${hash}.json`;
const validHash = /^[0-9a-f]{64}$/;
function validateRef(ref: AssetRef) {
  if (!validHash.test(ref.hash) || !validHash.test(ref.pack)) throw new Error("同步附件指纹无效");
}

// 首次同步合并多个小附件。后续只将新增内容组包，原有附件的引用保持不变。
async function packAssets(contents: Map<string, string>, refs: Map<string, AssetRef>) {
  const files: { name: string; content: string }[] = [];
  let batch: Record<string, string> = {};
  let size = 0;
  const flush = async () => {
    if (!size) return;
    const content = JSON.stringify(batch);
    const pack = await digest(content);
    for (const hash of Object.keys(batch)) refs.get(hash)!.pack = pack;
    files.push({ name: packName(pack), content });
    batch = {};
    size = 0;
  };
  for (const [hash, value] of contents) {
    const bytes = encoder.encode(JSON.stringify(value)).length + 68;
    if (size + bytes > 2_000_000) await flush();
    batch[hash] = value;
    size += bytes;
  }
  await flush();
  return files;
}

export async function pushToRepo(
  repo: RepoConfig, head: Head | null, doc: SettingsDoc,
  plugins: InstalledPlugin[], library: LibraryEntry[],
) {
  const remote = head?.doc;
  const refs = new Map<string, AssetRef>();
  const contents = new Map<string, string>();
  if (remote?.format === REPO_FORMAT) {
    for (const ref of [...(remote.plugins || []).map(p => p.codeRef), ...(remote.favorites || []).map(f => f.coverRef)]) {
      if (ref) {
        validateRef(ref);
        refs.set(ref.hash, ref);
      }
    }
  }
  function add(hash: string, text: string) {
    if (!refs.has(hash)) {
      refs.set(hash, { hash, pack: "" });
      contents.set(hash, text);
    }
    return refs.get(hash)!;
  }
  const installed = new Map(plugins.map(p => [p.meta.id, p]));
  const previous = new Map(remote?.plugins?.map(p => [p.id, p]));
  let legacyCodes: Record<string, string> | undefined;
  for (const snapshot of doc.plugins || []) {
    const local = installed.get(snapshot.id)!;
    const newer = previous.get(snapshot.id);
    if (newer?.version && compareVersions(newer.version, local.meta.version) > 0) {
      snapshot.version = newer.version;
      snapshot.name = newer.name;
      if (remote?.format === REPO_FORMAT && newer.codeRef) {
        snapshot.codeRef = newer.codeRef;
      } else {
        legacyCodes ??= parsePluginBundle((await readFile(repo, PLUGINS_FILE))?.[0] ?? null);
        const code = legacyCodes[snapshot.id] || newer.code;
        if (!code) throw new Error(`仓库缺少新版插件源码：${snapshot.name}`);
        snapshot.codeRef = add(await digest(code), code);
      }
      continue;
    }
    const known = local.codeSha256 && refs.get(local.codeSha256);
    if (known) {
      snapshot.codeRef = known;
    } else {
      const { code } = await pluginCommand<{ code: string }>("plugin.code", { id: snapshot.id });
      const hash = await digest(code);
      if (local.codeSha256 && local.codeSha256 !== hash) throw new Error(`插件已变更，请重新同步：${snapshot.name}`);
      snapshot.codeRef = add(hash, code);
    }
  }
  const files = await packAssets(contents, refs);
  contents.clear();
  const covers = new Map(library.map(e => [libraryKey(e.pluginId, e.mediaId), e.customCover]));
  for (const favorite of doc.favorites || []) {
    const cover = covers.get(libraryKey(favorite.pluginId, favorite.mediaId));
    favorite.coverRef = cover ? add(await digest(cover), cover) : null;
  }
  files.push(...await packAssets(contents, refs));
  doc.format = REPO_FORMAT;
  if (remote && !files.length && JSON.stringify({ ...doc, exportedAt: remote.exportedAt }) === JSON.stringify(remote)) {
    return false;
  }
  files.push({ name: SYNC_FILE, content: JSON.stringify(doc) });
  await invoke("settings_git_push", {
    url: repo.url.trim(), token: repo.token.trim(), files,
    base: head && { branch: head.branch, sha: head.sha },
    message: `HGhub 设置同步 ${new Date().toLocaleString("zh-CN")}`,
  });
  return true;
}

export async function readAttachments(
  repo: RepoConfig, doc: SettingsDoc, scope: SyncKey[],
  plugins: InstalledPlugin[], library: LibraryEntry[],
) {
  const installed = new Map(plugins.map(p => [p.meta.id, p]));
  const required = scope.includes("plugins") ? (doc.plugins || []).filter(p => {
    const local = installed.get(p.id);
    return !local || (p.version && compareVersions(p.version, local.meta.version) > 0);
  }) : [];
  let codes: Record<string, string> = {};
  let covers: Record<string, string> = {};
  if (doc.format !== REPO_FORMAT) {
    if (required.some(p => !p.code)) codes = parsePluginBundle((await readFile(repo, PLUGINS_FILE))?.[0] ?? null);
    if (scope.includes("favorites")) {
      const text = (await readFile(repo, FAVORITES_FILE))?.[0];
      if (text) {
        const manifest = JSON.parse(text) as FavoriteCoverDoc;
        if (manifest.parts && manifest.parts > 1) {
          const pieces = await Promise.all(Array.from({ length: manifest.parts }, async (_, i) =>
            (await readFile(repo, `${FAVORITES_FILE}.${i}`))?.[0]));
          if (pieces.some(piece => !piece)) throw new Error("旧版封面分片不完整");
          covers = parseFavoriteCovers(pieces.join(""));
        } else {
          covers = parseFavoriteCovers(text);
        }
      }
    }
    return { codes, covers };
  }

  const packs = new Map<string, { hash: string; target: Record<string, string>; key: string }[]>();
  function need(ref: AssetRef, target: Record<string, string>, key: string) {
    validateRef(ref);
    const list = packs.get(ref.pack) || [];
    list.push({ hash: ref.hash, target, key });
    packs.set(ref.pack, list);
  }
  for (const p of required) {
    if (!p.codeRef) throw new Error(`缺少插件源码指纹：${p.name}`);
    need(p.codeRef, codes, p.id);
  }
  if (scope.includes("favorites")) {
    const local = new Map(library.map(e => [libraryKey(e.pluginId, e.mediaId), e.customCover]));
    for (const f of doc.favorites || []) {
      if (!f.coverRef) continue;
      const key = libraryKey(canonicalPluginId(f.pluginId), f.mediaId);
      const cover = local.get(key);
      if (cover && await digest(cover) === f.coverRef.hash) covers[key] = cover;
      else need(f.coverRef, covers, key);
    }
  }
  const entries = [...packs];
  for (let i = 0; i < entries.length; i += 3) {
    await Promise.all(entries.slice(i, i + 3).map(async ([pack, items]) => {
      const content = (await readFile(repo, packName(pack)))?.[0];
      if (!content || await digest(content) !== pack) throw new Error("同步附件缺失或校验失败，请重试");
      const batch = JSON.parse(content);
      for (const { hash, target, key } of items) {
        const value = batch[hash];
        if (typeof value !== "string" || await digest(value) !== hash) throw new Error("同步附件内容与清单不一致");
        target[key] = value;
      }
    }));
  }
  return { codes, covers };
}

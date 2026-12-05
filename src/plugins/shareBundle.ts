import { invoke } from "@tauri-apps/api/core";
import { pluginCommand, pluginError, type InstalledPlugin } from "./client";

/**
 * 插件分享包：只带插件源码、启用状态和分组名。
 * 不带账号、Cookie、插件设置和线路地址 —— 那些属于本机，也不该被传出去。
 */
export interface ShareBundle {
  format: "hghub-share-v1";
  exportedAt: string;
  app: "HGhub";
  group?: string;
  plugins: {
    id: string;
    name: string;
    version: string;
    description?: string;
    kind?: string;
    enabled: boolean;
    code: string;
  }[];
}

export async function exportShareBundle(plugins: InstalledPlugin[], groupName?: string) {
  const items: ShareBundle["plugins"] = [];
  for (const plugin of plugins) {
    const { code } = await pluginCommand<{ code: string }>("plugin.code", { id: plugin.meta.id });
    items.push({
      id: plugin.meta.id,
      name: plugin.meta.name,
      version: plugin.meta.version,
      description: plugin.meta.description,
      kind: plugin.meta.kind,
      enabled: plugin.enabled,
      code,
    });
  }
  const bundle: ShareBundle = {
    format: "hghub-share-v1",
    exportedAt: new Date().toISOString(),
    app: "HGhub",
    group: groupName,
    plugins: items,
  };
  const name = groupName
    ? `${groupName}-插件分享.json`
    : `${plugins[0]?.meta.name || "插件"}-分享.json`;
  return invoke<boolean>("save_share_bundle", { suggestedName: name, content: JSON.stringify(bundle, null, 2) });
}

export interface ShareImportResult { ids: string[]; names: string[]; group?: string; failures: string[] }

export async function importShareBundle(): Promise<ShareImportResult> {
  const raw = await invoke<string | null>("pick_share_bundle");
  if (!raw) return { ids: [], names: [], failures: [] };
  let bundle: ShareBundle;
  try { bundle = JSON.parse(raw) as ShareBundle; }
  catch { throw new Error("分享包不是有效的 JSON 文件"); }
  if (bundle?.format !== "hghub-share-v1" || !Array.isArray(bundle.plugins)) {
    throw new Error("这不是 HGhub 插件分享包，或版本不兼容");
  }
  const result: ShareImportResult = { ids: [], names: [], group: bundle.group, failures: [] };
  for (const item of bundle.plugins) {
    try {
      if (typeof item.code !== "string" || !item.code.trim()) throw new Error("缺少插件源码");
      await pluginCommand("import", {
        code: item.code,
        source: `分享包 · ${bundle.group || bundle.exportedAt.slice(0, 10)}`,
        allowDowngrade: true,
        installOnly: !item.enabled,
      });
      result.ids.push(item.id);
      result.names.push(item.name || item.id);
    } catch (e) {
      result.failures.push(`${item.name || item.id}：${pluginError(e)}`);
    }
  }
  return result;
}

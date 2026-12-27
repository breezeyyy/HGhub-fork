import assert from "node:assert/strict";
import { join } from "node:path";

export async function testSettingsSync({ page, browser, dispatch, ui, output, report }) {
  const main = "hghub-settings.json";
  const files = new Map(), pushes = [], reads = [];
  let fail = false, hold, release;
  const document = () => JSON.parse(files.get(main));
  const setup = async tab => {
    await tab.exposeFunction("syncFixture", async (name, args) => {
      if (name === "settings_git_status") return { cloned: files.has(main) };
      if (name === "settings_git_pull") {
        reads.push(args.file);
        return files.has(args.file) ? [files.get(args.file), "rev-" + pushes.length, "main"] : null;
      }
      if (name === "settings_git_push") {
        if (hold) await hold;
        if (fail) throw new Error("模拟上传失败");
        assert.equal(args.files.at(-1).name, main);
        assert.equal(args.base?.sha, files.has(main) ? "rev-" + pushes.length : undefined);
        pushes.push(args.files);
        for (const file of args.files) files.set(file.name, file.content);
        return { cloned: true };
      }
      if (name !== "settings_repo_write") throw new Error(name);
    });
    await tab.addInitScript(() => {
      if (!localStorage.getItem("hpp.settings.repo")) {
        localStorage.setItem("hpp.settings.repo", JSON.stringify({ url: "https://gitcode.com/fixture/sync", token: "fixture", auto: true }));
        localStorage.setItem("hpp.settings.scope", '["prefs","plugins","favorites"]');
        localStorage.setItem("hpp.preferences", '{"homeAutoPlay":false,"homeMode":"multiple","homeIds":[]}');
      }
      let internals;
      Object.defineProperty(window, "__TAURI_INTERNALS__", {
        get: () => internals,
        set: value => {
          const invoke = value.invoke;
          value.invoke = (cmd, args) => cmd.startsWith("settings_") ? window.syncFixture(cmd, args) : invoke(cmd, args);
          internals = value;
        },
      });
    });
    tab.setDefaultTimeout(12000);
    await tab.goto(ui + "tests/plugins.html");
  };
  const button = name => page.getByRole("button", { name, exact: true });
  const status = page.locator("[data-sync-status]");
  const wait = text => status.getByText(text, { exact: true }).waitFor();
  const saved = () => page.evaluate(() => JSON.parse(localStorage.getItem("hpp.settings.repo")));
  const open = async () => {
    await page.getByRole("navigation", { name: "主导航" }).getByRole("button", { name: "设置" }).click();
    await page.locator(".settings-nav").getByText("片库与同步").click();
  };
  await page.setViewportSize({ width: 1440, height: 900 });
  await setup(page);
  await open();
  await wait("等待首次上传");
  assert.deepEqual(reads, [main]);
  const code = version => `export const meta={id:'fixture.sync',name:'同步测试源',version:'${version}',protocol:1};export default()=>({media:{getDetail(){},resolvePlayback(){}}})`;
  const change = async (action, params) => {
    const result = await dispatch({ action, params });
    assert(result.ok, JSON.stringify(result.error));
  };
  const cover = (id, color) => change("library.put", { pluginId: "fixture.sync", item: { id, title: id, type: "movie" },
    favorite: true, customCover: color ? `data:image/svg+xml,<svg xmlns="http://www.w3.org/2000/svg" width="1280" height="720"><rect fill="#${color}" width="1280" height="720"/></svg>` : "" });
  const refresh = () => page.evaluate(() => window.dispatchEvent(new Event("hpp.changed")));
  await change("import", { code: code("1.0.0") });
  await cover("a", "aa3333");
  await cover("b", "33bb33");
  await refresh();
  await wait("等待上传");
  await wait("已同步");
  assert.equal(pushes[0].length, 3);
  assert.equal(document().favorites.length, 2);
  const first = document();
  const initialStamp = (await saved()).lastSyncAt;
  await button("仅上传").click();
  await wait("已是最新");
  assert.equal(pushes.length, 1);
  assert.equal((await saved()).lastSyncAt, initialStamp);
  await cover("a", "aa4444");
  await refresh();
  await wait("等待上传");
  await wait("已同步");
  assert.equal(pushes[1].length, 2);
  assert(pushes[1][0].content.includes("aa4444") && !pushes[1][0].content.includes("33bb33"));
  const replaced = document();
  assert.notDeepEqual(first.favorites.find(f => f.mediaId === "a").coverRef, replaced.favorites.find(f => f.mediaId === "a").coverRef);
  assert.deepEqual(first.favorites.find(f => f.mediaId === "b").coverRef, replaced.favorites.find(f => f.mediaId === "b").coverRef);
  assert((await saved()).lastSyncAt > initialStamp);
  await page.screenshot({ animations: "disabled", path: join(output, "sync-desktop.png") });
  report.passed.push("Empty startup, first upload, no-op and equal-length cover replacement with one changed asset");
  await change("import", { code: code("1.1.0") });
  await refresh();
  await wait("等待上传");
  await wait("已同步");
  assert.equal(pushes[2].length, 2);
  assert(pushes[2][0].content.includes("1.1.0"));
  await cover("a", "");
  await refresh();
  await wait("等待上传");
  await wait("已同步");
  assert.equal(document().favorites.find(f => f.mediaId === "a").coverRef, null);
  assert.equal(pushes[3].length, 1);
  fail = true;
  await page.locator(".settings-nav").getByText("播放", { exact: true }).click();
  await button("自动播放下一条").click();
  await page.locator(".settings-nav").getByText("片库与同步").click();
  await wait("等待上传");
  const debounceStart = Date.now();
  const beforeFailure = (await saved()).lastSyncAt;
  await wait("同步失败");
  assert(Date.now() - debounceStart >= 2400 && Date.now() - debounceStart < 6000);
  assert.equal((await saved()).lastSyncAt, beforeFailure);
  await page.screenshot({ animations: "disabled", path: join(output, "sync-error.png") });
  fail = false;
  hold = new Promise(resolve => { release = resolve; });
  await button("重试").click();
  await wait("正在比对设置、插件和封面");
  await page.locator(".settings-nav").getByText("播放", { exact: true }).click();
  await button("自动播放下一条").click();
  await page.locator(".settings-nav").getByText("片库与同步").click();
  await page.waitForTimeout(3200);
  release();
  await wait("等待上传");
  await wait("已同步");
  assert.deepEqual(pushes.slice(4).map(files => files.length), [1, 1]);
  assert.deepEqual(reads, Array(reads.length).fill(main));
  assert(!await page.evaluate(() => localStorage.getItem("hghub.sync.pending")));
  report.passed.push("Plugin-only change, cover removal, failed upload, retry and edit while busy deliver only changed files");

  const last = (await saved()).lastSyncAt;
  await page.locator(".settings-nav").getByText("播放", { exact: true }).click();
  await button("自动播放下一条").click();
  await page.waitForFunction(() => !!localStorage.getItem("hghub.sync.pending"));
  await page.reload();
  await open();
  await wait("已同步");
  assert((await saved()).lastSyncAt > last);
  assert.equal(pushes.length, 7);
  assert.equal(pushes.at(-1).length, 1);
  report.passed.push("Restart during the 3 second delay retains a pending preferences upload");

  const mobile = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true,
    userAgent: "Mozilla/5.0 (Linux; Android 15) AppleWebKit/537.36 Chrome/130.0.0.0 Mobile Safari/537.36" });
  const errors = [];
  mobile.on("pageerror", e => errors.push(e.message));
  await mobile.route("**/__hpp_test_ipc", async route => route.fulfill({ json: await dispatch(route.request().postDataJSON()) }));
  reads.length = 0;
  await cover("b", "444444");
  await setup(mobile);
  await mobile.waitForFunction(() => JSON.parse(localStorage.getItem("hpp.settings.repo")).lastPullAt);
  await mobile.waitForLoadState("load");
  await mobile.locator(".hg-tabbar").getByRole("button", { name: "我的", exact: true }).tap();
  await mobile.getByRole("button", { name: "设置", exact: true }).tap();
  await mobile.locator(".refined-settings-row").filter({ hasText: "片库与同步" }).tap();
  await mobile.locator("[data-sync-status]").waitFor();
  const stamp = await mobile.evaluate(() => JSON.parse(localStorage.getItem("hpp.settings.repo")));
  assert(stamp.lastPullAt && !stamp.lastSyncAt);
  assert.equal(reads.filter(file => file !== main).length, 1);
  assert.equal(reads.filter(file => file === main).length, 1);
  const rows = await dispatch({ action: "library.list", params: {} });
  assert(rows.value.find(e => e.mediaId === "b").customCover.includes("33bb33"));
  assert(await mobile.locator("[data-sync-status]").evaluate(el => el.scrollWidth <= el.clientWidth));
  await mobile.screenshot({ animations: "disabled", path: join(output, "sync-mobile.png") });
  const readCount = reads.length;
  await mobile.evaluate(() => {
    const prefs = JSON.parse(localStorage.getItem("hpp.preferences"));
    localStorage.setItem("hpp.preferences", JSON.stringify({ ...prefs, themeMode: "light" }));
  });
  await mobile.reload();
  await mobile.locator("html.theme-light").waitFor();
  await mobile.locator(".hg-tabbar").getByRole("button", { name: "我的", exact: true }).tap();
  await mobile.getByRole("button", { name: "设置", exact: true }).tap();
  await mobile.locator(".refined-settings-row").filter({ hasText: "片库与同步" }).tap();
  await mobile.locator("[data-sync-status]").getByText("已是最新", { exact: true }).waitFor();
  assert.deepEqual(reads.slice(readCount), [main], "unchanged startup fetches the manifest once");
  await mobile.screenshot({ animations: "disabled", path: join(output, "sync-mobile-light.png") });
  for (const tab of [page, mobile]) {
    const metrics = await tab.locator("[data-sync-status]").evaluate(el => {
      const box = el.getBoundingClientRect();
      const spans = Array.from(el.querySelectorAll("span")).map(s => s.getBoundingClientRect());
      return { visible: box.top >= 0 && box.bottom <= innerHeight && box.right <= innerWidth,
        overlap: spans[0].right > spans[1].left && spans[0].bottom > spans[1].top,
        width: Math.round(box.width), height: Math.round(box.height) };
    });
    assert(metrics.visible && !metrics.overlap, JSON.stringify(metrics));
    console.log("Sync panel", tab.viewportSize(), metrics);
  }
  await mobile.close();
  assert.deepEqual(errors, []);
  report.passed.push("Mobile startup restores changed cover only with independent upload and restore timestamps");

  const doc = document();
  const current = doc.favorites.find(f => f.mediaId === "b").coverRef;
  const asset = `hghub-assets-${current.pack}.json`;
  const pack = files.get(asset);
  files.set(asset, "corrupt");
  const download = () => page.evaluate(async () => {
    const { readHead, readAttachments } = await import("/src/plugins/settingsRepository.ts");
    const repo = JSON.parse(localStorage.getItem("hpp.settings.repo"));
    const head = await readHead(repo);
    return readAttachments(repo, head.doc, head.doc.scope, [], []);
  });
  await assert.rejects(download(), /校验失败/);
  files.set(asset, pack);
  const fresh = await download();
  assert.equal(fresh.codes["fixture.sync"], code("1.1.0"));
  assert.equal(Object.keys(fresh.covers).length, 1);
  const old = { ...doc, format: "hghub-settings-v1" };
  files.set(main, JSON.stringify(old));
  files.set("hghub-plugins.json", JSON.stringify({ format: "hghub-plugins-v1", plugins: [{ id: "fixture.sync", code: code("1.1.0") }] }));
  files.set("hghub-favorites.json", JSON.stringify({ parts: 2, covers: [] }));
  const legacy = JSON.stringify({ format: "hghub-favorites-v1", covers: [{ pluginId: "fixture.sync", mediaId: "b", customCover: "legacy-cover" }] });
  files.set("hghub-favorites.json.0", legacy.slice(0, 47));
  files.set("hghub-favorites.json.1", legacy.slice(47));
  const recovered = await download();
  assert.equal(recovered.codes["fixture.sync"], code("1.1.0"));
  assert.deepEqual(Object.values(recovered.covers), ["legacy-cover"]);
  report.passed.push("Corrupt pack blocked before restore, clean recovery and v1 split covers and plugin bundle verified");
}

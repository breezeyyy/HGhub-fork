import assert from "node:assert/strict";
import { buildCatalogue, episodeIdentity, observedPlaybackStatus, progressByEpisode, workStatus } from "../src/plugins/watchStatus.ts";

const playlists = [
  { id: "main", episodes: [
    { id: "a1", index: 1, season: 1, episodeNumber: 1, label: "第1集" },
    { id: "a2", index: 2, season: 1, episodeNumber: 2, label: "第2集" },
  ] },
  { id: "extra", kind: "extra" as const, episodes: [{ id: "x1", index: 1, label: "花絮" }] },
];

// 单集进度：看过；到 90% 以上算已看完。
assert.equal(observedPlaybackStatus(0, 100, false), undefined);
assert.equal(observedPlaybackStatus(1, 100, false), "watched");
assert.equal(observedPlaybackStatus(95, 100, false), "completed");
assert.equal(observedPlaybackStatus(0, undefined, true), "completed");

const catalogue = buildCatalogue(playlists);
// 有编号的分集用「季+集」当身份，所以换个列表 ID 也能对上进度。
const renamed = buildCatalogue([
  { id: "renamed", episodes: [{ id: "a1", index: 1, season: 1, episodeNumber: 1 }] },
]);
const renamedKey = episodeIdentity(renamed, "renamed", "a1");
const mainKey = episodeIdentity(catalogue, "main", "a1");
assert.equal(renamedKey, mainKey);

const states = progressByEpisode(catalogue, [{ playlistId: "main", episodeId: "a1", completed: true }]);
assert.equal(states.get(mainKey), "completed");

// 只看了第一集：整部作品是「看过」。
assert.equal(workStatus(catalogue, [{ playlistId: "main", episodeId: "a1", completed: true }], 2), "watched");
// 两集都看完：整部作品「已看完」。
assert.equal(workStatus(catalogue, [
  { playlistId: "main", episodeId: "a1", completed: true },
  { playlistId: "main", episodeId: "a2", completed: true },
], 2), "completed");

// 没有详情目录时，单集作品看完即「已看完」，剧集只知道「看过」。
assert.equal(workStatus(undefined, [{ playlistId: undefined, episodeId: "e", completed: true }], 1), "completed");
assert.equal(workStatus(undefined, [{ playlistId: undefined, episodeId: "e", completed: true }], 8), "watched");

console.log("watch-status: ok");

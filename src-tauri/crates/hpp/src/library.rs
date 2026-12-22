//! Host-owned library, independent of plugin storage and installation lifetime.
use crate::{
    model,
    store::{atomic_write, now},
    PluginError, Result,
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeMap, BTreeSet},
    path::{Path, PathBuf},
    sync::Mutex,
};

#[derive(Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct Data {
    entries: BTreeMap<String, Value>,
    progress: BTreeMap<String, Value>,
    #[serde(default)]
    associations: BTreeMap<String, BTreeSet<String>>,
}
pub struct Library {
    path: PathBuf,
    covers: PathBuf,
    data: Mutex<Data>,
}
fn cover_path(covers: &Path, key: &str) -> PathBuf {
    covers.join(format!("{:x}.cover", Sha256::digest(key.as_bytes())))
}
fn key(parts: &[&str]) -> String {
    serde_json::to_string(parts).unwrap()
}
fn ident<'a>(v: &'a Value, k: &str) -> Result<&'a str> {
    v[k].as_str()
        .filter(|s| !s.is_empty() && s.len() <= 256)
        .ok_or_else(|| PluginError::invalid(format!("{k} 标识无效")))
}
fn flag(v: &Value, k: &str) -> Result<Option<bool>> {
    v.get(k)
        .map(|v| {
            v.as_bool()
                .ok_or_else(|| PluginError::invalid(format!("{k} 必须为布尔值")))
        })
        .transpose()
}
fn progress_key(p: &Value) -> Result<String> {
    let playlist = if p.get("playlistId").is_some() {
        Some(ident(p, "playlistId")?)
    } else {
        None
    };
    Ok(serde_json::to_string(&json!([
        ident(p, "pluginId")?,
        ident(p, "mediaId")?,
        playlist,
        ident(p, "episodeId")?
    ]))
    .unwrap())
}
fn episode_progress(progress: &BTreeMap<String, Value>, plugin: &str, media: &str) -> Vec<Value> {
    progress
        .values()
        .filter(|item| item["pluginId"] == plugin && item["mediaId"] == media)
        .map(|item| {
            json!({
                "playlistId": item["playlistId"],
                "episodeId": item["episodeId"],
                "completed": item["completed"] == true
            })
        })
        .collect()
}
impl Library {
    pub fn open(path: PathBuf) -> Result<Self> {
        let covers = path.with_extension("covers");
        let mut data = if path.exists() {
            serde_json::from_slice(&std::fs::read(&path)?)
                .map_err(|_| PluginError::internal("本地片库损坏，原文件已保留"))?
        } else {
            Data::default()
        };
        /* 旧版把 data URI 直接塞在 library.json 里，任何一次收藏都会复制并重写
           整个大文件。首次启动把封面迁到独立文件，主文件只保留小元数据。 */
        let mut migrated = false;
        let mut legacy = Vec::new();
        for (entry_key, entry) in data.entries.iter_mut() {
            let Some(row) = entry.as_object_mut() else { continue };
            if let Some(value) = row.remove("customCover") {
                migrated = true;
                let value = value
                    .as_str()
                    .ok_or_else(|| PluginError::internal("本地片库封面字段无效"))?;
                if !value.is_empty() {
                    legacy.push((entry_key.clone(), value.to_string()));
                }
            }
        }
        for (entry_key, value) in &legacy {
            atomic_write(&cover_path(&covers, entry_key), value.as_bytes())?;
        }
        if migrated {
            atomic_write(
                &path,
                &serde_json::to_vec(&data)
                    .map_err(|_| PluginError::internal("无法序列化片库"))?,
            )?;
        }
        Ok(Self {
            path,
            covers,
            data: Mutex::new(data),
        })
    }
    fn read_cover(&self, key: &str) -> Result<Option<String>> {
        match std::fs::read_to_string(cover_path(&self.covers, key)) {
            Ok(value) => Ok((!value.is_empty()).then_some(value)),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
            Err(error) => Err(error.into()),
        }
    }
    fn attach_cover(&self, key: &str, entry: &mut Value) -> Result<()> {
        if let Some(row) = entry.as_object_mut() {
            if let Some(value) = self.read_cover(key)? {
                row.insert("customCover".into(), json!(value));
            }
        }
        Ok(())
    }
    fn write_cover(&self, key: &str, value: &str) -> Result<()> {
        atomic_write(&cover_path(&self.covers, key), value.as_bytes())?;
        Ok(())
    }
    fn remove_cover(&self, key: &str) -> Result<()> {
        match std::fs::remove_file(cover_path(&self.covers, key)) {
            Ok(()) => Ok(()),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Err(error) => Err(error.into()),
        }
    }
    pub fn operation(&self, action: &str, p: &Value) -> Result<Value> {
        let mut lock = self
            .data
            .lock()
            .map_err(|_| PluginError::internal("片库锁不可用"))?;
        let mut data = lock.clone();
        let out = match action {
            "list" => {
                // 每一集的进度随条目一起下发，界面据此判断「看过 / 已看完」。
                /* 老收藏没有 favoritedAt：用 updatedAt 兜底并写回盘，
                   之后打开卡片只会改 updatedAt，不会再把它顶到收藏第一位。 */
                let mut changed = false;
                for entry in data.entries.values_mut() {
                    if entry.get("favorite") == Some(&json!(true)) && entry.get("favoritedAt").is_none() {
                        if let Some(updated) = entry.get("updatedAt").cloned() {
                            entry["favoritedAt"] = updated;
                            changed = true;
                        }
                    }
                }
                if changed {
                    atomic_write(&self.path, &serde_json::to_vec(&data).unwrap())?;
                    /* 同步回内存：否则下一次 put 拿到的是没有 favoritedAt 的旧数据，
                       刚迁移完的条目又会退回用 updatedAt 排序。 */
                    *lock = data.clone();
                }
                let mut entries = data.entries.clone();
                for (entry_key, entry) in entries.iter_mut() {
                    let Some(plugin) = entry["pluginId"].as_str() else { continue };
                    let Some(media) = entry["mediaId"].as_str() else { continue };
                    let rows = episode_progress(&data.progress, plugin, media);
                    if !rows.is_empty() {
                        entry["episodeProgress"] = json!(rows);
                    }
                    self.attach_cover(entry_key, entry)?;
                }
                return Ok(json!(entries.values().collect::<Vec<_>>()));
            }
            "get" => {
                let k = key(&[ident(p, "pluginId")?, ident(p, "mediaId")?]);
                let mut entry = data.entries.get(&k).cloned().unwrap_or(Value::Null);
                if !entry.is_null() {
                    self.attach_cover(&k, &mut entry)?;
                }
                entry
            }
            "sources.get" => {
                let k = key(&[ident(p, "pluginId")?, ident(p, "mediaId")?]);
                let mut rows = Vec::new();
                for other in data.associations.get(&k).into_iter().flatten() {
                    if *other == k { continue; }
                    if let Some(mut entry) = data.entries.get(other).cloned() {
                        self.attach_cover(other, &mut entry)?;
                        rows.push(entry);
                    }
                }
                json!(rows)
            }
            "sources.link" => {
                // Validate the entire pair before changing either entry or its associations.
                let pair = ["from", "to"].map(|side| -> Result<(String, &str, Value)> {
                    let plugin = ident(&p[side], "pluginId")?;
                    let item = model::media_item(p[side]["item"].clone(), true)
                        .map_err(|_| PluginError::invalid(format!("{side} 片库条目无效")))?;
                    let k = key(&[plugin, ident(&item, "id")?]);
                    Ok((k, plugin, item))
                });
                let [from, to] = pair;
                let from = from?;
                let to = to?;
                if from.0 == to.0 {
                    return Err(PluginError::invalid("不能关联同一个来源条目"));
                }
                let mut group = BTreeSet::from([from.0.clone(), to.0.clone()]);
                for k in [&from.0, &to.0] {
                    if let Some(existing) = data.associations.get(k) {
                        group.extend(existing.iter().cloned());
                    }
                }
                for (k, plugin, item) in [from, to] {
                    let entry = data.entries.entry(k).or_insert_with(|| json!({
                        "pluginId":plugin,"mediaId":item["id"],"favorite":false,"tracking":false,"updatedAt":now()
                    }));
                    entry["item"] = item;
                }
                for k in &group {
                    data.associations.insert(k.clone(), group.clone());
                }
                Value::Null
            }
            "put" => {
                let plugin = ident(p, "pluginId")?;
                let mut item = model::media_item(p["item"].clone(), true)
                    .map_err(|_| PluginError::invalid("片库条目无效"))?;
                let id = ident(&item, "id")?.to_string();
                let k = key(&[plugin, &id]);
                let mut entry=data.entries.get(&k).cloned().unwrap_or_else(||json!({"pluginId":plugin,"mediaId":id,"favorite":false,"tracking":false,"updatedAt":now()}));
                /* 详情页写回的是 media.getDetail 的结果，不少插件在那里不返回封面，
                   直接覆盖会把列表里本来有的封面抹掉（收藏/历史就变成只有首字）。
                   新值为空时保留旧值。 */
                for field in ["cover", "backdrop", "preview", "title", "year", "type", "tags", "description", "score", "author", "status"] {
                    let empty = match item.get(field) {
                        None | Some(Value::Null) => true,
                        Some(Value::String(text)) => text.trim().is_empty(),
                        Some(Value::Array(rows)) => rows.is_empty(),
                        _ => false,
                    };
                    if empty {
                        if let Some(old) = entry["item"].get(field) {
                            if !old.is_null() {
                                item[field] = old.clone();
                            }
                        }
                    }
                }
                /* 封面单独存一份在条目顶层，只在拿到真封面时写、永不删除。
                   这样即便以后又有哪条路径用残缺的 item 覆盖，收藏卡也还有图。 */
                if let Some(cover) = item.get("cover").filter(|value| !value.is_null()) {
                    entry["cover"] = cover.clone();
                }
                entry["item"] = item;
                entry["updatedAt"] = json!(now());
                for f in ["favorite", "tracking"] {
                    if let Some(value) = flag(p, f)? {
                        if f == "favorite" {
                            /* 收藏时间只在「从没收藏变成收藏」时写入；取消收藏清掉。
                               打开卡片 / 更新进度只动 updatedAt，不会把收藏顶到最前面。 */
                            if value && entry["favorite"] != true {
                                entry["favoritedAt"] = json!(now());
                            } else if !value {
                                entry.as_object_mut().map(|row| row.remove("favoritedAt"));
                            }
                        }
                        entry[f] = json!(value);
                    }
                }
                /* 用户指定的本地封面（data URI）：存独立文件，传空串表示恢复默认封面。 */
                let mut cover_write = None;
                let mut cover_clear = false;
                if let Some(v) = p.get("customCover") {
                    let value = v
                        .as_str()
                        .ok_or_else(|| PluginError::invalid("customCover 必须为文本"))?;
                    if value.is_empty() {
                        cover_clear = true;
                    } else if !flag(p, "customCoverIfAbsent")?.unwrap_or(false)
                        || self.read_cover(&k)?.is_none()
                    {
                        cover_write = Some(value.to_string());
                    }
                }
                if let Some(v) = p.get("latestLabel") {
                    entry["latestLabel"] = json!(v
                        .as_str()
                        .ok_or_else(|| PluginError::invalid("latestLabel 必须为文本"))?
                        .chars()
                        .take(200)
                        .collect::<String>());
                }
                let progress = episode_progress(&data.progress, plugin, &id);
                if !progress.is_empty() {
                    entry["episodeProgress"] = json!(progress);
                }
                data.entries.insert(k.clone(), entry.clone());
                if let Some(value) = cover_write {
                    self.write_cover(&k, &value)?;
                }
                if cover_clear {
                    self.remove_cover(&k)?;
                }
                atomic_write(
                    &self.path,
                    &serde_json::to_vec(&data)
                        .map_err(|_| PluginError::internal("无法序列化片库"))?,
                )?;
                *lock = data;
                self.attach_cover(&k, &mut entry)?;
                return Ok(entry);
            }
            "progress.set" => {
                let plugin = ident(p, "pluginId")?;
                let media = ident(p, "mediaId")?;
                let playlist = if p.get("playlistId").is_some() {
                    Some(ident(p, "playlistId")?)
                } else {
                    None
                };
                let episode = ident(p, "episodeId")?;
                for field in ["positionSec", "durationSec"] {
                    if (field == "positionSec" || p.get(field).is_some())
                        && !p[field].as_f64().is_some_and(|n| n.is_finite() && n >= 0.0)
                    {
                        return Err(PluginError::invalid(format!("{field} 必须为非负秒数")));
                    }
                }
                let k = key(&[plugin, media]);
                let mut progress = json!({"pluginId":plugin,"mediaId":media,"episodeId":episode,"positionSec":p["positionSec"],"at":now()});
                if let Some(playlist) = playlist {
                    progress["playlistId"] = json!(playlist);
                }
                if let Some(v) = p.get("durationSec") {
                    progress["durationSec"] = v.clone();
                }
                let progress_id = progress_key(p)?;
                // 「已看完」一旦成立就保留：回头重看前几分钟不该把完成状态抹掉。
                let completed = flag(p, "completed")?.unwrap_or(false)
                    || data.progress.get(&progress_id).is_some_and(|old| old["completed"] == true);
                if completed {
                    progress["completed"] = json!(true);
                }
                if let Some(e) = data.entries.get_mut(&k) {
                    e["lastProgress"] = progress.clone();
                    e["updatedAt"] = json!(now());
                } else {
                    return Err(PluginError::invalid("请先保存片库条目"));
                }
                data.progress.insert(progress_id, progress.clone());
                progress
            }
            "progress.get" => data
                .progress
                .get(&progress_key(p)?)
                .cloned()
                .unwrap_or(Value::Null),
            "history.clear" => {
                data.progress.clear();
                for e in data.entries.values_mut() {
                    e.as_object_mut().unwrap().remove("lastProgress");
                }
                Value::Null
            }
            "history.remove" => {
                let items = p["items"].as_array()
                    .ok_or_else(|| PluginError::invalid("items 必须为作品数组"))?;
                if items.is_empty() || items.len() > 500 {
                    return Err(PluginError::invalid("一次选择 1–500 部作品"));
                }
                let selected = items.iter().map(|item| {
                    Ok(key(&[ident(item, "pluginId")?, ident(item, "mediaId")?]))
                }).collect::<Result<BTreeSet<_>>>()?;
                data.progress.retain(|_, progress| {
                    !selected.contains(&key(&[progress["pluginId"].as_str().unwrap(), progress["mediaId"].as_str().unwrap()]))
                });
                for k in selected {
                    if let Some(entry) = data.entries.get_mut(&k) {
                        entry.as_object_mut().unwrap().remove("lastProgress");
                    }
                }
                Value::Null
            }
            _ => return Err(PluginError::new("UNSUPPORTED", "未知片库操作")),
        };
        if !matches!(action, "list" | "get" | "progress.get" | "sources.get") {
            atomic_write(&self.path, &serde_json::to_vec(&data).unwrap())?;
            *lock = data;
        }
        Ok(out)
    }
}

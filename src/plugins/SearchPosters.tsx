import { useState } from "react";
import { IHeartF, IPlayF } from "../icons";
import { mayPreview, useAssetUrls } from "./MediaCards";
import CardPreview from "./CardPreview";
import { cardMinFor, cardRatioFor, coverFitFor, ratioCss, useHost } from "./HostContext";
import { useStore } from "../store";
import type { SearchHit } from "./searchModel";

const count = (n: number) => n >= 10000 ? `${(n / 10000).toFixed(1).replace(/\.0$/, "")}万` : String(n);
type Poster = { hit: SearchHit; group: SearchHit[]; index: number };

// Reuses the historical WaterfallCard presentation; each plugin prepares its own protected images in a batch.
function SourcePosters({ pluginId, posters, name, open, previewing, activate }: {
  pluginId: string; posters: Poster[]; name: string; open: (group: SearchHit[], play?: boolean) => void;
  previewing: string[]; activate: (v: SearchHit["item"], group: SearchHit[], play?: boolean) => void;
}) {
  const urls = useAssetUrls(pluginId, posters.flatMap(p => p.hit.item.cover ? [p.hit.item.cover] : []));
  const host = useHost();
  const cardRatio = cardRatioFor(host.prefs, pluginId), ratio = ratioCss(cardRatio), fit = coverFitFor(cardRatio);
  let imageIndex = 0;
  return <>{posters.map(({ hit: { item: v }, group, index }) => {
    const preview = previewing.includes(v.id);
    const cover = v.cover ? urls[imageIndex++] : undefined;
    const badge = v.badge || (v.status === "finished" ? "已完结" : v.episodeCount ? `更新至${v.episodeCount}集` : "");
    const plays = v.stats?.plays ?? v.stats?.hot;
    const sources = new Set(group.map(h => h.pluginId)).size;
    return <button key={v.id} onClick={() => activate(v, group)} style={{ order: index, "--hg-card-ratio": ratio } as React.CSSProperties}
      aria-label={preview ? `${v.title} · 预览中，再次点击打开` : v.title}
      className="legacy-search-poster relative w-full overflow-hidden text-left bg-s1 elev-1 pressable block rounded-(--r-sm)">
      <div className="hg-card-cover bg-s2 rounded-(--r-sm)" data-fit={fit}>
      {cover ? <>{fit === "contain" && <img src={cover} alt="" aria-hidden="true" loading="lazy" className="hg-cover-fill absolute inset-0 w-full h-full object-cover" />}<img src={cover} alt="" loading="lazy" className="absolute inset-0 w-full h-full object-cover" onError={e => { e.currentTarget.style.visibility = "hidden"; }}/></>
        : <span className="absolute inset-0 grid place-items-center text-mut text-3xl">{v.title.slice(0, 2)}</span>}

      {badge && <span className="absolute top-1.5 left-1.5 px-1.5 py-0.5 rounded-md text-[9px] font-bold brand-grad elev-1">{badge}</span>}
      {plays !== undefined && <span className="absolute top-1.5 right-1.5 flex items-center gap-0.5 px-1.5 py-0.5 rounded-md bg-black/45 backdrop-blur-sm text-[9px] font-semibold text-white/90"><IPlayF size={9}/>{count(plays)}</span>}
      {preview && <CardPreview pluginId={pluginId} mediaId={v.id} onNotSingle={() => activate(v, group, false)} />}
      </div>
      <div className="px-1 pb-2 pt-1.5">
        <div className="font-semibold text-on search-result-title" title={v.title}>{v.title}</div>
        {(v.year || v.tags?.length) && <p className="search-result-meta" title={[v.year, ...(v.tags || [])].filter(Boolean).join(" · ")}>{[v.year, ...(v.tags || []).slice(0, 3)].filter(Boolean).join(" · ")}</p>}
        <div className="flex items-center justify-between gap-1 mt-1">
          <span className="text-[11px] text-mut truncate" title={`${v.author?.name || name}${sources > 1 ? ` · ${sources} 个来源` : ""}`}>{v.author?.name || name}{sources > 1 ? ` · ${sources} 个来源` : ""}</span>
          {v.stats?.likes !== undefined && <span className="flex shrink-0 items-center gap-0.5 text-[11px] text-mut"><IHeartF size={10}/>{count(v.stats.likes)}</span>}
        </div>
        <div className="search-result-badges"><span>{name}{sources>1?` · ${sources} 个来源`:""}</span>{badge&&<span>{badge}</span>}</div>
      </div>
    </button>;
  })}</>;
}

export default function SearchPosters({ groups, names, open, viewMode = "grid" }: { viewMode?: "grid" | "detail"; groups: SearchHit[][]; names: Record<string, string>; open: (group: SearchHit[], play?: boolean) => void }) {
  // 搜索结果卡片也支持「点一次静音预览、再点一次播放」，多张可同时预览。
  // 判定复用分类页的 mayPreview：源里 episodeCount 大多为空，只有明确多集的才跳过预览。
  const [previewing, setPreviewing] = useState<string[]>([]);
  const host = useHost(), app = useStore();
  const activate = (v: SearchHit["item"], group: SearchHit[], play = true) => {
    if (previewing.includes(v.id)) { setPreviewing([]); open(group, play); return; }
    if (mayPreview(v)) { setPreviewing(old => [...old, v.id]); return; }
    setPreviewing([]); open(group);
  };
  const batches = new Map<string, Poster[]>();
  groups.forEach((group, index) => {
    const hit = group.find(h => h.item.cover) || group[0];
    batches.set(hit.pluginId, [...batches.get(hit.pluginId) || [], { hit, group, index }]);
  });
  // 每个源单独一层网格，列宽按「这个源自己的封面比例」算。以前整页统一用全局比例
  // （默认 16:9 → 356px），2:3 的源也被铺成 356px，竖版卡片就比分类页大一圈。
  // 分组不会打乱顺序：groups 本来就是按源依次合并出来的。
  return <div className={`refined-results-stack refined-results-${viewMode}`}>{[...batches].map(([pluginId, posters]) => {
    const min = cardMinFor(app.cardSize, cardRatioFor(host.prefs, pluginId));
    return <div key={pluginId} className="legacy-search-grid" style={{ "--hg-card-min": `${min}px` } as React.CSSProperties}>
      <SourcePosters pluginId={pluginId} posters={posters} name={names[pluginId]} open={open} previewing={previewing} activate={activate}/>
    </div>;
  })}</div>;
}

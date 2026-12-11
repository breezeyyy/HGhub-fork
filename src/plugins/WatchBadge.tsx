import { useEffect, useMemo } from "react";
import { libraryKey, useHost, type LibraryEntry } from "./HostContext";
import type { MediaItem } from "./protocol";
import type { EpisodeProgress } from "./watchStatus";
import { workStatus, type WatchStatus } from "./watchStatus";
import "./watch-status.css";

export const watchLabel = { watched: "看过", completed: "已看完" };

/** 空数组代表「这一条没有分集明细」，此时仍要用 lastProgress 判断看过/看完。 */
export function progressList(entry: LibraryEntry | undefined): EpisodeProgress[] {
  if (entry?.episodeProgress?.length) return entry.episodeProgress;
  return entry?.lastProgress ? [entry.lastProgress] : [];
}

export function WatchBadge({ status, placement = "poster" }: { status?: WatchStatus; placement?: "poster" | "episode" | "inline" }) {
  return status && <b className={`hg-watch-badge hg-watch-badge--${placement}`} data-watch-status={status}>{watchLabel[status]}</b>;
}

export function useWorkWatchStatus() {
  const { library, watchMetadata } = useHost();
  const entries = useMemo(() => new Map(library.map(entry => [libraryKey(entry.pluginId, entry.mediaId), entry])), [library]);
  return (pluginId: string, item: MediaItem): WatchStatus | undefined => {
    const key = libraryKey(pluginId, item.id);
    const entry = entries.get(key);
    const metadata = watchMetadata[key];
    const count = Math.max(item.episodeCount || 0, metadata?.count || 0, entry?.item.episodeCount || 0);
    if (!entry?.lastProgress) return;
    return workStatus(metadata?.catalogue, progressList(entry), count,
      item.type !== "series" && item.type !== "anime" && item.type !== "variety");
  };
}

export function useObserveWatchCounts(hits: { pluginId: string; item: MediaItem }[]) {
  const { library, observeWatchMetadata } = useHost();
  const watched = useMemo(() => new Set(library.filter(entry => entry.lastProgress)
    .map(entry => libraryKey(entry.pluginId, entry.mediaId))), [library]);
  const observations = hits.filter(({ pluginId, item }) => item.episodeCount && watched.has(libraryKey(pluginId, item.id)));
  const signature = JSON.stringify(observations.map(({ pluginId, item }) => [pluginId, item.id, item.episodeCount]));
  useEffect(() => { if (observations.length) observeWatchMetadata(observations); }, [signature, observeWatchMetadata]);
}

import { useEffect, useRef, useState } from "react";
import { fmtTime } from "../format";
import { useSeekInput } from "../useSeekInput";
import { useSeekThumbnail, type SeekPreviewSource } from "./SeekPreview";
import QualityMenu, { type QualityOption, type LineOption } from "./QualityMenu";
import { IPip, IHeart, IHeartF, IList, IMore, ICheck, ICompress, IExpand, ILockF, INext, IPauseF, IPlayF, IVol, IVolMute, IRotate } from "../icons";

type Props = {
  favorite?: boolean; onFavorite?: () => void;
  mobile?: boolean; onEpisodes?: () => void; onMore?: () => void;
  paused: boolean;
  time: number;
  duration: number;
  buffered?: number;
  bufferedRanges?: [number, number][];
  rate: number;
  muted: boolean;
  volume: number;
  theater?: boolean;
  fullscreen?: boolean;
  visible?: boolean;
  seekEnabled?: boolean;
  seekKey?: string;
  nextDisabled?: boolean;
  nextTitle?: string;
  onToggle: () => void;
  onSeek: (t: number, source?: string) => void;
  onSeekInteraction?: (phase: string, input: string, target: number, pointerTarget?: number) => void;
  onRate: (r: number) => void;
  onMute: () => void;
  onVolume: (v: number) => void;
  onPip: () => void;
  onLock: () => void;
  rotation?: number; onRotate?: () => void;
  onTheater?: () => void;
  onFullscreen: () => void;
  onNext?: () => void; onPrevious?: () => void;
  /** 悬浮预览的取帧来源；不传就只有时间提示，不抓画面。 */
  preview?: SeekPreviewSource | null;
  /** 控制条上直接显示当前画质，点一下弹小窗切换，不用进抽屉。 */
  qualityLabel?: string;
  qualityChoices?: QualityOption[]; qualitySelected?: string; onQualitySelect?: (key: number | "auto") => void;
  lineChoices?: LineOption[]; lineSelected?: string; onLineSelect?: (id: string) => void;
  qualityNote?: string;
};

const clock = (s: number) => fmtTime(Math.max(0, s || 0)).padStart(5, "0");

export default function PlayerControls({
  favorite=false, onFavorite, mobile=false, onEpisodes, onMore, paused, time, duration, bufferedRanges = [], rate, muted, volume, theater = false, fullscreen = false,
  visible = true, seekEnabled = true, seekKey, nextDisabled = false, nextTitle = "下一个", onToggle, onSeek, onSeekInteraction, onRate, onMute, onVolume, onPip, onLock, rotation = 0, onRotate, onTheater, onFullscreen, onNext, onPrevious, preview = null,
  qualityLabel, qualityChoices, qualitySelected, onQualitySelect, lineChoices, lineSelected, onLineSelect, qualityNote,
}: Props) {
  const [speedOpen, setSpeedOpen] = useState(false), [qualityOpen, setQualityOpen] = useState(false);
  const boxRef = useRef<HTMLDivElement>(null), qualityRef = useRef<HTMLDivElement>(null);
  const seek = useSeekInput({ time, duration, enabled: seekEnabled, resetKey: seekKey, onInteraction: onSeekInteraction,
    onSeek: (target, input) => onSeek(target, `desktop_${input}`) });
  const thumb = useSeekThumbnail(mobile ? null : preview, duration);
  const pct = duration ? Math.min(100, (seek.time / duration) * 100) : 0;

  useEffect(() => {
    if (!speedOpen) return;
    const outside = (e: PointerEvent) => { if (!boxRef.current?.contains(e.target as Node)) setSpeedOpen(false); };
    document.addEventListener("pointerdown", outside);
    return () => document.removeEventListener("pointerdown", outside);
  }, [speedOpen]);
  /* 画质小窗：点按钮开合，点外面 / Esc 关；选完自动收起。 */
  useEffect(() => {
    if (!qualityOpen) return;
    const outside = (e: PointerEvent) => { if (!qualityRef.current?.contains(e.target as Node)) setQualityOpen(false); };
    const escape = (e: KeyboardEvent) => { if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); setQualityOpen(false); } };
    document.addEventListener("pointerdown", outside, true);
    document.addEventListener("keydown", escape, true);
    return () => { document.removeEventListener("pointerdown", outside, true); document.removeEventListener("keydown", escape, true); };
  }, [qualityOpen]);

  return (
    <div ref={boxRef} className={`desktop-controls ${mobile?"hg-mobile-controls":""} ${fullscreen ? "is-fullscreen" : ""} ${visible ? "" : "is-hidden"}`}
      onPointerDown={(e) => e.stopPropagation()}>
      {!mobile&&<div className="hg-player-times"><span>{clock(seek.time)}</span><span>{clock(duration)}</span></div>}
      <div className={`desktop-seek ${seekEnabled ? "is-seekable" : ""}`}
        onPointerMove={(e) => {
          if (!seekEnabled || mobile) return;
          const rect = e.currentTarget.getBoundingClientRect();
          if (rect.width) thumb.move(Math.min(1, Math.max(0, (e.clientX - rect.left) / rect.width)));
        }}
        onPointerLeave={() => thumb.leave()}>
        <div className="desktop-seek-track">
          {duration > 0 && bufferedRanges.map(([start, end], i) => end > start && (
            <span key={i} className="desktop-seek-buffered" style={{
              left: `${Math.max(0, Math.min(1, start / duration)) * 100}%`,
              width: `${Math.max(0, Math.min(1, (end - start) / duration)) * 100}%`,
            }} />
          ))}
          <span className="desktop-seek-played" style={{ width: `${pct}%` }} />
        </div>
        <input aria-label="播放进度" type="range" {...seek.inputProps} />
        {thumb.hover && !mobile && (
          <div className="desktop-seek-preview" style={{ left: `clamp(85px, ${thumb.hover.ratio * 100}%, calc(100% - 85px))` }}>
            <div className="desktop-seek-preview-frame">
              {thumb.hover.image ? <img src={thumb.hover.image} alt="" /> : <span aria-hidden="true" />}
            </div>
            <b>{fmtTime(thumb.hover.time)}</b>
          </div>
        )}
      </div>

      {mobile ? <div className="hg-mobile-control-row">{onRotate&&<button aria-label={`旋转画面，当前 ${rotation}°`} onClick={onRotate}><IRotate size={22}/></button>}<button aria-label="锁定播放控制" onClick={onLock}><ILockF size={22}/></button><button aria-label="全屏" onClick={onFullscreen}><IExpand size={24}/></button></div> : <div className="desktop-control-row">
        {(onEpisodes || onPrevious) && <button className="player-control" aria-label="上一集" data-tooltip="上一集 PageUp" disabled={!onPrevious} onClick={onPrevious}><INext size={18} className="rotate-180"/></button>}
        <button className="player-control primary-play" aria-label={paused ? "播放" : "暂停"} data-tooltip={paused ? "播放 Space" : "暂停 Space"} onClick={onToggle}>
          {paused ? <IPlayF size={19} /> : <IPauseF size={18} />}
        </button>
        {onNext && (
          <button className="player-control" aria-label={nextTitle} data-tooltip={nextTitle} disabled={nextDisabled} onClick={onNext}>
            <INext size={18} strokeWidth={1.7} />
          </button>
        )}

        <div className="player-control-spacer" />
        {!mobile && <div className="player-quality-slot" ref={qualityRef}>
          <button className={`player-control player-quality ${qualityOpen ? "is-open" : ""}`} aria-label="画质与线路" aria-expanded={qualityOpen}
            data-tooltip="画质与线路" onClick={() => setQualityOpen(v => !v)}>{qualityLabel || "画质"}</button>
          {qualityOpen && <div className="player-quality-pop" role="dialog" aria-label="画质与线路">
            <div className="player-quality-pop-head"><strong>画质与线路</strong><button aria-label="关闭" onClick={() => setQualityOpen(false)}>×</button></div>
            <QualityMenu
              qualities={qualityChoices?.length ? qualityChoices : [{ key: "current", label: qualityLabel || "当前清晰度", tag: "当前", disabled: true }]}
              currentQuality={qualityChoices?.length ? (qualitySelected || "auto") : "current"}
              onQuality={key => { onQualitySelect?.(key === "auto" ? "auto" : Number(key)); setQualityOpen(false); }}
              lines={lineChoices?.length ? lineChoices : [{ id: "default", label: "主线" }]}
              currentLine={lineChoices?.length ? (lineSelected || lineChoices[0].id) : "default"}
              onLine={id => { onLineSelect?.(id); setQualityOpen(false); }}
              note={qualityNote}/>
          </div>}
        </div>}
        <div className="player-speed-slot">
          <button className={`player-control player-speed ${rate !== 1 ? "is-on" : ""}`} aria-label="倍速" aria-expanded={speedOpen}
            data-tooltip="播放速度" onClick={() => setSpeedOpen((v) => !v)}>
            {Number.isInteger(rate) ? rate.toFixed(1) : rate}x
          </button>
          {speedOpen && (
            <div className="player-speed-menu" role="menu">
              <span className="player-menu-title">播放速度</span>
              {[0.5, 0.75, 1, 1.25, 1.5, 2].map((v) => (
                <button key={v} role="menuitemradio" aria-checked={rate === v} onClick={() => { onRate(v); setSpeedOpen(false); }}>
                  <span>{v === 1 ? "正常" : `${v}x`}</span>{rate === v && <ICheck size={14} />}
                </button>
              ))}
            </div>
          )}
        </div>
        <div className="player-volume">
          <button className="player-control" aria-label={muted ? "开启声音" : "静音"} data-tooltip="静音 M" onClick={onMute}>
            {muted || volume === 0 ? <IVolMute size={20} strokeWidth={1.6} /> : <IVol size={20} strokeWidth={1.6} />}
          </button>
          <div className="player-volume-slider">
            <input aria-label="音量" type="range" min={0} max={1} step={0.01} value={muted ? 0 : volume}
              style={{ "--fill": `${(muted ? 0 : volume) * 100}%` } as React.CSSProperties}
              onChange={(e) => onVolume(Number(e.target.value))} />
          </div>
        </div>
        <button className="player-control" aria-label="画中画" data-tooltip="画中画" onClick={onPip}><IPip size={20}/></button>
        <button className="player-control" aria-label="锁定播放控制" data-tooltip="锁定播放控制" onClick={onLock}><ILockF size={18}/></button>
        {onFavorite&&<button className={`player-control ${favorite?"is-on":""}`} aria-label={favorite?"取消本地收藏":"本地收藏"} aria-pressed={favorite} data-tooltip={favorite?"取消收藏":"收藏"} onClick={onFavorite}>{favorite?<IHeartF size={20}/>:<IHeart size={20}/>}</button>}
        {onEpisodes&&<button className="player-control" aria-label="选集" data-tooltip="选集 E" onClick={onEpisodes}><IList size={21}/></button>}
        {onRotate&&<button className="player-control" aria-label={`旋转画面，当前 ${rotation}°`} data-tooltip={`旋转画面 R · ${rotation}°`} onClick={onRotate}><IRotate size={19} strokeWidth={1.6}/></button>}
        <button className="player-control" aria-label={fullscreen ? "退出全屏" : "全屏"} data-tooltip={fullscreen ? "退出全屏 Esc" : "全屏 F"} onClick={onFullscreen}>
          {fullscreen ? <ICompress size={19} strokeWidth={1.6} /> : <IExpand size={19} strokeWidth={1.6} />}
        </button>
        <button className="player-control" aria-label="更多" data-tooltip="更多" onClick={onMore}><IMore size={22}/></button>
      </div>}
    </div>
  );
}

/** 秒 → 时间文本：不足 1 小时显示 M:SS，满 1 小时显示 H:MM:SS。 */
export const fmtTime = (value: number) => {
  const s = Math.max(0, Math.floor(Number.isFinite(value) ? value : 0));
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = s % 60;
  const mm = m.toString().padStart(2, "0"), ss = sec.toString().padStart(2, "0");
  return h > 0 ? `${h}:${mm}:${ss}` : `${m}:${ss}`;
};

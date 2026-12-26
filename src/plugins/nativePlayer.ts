import { invoke, isTauri } from "@tauri-apps/api/core";
import { platform } from "../environment";

/** 安卓 Media3 原生播放桥（NativePlayerPlugin.kt）。桌面/网页端永远不可用。 */
export type NativePhase = "idle" | "buffering" | "ready" | "ended";

export interface NativeRect { left: number; top: number; width: number; height: number }

export interface NativePlacement {
  rect: NativeRect;
  dpr: number;
  fit: "contain" | "cover" | "fill";
  scale: number;
  panX: number;
  panY: number;
  rotation: number;
}

export interface NativeOpenArgs extends NativePlacement {
  id: string;
  url: string;
  sessionId: string;
  version: number;
  format: string;
  start: number;
  volume: number;
  rate: number;
  autoPlay: boolean;
}

export interface NativeState {
  exists: boolean;
  phase: NativePhase;
  playing: boolean;
  playWhenReady: boolean;
  position: number;
  duration: number;
  bufferedStart: number;
  bufferedEnd: number;
  videoWidth: number;
  videoHeight: number;
  error: string;
}

type NativeAction = "available" | "open" | "update" | "control" | "state" | "release";

export function isAndroidApp(): boolean {
  return platform === "android" && isTauri();
}

function call<T>(action: NativeAction, args: Record<string, unknown>): Promise<T> {
  return invoke<T>("native_player_call", { action, args });
}

let probed: Promise<boolean> | null = null;

/** 探测一次并缓存：插件/Media3 可用才会启用原生播放，失败时页面自动走 WebView 播放。 */
export function nativePlayerSupported(): Promise<boolean> {
  if (!isAndroidApp()) return Promise.resolve(false);
  if (!probed) {
    probed = call<boolean>("available", {}).then((value) => value === true).catch(() => false);
  }
  return probed;
}

export const nativePlayerOpen = (args: NativeOpenArgs) => call<void>("open", { ...args });
export const nativePlayerUpdate = (args: { id: string } & Partial<NativePlacement>) => call<void>("update", args);
export const nativePlayerControl = (id: string, action: "play" | "pause" | "seek" | "rate" | "volume", value?: number) =>
  call<void>("control", value === undefined ? { id, action } : { id, action, value });
export const nativePlayerState = (id: string) => call<NativeState>("state", { id });
export const nativePlayerRelease = (id: string) => call<void>("release", { id });

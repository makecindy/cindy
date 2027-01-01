import { requireOptionalNativeModule } from "expo-modules-core";
import type { AgentNetIceServer, AgentNetRtcIceTransportPolicy, AgentNetRtcRoute } from "@cindy/agent-net/portable";

export type DeviceThermalState = "nominal" | "fair" | "serious" | "critical" | "unknown";

export type NativeRtcEvent = { id: string } & (
  | { type: "open" | "route"; route: AgentNetRtcRoute; pairType?: string; pairGeneration?: number }
  | { type: "datagram"; frame: Uint8Array }
  | { type: "writable"; ok: boolean }
  | { type: "closed"; reason?: string }
);

interface NativeAgentNetRtc {
  rtcOffer(id: string, servers: readonly AgentNetIceServer[]): Promise<string>;
  rtcOfferWithPolicy?(
    id: string,
    servers: readonly AgentNetIceServer[],
    iceTransportPolicy: AgentNetRtcIceTransportPolicy,
  ): Promise<string>;
  rtcAnswer(id: string, sdp: string): Promise<void>;
  rtcSend(id: string, frame: Uint8Array): boolean;
  rtcClose(id: string): void;
  rtcSuspend(scope: string): void;
  rtcSetUploadState?(id: string, state: "none" | "pending" | "granted"): boolean;
  addListener(name: "onAgentNetRtc", listener: (event: NativeRtcEvent) => void): { remove(): void };
}

export const remotePresentation = requireOptionalNativeModule<{
  nativeVideo?: boolean;
  thermalState?(): DeviceThermalState | null;
  readClipboard?(): Promise<string>;
  writeClipboard?(json: string): Promise<void>;
  clipboardVersion?(): Promise<string>;
  syncClipboard?(json: string, version: string): Promise<string>;
  rotate?(landscape: boolean): Promise<void>;
  keyFeedback?(): Promise<void>;
  keyFeedbackForSkin?(skin: string, code: string): Promise<void>;
  playback(enabled: boolean): Promise<void>;
} & Partial<NativeAgentNetRtc>>("CindyRemotePresentation");

export function readNativeThermalState(): DeviceThermalState | null {
  if (!remotePresentation || typeof remotePresentation.thermalState !== "function") return null;
  try {
    const value = remotePresentation.thermalState();
    return value === "nominal" || value === "fair" || value === "serious" || value === "critical" || value === "unknown"
      ? value
      : null;
  } catch {
    return null;
  }
}

export function getNativeAgentNetRtc(): NativeAgentNetRtc | undefined {
  if (remotePresentation && typeof remotePresentation.rtcOffer === "function" &&
    typeof remotePresentation.rtcAnswer === "function" && typeof remotePresentation.rtcSend === "function" &&
    typeof remotePresentation.rtcClose === "function" && typeof remotePresentation.rtcSuspend === "function" &&
    typeof remotePresentation.addListener === "function") return remotePresentation as NativeAgentNetRtc;
  return undefined;
}

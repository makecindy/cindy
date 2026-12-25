import type { ReactNode } from "react";
import {
  isInputHandoffDeviceCode,
  type InputHandoffSnapshot,
  type InputHandoffValues,
} from "@cindy/device-link";
import { inputHandoffTextFields } from "./inputHandoffNative";
import type { InputHandoffQrView } from "./useInputHandoffQr";

export const INPUT_HANDOFF_COMPACT_HEIGHT = 760;

export interface InputHandoffQrSheet {
  view: InputHandoffQrView;
  onOpen(): void;
  onShare(): void;
  verification?: { refresh(): void; cancel(): void };
  onCopy(): void;
  notice: string | null;
}

export interface InputHandoffSheetProps {
  visible: boolean;
  snapshot: InputHandoffSnapshot;
  stepKey: string;
  draft: InputHandoffValues;
  busy: boolean;
  error: string | null;
  embedded: ReactNode;
  onChange(id: string, value: string): void;
  onSubmit(): void;
  onDone(): void;
  onPicture(): void;
  onLiveView?(): void;
  qr: InputHandoffQrSheet | null;
  onClose(): void;
}

export function inputHandoffSheetMode(snapshot: InputHandoffSnapshot): "qr" | "picture" | "code" | "fields" {
  if (snapshot.picture && snapshot.qr === "scan") return "qr";
  if (snapshot.picture) return "picture";
  if (isInputHandoffDeviceCode(snapshot.deviceCode) && inputHandoffTextFields(snapshot).length === 0) return "code";
  return "fields";
}

export function inputHandoffWarnings(snapshot: InputHandoffSnapshot, t: (key: string) => string): string[] {
  const out: string[] = [];
  if (snapshot.source.warning) out.push(t(`interaction.inputHandoff.originWarning.${snapshot.source.warning}`));
  if (snapshot.agentPicture) out.push(t("interaction.inputHandoff.agentPicture"));
  else if (snapshot.agentControlled) out.push(t("interaction.inputHandoff.agentControlled"));
  if (snapshot.remoteInput !== true) out.push(t("interaction.inputHandoff.remoteUnavailable"));
  if (snapshot.failure && !snapshot.terminal) out.push(t(`interaction.inputHandoff.failure.${snapshot.failure}`));
  return out;
}

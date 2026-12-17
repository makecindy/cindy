import { remoteDesktopRequiresEncryption } from "@cindy/device-link";

export type ControlFailureAction =
  | "release"
  | "ignore"
  | "rebuild";

const CONTROL_LOSS_CODES = new Set([
  "DESKTOP_VIEW_ONLY",
  "DESKTOP_INPUT_UNAVAILABLE",
]);

const UNKNOWN_OUTCOME_CODES = new Set([
  "INVOKE_TIMEOUT",
  "DESKTOP_INPUT_BUSY",
]);

export function remoteDesktopErrorCode(cause: unknown): string | undefined {
  const message = cause instanceof Error ? cause.message : String(cause);
  const code =
    cause &&
    typeof cause === "object" &&
    "code" in cause &&
    typeof cause.code === "string"
      ? cause.code
      : message.match(
          /\b(?:DESKTOP|CHANNEL|DEVICE|INVOKE|REMOTE|ACCESS)_[A-Z_]+\b/,
        )?.[0];
  if (remoteDesktopRequiresEncryption(code, message)) return "DESKTOP_ENCRYPTION_REQUIRED";
  return code && /^[A-Z_]+$/.test(code) ? code : undefined;
}

export function controlFailureAction(cause: unknown): ControlFailureAction {
  const code = remoteDesktopErrorCode(cause);
  if (code === undefined) return "rebuild";
  if (CONTROL_LOSS_CODES.has(code)) return "release";
  if (UNKNOWN_OUTCOME_CODES.has(code)) return "ignore";
  return "rebuild";
}

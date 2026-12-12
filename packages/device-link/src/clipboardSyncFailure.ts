const RETRY_MS = 1500;
const MAX_BACKOFF_MS = 5000;
const TRANSIENT_CODES = new Set([
  "CLIPBOARD_CONFLICT",
  "CLIPBOARD_NOT_ALLOWED",
  "CLIPBOARD_EXPIRED",
  "DESKTOP_BUSY",
  "DESKTOP_CLIPBOARD_BUSY",
  "DESKTOP_CLIPBOARD_UNAVAILABLE",
  "DESKTOP_DISPLAY_BUSY",
  "DESKTOP_INPUT_BUSY",
]);

export interface ClipboardSyncFailure {
  code: string;
  notice: string | null;
  delay: number | null;
  transient: boolean;
}

export function clipboardSyncErrorCode(error: unknown): string {
  const value = error instanceof Error ? error.message : String(error);
  const code =
    error && typeof error === "object" && "code" in error
      ? String(error.code)
      : "";
  return (
    (value + " " + code).match(/\b(?:CLIPBOARD|PASTE)_[A-Z_]+\b/)?.[0] ??
    (code + " " + value).match(
      /\b(?:CLIPBOARD|DESKTOP|INVOKE|PASTE|ERR|E)_[A-Z_]+\b/,
    )?.[0] ??
    "UNKNOWN"
  );
}

export function clipboardSyncFailure(
  error: unknown,
  failures: number,
): ClipboardSyncFailure {
  const code = clipboardSyncErrorCode(error);
  if (
    code !== "CLIPBOARD_NOT_ALLOWED" &&
    /PERMISSION|DENIED|NOT_ALLOWED/.test(code)
  )
    return {
      code,
      notice: "clipboardSyncPermission",
      delay: null,
      transient: false,
    };
  if (code.endsWith("_CHANGED") || TRANSIENT_CODES.has(code))
    return {
      code,
      notice: null,
      delay: RETRY_MS,
      transient: true,
    };
  return {
    code,
    notice: null,
    delay: Math.min(MAX_BACKOFF_MS, RETRY_MS * 2 ** Math.min(failures, 2)),
    transient: false,
  };
}

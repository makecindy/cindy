/**
 * Lightweight same-account remote desktop thumbnail protocol for the multi-device
 * monitor wall and mobile frame handoff.
 *
 * Security & privacy contract:
 *  - Same-account only: never exposed to shared-task guests or provider-share invitees.
 *  - Zero pixel leakage: when remote desktop is disabled, host screen is locked,
 *    privacy screen / away cover is up, or screen recording permission is missing,
 *    the host never captures pixels and returns a structured status without dataBase64.
 *  - Bounded payload: max 640px wide, max 480px tall, max 80 KiB raw bytes, so one
 *    reply stays comfortably within a single Device Link / Agent-Net reliable chunk.
 *  - Graceful downgrade: older hosts that do not recognize this channel return
 *    CHANNEL_NOT_ALLOWED; viewers show an upgrade hint on that device card only.
 */

export const REMOTE_DESKTOP_THUMBNAIL_CHANNEL =
  "device-link:remote-desktop:thumbnail:v1";

export const REMOTE_DESKTOP_THUMBNAIL_MAX_WIDTH = 640;
export const REMOTE_DESKTOP_THUMBNAIL_MIN_WIDTH = 160;
export const REMOTE_DESKTOP_THUMBNAIL_MAX_HEIGHT = 480;
/** Max raw encoded image size in bytes (80 KiB). */
export const REMOTE_DESKTOP_THUMBNAIL_MAX_BYTES = 80 * 1024;
/** Max base64 characters corresponding to 80 KiB raw bytes. */
export const REMOTE_DESKTOP_THUMBNAIL_MAX_BASE64_CHARS =
  Math.ceil(REMOTE_DESKTOP_THUMBNAIL_MAX_BYTES / 3) * 4;
/** Fast-fail invoke timeout for thumbnail probes. */
export const REMOTE_DESKTOP_THUMBNAIL_TIMEOUT_MS = 10_000;
/** Default foreground monitor-wall polling cadence (within 6-10s budget). */
export const REMOTE_DESKTOP_THUMBNAIL_DEFAULT_INTERVAL_MS = 8_000;
export const REMOTE_DESKTOP_THUMBNAIL_MIN_INTERVAL_MS = 6_000;
export const REMOTE_DESKTOP_THUMBNAIL_MAX_INTERVAL_MS = 10_000;
/** Max parallel thumbnail requests across online devices. */
export const REMOTE_DESKTOP_THUMBNAIL_MAX_CONCURRENCY = 4;

export type RemoteDesktopThumbnailFormat = "jpeg" | "webp";

export type RemoteDesktopThumbnailStatus =
  | "ok"
  | "disabled"
  | "locked"
  | "privacy-covered"
  | "sensitive-handoff"
  | "permission-required"
  | "unavailable";

export interface RemoteDesktopThumbnailScreenTarget {
  plugin: string;
  id: string;
  pluginIdentity?: string;
}

export interface RemoteDesktopThumbnailRequest {
  version: 1;
  maxWidth: number;
  format: RemoteDesktopThumbnailFormat;
  displayId?: string;
  screen?: RemoteDesktopThumbnailScreenTarget;
}

/** Safe, secret-free attention counts surfaced alongside a device thumbnail. */
export interface RemoteDesktopThumbnailAttention {
  pendingHandoffCount: number;
  pendingInteractionCount?: number;
  /** True when the host currently has a password/OTP input-handoff waiting for the owner. */
  activeHandoffPassword?: boolean;
}

export interface RemoteDesktopThumbnailOkResponse {
  version: 1;
  status: "ok";
  format: RemoteDesktopThumbnailFormat;
  dataBase64: string;
  width: number;
  height: number;
  capturedAt: string;
  displayId?: string;
  displayCount?: number;
  attention?: RemoteDesktopThumbnailAttention;
}

export interface RemoteDesktopThumbnailBlockedResponse {
  version: 1;
  status: Exclude<RemoteDesktopThumbnailStatus, "ok">;
  capturedAt: string;
  attention?: RemoteDesktopThumbnailAttention;
}

export type RemoteDesktopThumbnailResponse =
  | RemoteDesktopThumbnailOkResponse
  | RemoteDesktopThumbnailBlockedResponse;

const BLOCKED_STATUSES: ReadonlySet<string> = new Set([
  "disabled",
  "locked",
  "privacy-covered",
  "sensitive-handoff",
  "permission-required",
  "unavailable",
]);

const BASE64_PATTERN = /^[A-Za-z0-9+/]+={0,2}$/;

export function decodedBase64ByteLength(base64: string): number {
  const len = base64.length;
  if (len === 0 || len % 4 !== 0) return -1;
  if (!BASE64_PATTERN.test(base64)) return -1;
  let padding = 0;
  if (base64.endsWith("==")) padding = 2;
  else if (base64.endsWith("=")) padding = 1;
  return (len / 4) * 3 - padding;
}

/**
 * Normalizes and validates an incoming thumbnail request on the host.
 * Always clamps maxWidth into [160, 640] so no viewer can request oversized frames.
 */
export function parseRemoteDesktopThumbnailRequest(
  value: unknown,
): RemoteDesktopThumbnailRequest {
  if (value === undefined || value === null) {
    return {
      version: 1,
      maxWidth: REMOTE_DESKTOP_THUMBNAIL_MAX_WIDTH,
      format: "jpeg",
    };
  }
  if (typeof value !== "object" || Array.isArray(value)) {
    throw new Error("INVALID_REQUEST");
  }
  const raw = value as Record<string, unknown>;
  if (raw.version !== undefined && raw.version !== 1) {
    throw new Error("INVALID_REQUEST");
  }
  let maxWidth = REMOTE_DESKTOP_THUMBNAIL_MAX_WIDTH;
  if (raw.maxWidth !== undefined) {
    if (
      typeof raw.maxWidth !== "number" ||
      !Number.isFinite(raw.maxWidth) ||
      raw.maxWidth <= 0
    ) {
      throw new Error("INVALID_REQUEST");
    }
    maxWidth = Math.min(
      REMOTE_DESKTOP_THUMBNAIL_MAX_WIDTH,
      Math.max(REMOTE_DESKTOP_THUMBNAIL_MIN_WIDTH, Math.floor(raw.maxWidth)),
    );
  }
  let format: RemoteDesktopThumbnailFormat = "jpeg";
  if (raw.format !== undefined) {
    if (raw.format !== "jpeg" && raw.format !== "webp") {
      throw new Error("INVALID_REQUEST");
    }
    format = raw.format;
  }
  let displayId: string | undefined;
  if (raw.displayId !== undefined) {
    if (
      typeof raw.displayId !== "string" ||
      !raw.displayId.trim() ||
      raw.displayId.length > 128
    ) {
      throw new Error("INVALID_REQUEST");
    }
    displayId = raw.displayId.trim();
  }
  let screen: RemoteDesktopThumbnailScreenTarget | undefined;
  if (raw.screen !== undefined) {
    if (
      !raw.screen ||
      typeof raw.screen !== "object" ||
      Array.isArray(raw.screen)
    ) {
      throw new Error("INVALID_REQUEST");
    }
    const rawScreen = raw.screen as Record<string, unknown>;
    if (
      typeof rawScreen.plugin !== "string" ||
      !rawScreen.plugin.trim() ||
      rawScreen.plugin.length > 128 ||
      typeof rawScreen.id !== "string" ||
      !rawScreen.id.trim() ||
      rawScreen.id.length > 128
    ) {
      throw new Error("INVALID_REQUEST");
    }
    let pluginIdentity: string | undefined;
    if (rawScreen.pluginIdentity !== undefined) {
      if (
        typeof rawScreen.pluginIdentity !== "string" ||
        !rawScreen.pluginIdentity.trim() ||
        rawScreen.pluginIdentity.length > 256
      ) {
        throw new Error("INVALID_REQUEST");
      }
      pluginIdentity = rawScreen.pluginIdentity.trim();
    }
    screen = {
      plugin: rawScreen.plugin.trim(),
      id: rawScreen.id.trim(),
      ...(pluginIdentity ? { pluginIdentity } : {}),
    };
  }
  return {
    version: 1,
    maxWidth,
    format,
    ...(displayId && !screen ? { displayId } : {}),
    ...(screen ? { screen } : {}),
  };
}

function parseAttention(
  value: unknown,
): RemoteDesktopThumbnailAttention | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value))
    return undefined;
  const raw = value as Record<string, unknown>;
  if (
    typeof raw.pendingHandoffCount !== "number" ||
    !Number.isInteger(raw.pendingHandoffCount) ||
    raw.pendingHandoffCount < 0
  ) {
    return undefined;
  }
  const pendingInteractionCount =
    typeof raw.pendingInteractionCount === "number" &&
    Number.isInteger(raw.pendingInteractionCount) &&
    raw.pendingInteractionCount >= 0
      ? raw.pendingInteractionCount
      : undefined;
  const activeHandoffPassword =
    typeof raw.activeHandoffPassword === "boolean"
      ? raw.activeHandoffPassword
      : undefined;
  return {
    pendingHandoffCount: raw.pendingHandoffCount,
    ...(pendingInteractionCount !== undefined
      ? { pendingInteractionCount }
      : {}),
    ...(activeHandoffPassword !== undefined ? { activeHandoffPassword } : {}),
  };
}

/**
 * Validates a thumbnail response on the viewer side.
 * Enforces resolution & byte-size ceilings and strips/rejects pixel data on non-ok states.
 */
export function parseRemoteDesktopThumbnailResponse(
  value: unknown,
): RemoteDesktopThumbnailResponse | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  if (raw.version !== 1 || typeof raw.capturedAt !== "string") return null;
  const attention = parseAttention(raw.attention);

  if (typeof raw.status === "string" && BLOCKED_STATUSES.has(raw.status)) {
    // Non-ok responses must never carry image pixels.
    if (raw.dataBase64 !== undefined) return null;
    return {
      version: 1,
      status: raw.status as Exclude<RemoteDesktopThumbnailStatus, "ok">,
      capturedAt: raw.capturedAt,
      ...(attention ? { attention } : {}),
    };
  }

  if (raw.status !== "ok") return null;
  if (raw.format !== "jpeg" && raw.format !== "webp") return null;
  if (typeof raw.dataBase64 !== "string" || raw.dataBase64.length === 0)
    return null;
  if (raw.dataBase64.length > REMOTE_DESKTOP_THUMBNAIL_MAX_BASE64_CHARS)
    return null;
  const bytes = decodedBase64ByteLength(raw.dataBase64);
  if (bytes <= 0 || bytes > REMOTE_DESKTOP_THUMBNAIL_MAX_BYTES) return null;

  if (
    typeof raw.width !== "number" ||
    !Number.isInteger(raw.width) ||
    raw.width <= 0 ||
    raw.width > REMOTE_DESKTOP_THUMBNAIL_MAX_WIDTH
  ) {
    return null;
  }
  if (
    typeof raw.height !== "number" ||
    !Number.isInteger(raw.height) ||
    raw.height <= 0 ||
    raw.height > REMOTE_DESKTOP_THUMBNAIL_MAX_HEIGHT
  ) {
    return null;
  }

  const displayId =
    typeof raw.displayId === "string" && raw.displayId.length <= 128
      ? raw.displayId
      : undefined;
  const displayCount =
    typeof raw.displayCount === "number" &&
    Number.isInteger(raw.displayCount) &&
    raw.displayCount >= 0
      ? raw.displayCount
      : undefined;

  return {
    version: 1,
    status: "ok",
    format: raw.format,
    dataBase64: raw.dataBase64,
    width: raw.width,
    height: raw.height,
    capturedAt: raw.capturedAt,
    ...(displayId ? { displayId } : {}),
    ...(displayCount !== undefined ? { displayCount } : {}),
    ...(attention ? { attention } : {}),
  };
}

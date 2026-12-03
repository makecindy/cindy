/**
 * AI 独立虚拟屏（macOS CoreGraphics 扩展屏 / Linux Hyprland 无头输出或 Xvfb）的
 * 同账号 device-link 协议定义与校验。
 *
 * 与既有 `device-link:remote-desktop:v1` 的临时适配比例（fitViewerDisplay）解耦：
 *  - fitViewerDisplay 是远控租约期内的临时镜像与分辨率适配；
 *  - 本通道管理持久、独立的 AI 专属工作画布，不镜像物理主屏、不抢占主人主屏焦点。
 *
 * 安全边界：
 *  - 仅限同账号授权设备（`isSameAccountController`）；严禁向共享任务访客或供应商分享受邀者开放；
 *  - 不承载像素流或原始键鼠事件（查看仍走既有 `device-link:remote-desktop:v1`）；
 *  - 旧宿主不认识该 channel 时返回 `CHANNEL_NOT_ALLOWED`，控制端经 `degradeLegacyHostAiVirtualDisplayError`
 *    优雅降级为 `UNSUPPORTED_BY_HOST`。
 */

export const AI_VIRTUAL_DISPLAY_CHANNEL = "device-link:ai-virtual-display:v1";
export const AI_VIRTUAL_DISPLAY_TIMEOUT_MS = 15_000;

export const AI_VIRTUAL_DISPLAY_MIN_WIDTH = 640;
export const AI_VIRTUAL_DISPLAY_MAX_WIDTH = 4096;
export const AI_VIRTUAL_DISPLAY_MIN_HEIGHT = 480;
export const AI_VIRTUAL_DISPLAY_MAX_HEIGHT = 4096;
export const AI_VIRTUAL_DISPLAY_DEFAULT_WIDTH = 1920;
export const AI_VIRTUAL_DISPLAY_DEFAULT_HEIGHT = 1080;
export const AI_VIRTUAL_DISPLAY_MAX_LABEL_CHARS = 64;
export const AI_VIRTUAL_DISPLAY_MAX_WINDOW_ID_CHARS = 128;
export const AI_VIRTUAL_DISPLAY_MAX_TITLE_CHARS = 256;

export type AiVirtualDisplayPlatform = "darwin" | "linux" | "win32" | "other";

export type AiVirtualDisplayBackendKind =
  | "macos-cg-virtual-display"
  | "linux-hyprland-headless"
  | "linux-xvfb"
  | "windows-unsupported"
  | "unsupported";

export type AiVirtualDisplayErrorCode =
  | "VIRTUAL_DISPLAY_UNSUPPORTED_PLATFORM"
  | "VIRTUAL_DISPLAY_DEPENDENCY_MISSING"
  | "VIRTUAL_DISPLAY_PERMISSION_REQUIRED"
  | "VIRTUAL_DISPLAY_UNAVAILABLE"
  | "VIRTUAL_DISPLAY_NOT_ACTIVE"
  | "VIRTUAL_DISPLAY_BUSY"
  | "VIRTUAL_DISPLAY_INVALID_PARAMS"
  | "VIRTUAL_DISPLAY_WINDOW_NOT_FOUND"
  | "VIRTUAL_DISPLAY_ROUTE_FAILED"
  | "UNSUPPORTED_BY_HOST";

const ERROR_CODES: ReadonlySet<string> = new Set<AiVirtualDisplayErrorCode>([
  "VIRTUAL_DISPLAY_UNSUPPORTED_PLATFORM",
  "VIRTUAL_DISPLAY_DEPENDENCY_MISSING",
  "VIRTUAL_DISPLAY_PERMISSION_REQUIRED",
  "VIRTUAL_DISPLAY_UNAVAILABLE",
  "VIRTUAL_DISPLAY_NOT_ACTIVE",
  "VIRTUAL_DISPLAY_BUSY",
  "VIRTUAL_DISPLAY_INVALID_PARAMS",
  "VIRTUAL_DISPLAY_WINDOW_NOT_FOUND",
  "VIRTUAL_DISPLAY_ROUTE_FAILED",
  "UNSUPPORTED_BY_HOST",
]);

const PLATFORMS: ReadonlySet<string> = new Set<AiVirtualDisplayPlatform>([
  "darwin",
  "linux",
  "win32",
  "other",
]);

const BACKENDS: ReadonlySet<string> = new Set<AiVirtualDisplayBackendKind>([
  "macos-cg-virtual-display",
  "linux-hyprland-headless",
  "linux-xvfb",
  "windows-unsupported",
  "unsupported",
]);

export interface AiVirtualDisplayGeometry {
  x: number;
  y: number;
  width: number;
  height: number;
  scaleFactor: number;
}

export interface AiVirtualDisplayInfo {
  displayId: string;
  label: string;
  backend: AiVirtualDisplayBackendKind;
  geometry: AiVirtualDisplayGeometry;
  createdAt: number;
  /** Linux Xvfb 后端分配的隔离 X11 DISPLAY（如 `:99`），用于无头启动浏览器或应用。 */
  x11Display?: string;
  /** 可用于 `device-link:remote-desktop:v1` 切屏查看的显示器 ID（若当前后端支持远控查看）。 */
  remoteDesktopDisplayId?: string;
}

export interface AiVirtualDisplayCapabilities {
  create: boolean;
  routeWindow: boolean;
  routeBrowser: boolean;
  remoteDesktopView: boolean;
  nonFocusStealing: boolean;
}

export interface AiVirtualDisplayStatus {
  supported: boolean;
  platform: AiVirtualDisplayPlatform;
  backend: AiVirtualDisplayBackendKind;
  active: boolean;
  display: AiVirtualDisplayInfo | null;
  unsupportedCode?: AiVirtualDisplayErrorCode;
  unsupportedReason?: string;
  capabilities: AiVirtualDisplayCapabilities;
}

export interface AiVirtualDisplayRouteResult {
  moved: boolean;
  target: "browser" | "window";
  displayId: string;
  focusPreserved: boolean;
  /** Linux Xvfb 等无头隔离后端返回的 DISPLAY 变量，供新启动进程定向挂载。 */
  x11Display?: string;
  detail?: string;
}

export interface AiVirtualDisplayFocusRemoteResult {
  active: boolean;
  displayId: string;
  remoteDesktopDisplayId: string | null;
  switched: boolean;
  reason?: string;
}

export type AiVirtualDisplayRequest =
  | { op: "status" }
  | { op: "create"; width?: number; height?: number; label?: string }
  | { op: "destroy" }
  | {
      op: "route-window";
      target: "browser" | "window";
      pid?: number;
      windowId?: string;
      title?: string;
    }
  | { op: "focus-remote-view" };

export type AiVirtualDisplayResponse =
  | { ok: true; op: "status"; status: AiVirtualDisplayStatus }
  | { ok: true; op: "create"; status: AiVirtualDisplayStatus; created: boolean }
  | { ok: true; op: "destroy"; status: AiVirtualDisplayStatus; destroyed: boolean }
  | { ok: true; op: "route-window"; result: AiVirtualDisplayRouteResult }
  | { ok: true; op: "focus-remote-view"; result: AiVirtualDisplayFocusRemoteResult }
  | { ok: false; errorCode: AiVirtualDisplayErrorCode; message: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function isDimension(value: unknown, min: number, max: number): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= min && value <= max;
}

function isFiniteCoord(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && Math.abs(value) <= 65_536;
}

function isPositivePid(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 && value <= 0x7fff_ffff;
}

export function isAiVirtualDisplayErrorCode(value: unknown): value is AiVirtualDisplayErrorCode {
  return typeof value === "string" && ERROR_CODES.has(value);
}

export function parseAiVirtualDisplayRequest(raw: unknown): AiVirtualDisplayRequest {
  if (!isRecord(raw) || typeof raw.op !== "string") {
    throw new Error("VIRTUAL_DISPLAY_INVALID_PARAMS");
  }
  switch (raw.op) {
    case "status":
      return { op: "status" };
    case "destroy":
      return { op: "destroy" };
    case "focus-remote-view":
      return { op: "focus-remote-view" };
    case "create": {
      const width = raw.width === undefined ? undefined : raw.width;
      const height = raw.height === undefined ? undefined : raw.height;
      if (width !== undefined && !isDimension(width, AI_VIRTUAL_DISPLAY_MIN_WIDTH, AI_VIRTUAL_DISPLAY_MAX_WIDTH)) {
        throw new Error("VIRTUAL_DISPLAY_INVALID_PARAMS");
      }
      if (height !== undefined && !isDimension(height, AI_VIRTUAL_DISPLAY_MIN_HEIGHT, AI_VIRTUAL_DISPLAY_MAX_HEIGHT)) {
        throw new Error("VIRTUAL_DISPLAY_INVALID_PARAMS");
      }
      let label: string | undefined;
      if (raw.label !== undefined) {
        if (typeof raw.label !== "string") throw new Error("VIRTUAL_DISPLAY_INVALID_PARAMS");
        const trimmed = raw.label.trim();
        if (trimmed.length === 0 || trimmed.length > AI_VIRTUAL_DISPLAY_MAX_LABEL_CHARS || /[\r\n\0]/.test(trimmed)) {
          throw new Error("VIRTUAL_DISPLAY_INVALID_PARAMS");
        }
        label = trimmed;
      }
      return {
        op: "create",
        ...(width !== undefined ? { width } : {}),
        ...(height !== undefined ? { height } : {}),
        ...(label !== undefined ? { label } : {}),
      };
    }
    case "route-window": {
      if (raw.target !== "browser" && raw.target !== "window") {
        throw new Error("VIRTUAL_DISPLAY_INVALID_PARAMS");
      }
      if (raw.target === "browser") {
        return { op: "route-window", target: "browser" };
      }
      const pid = raw.pid === undefined ? undefined : raw.pid;
      const windowId = raw.windowId === undefined ? undefined : raw.windowId;
      const title = raw.title === undefined ? undefined : raw.title;
      if (pid !== undefined && !isPositivePid(pid)) {
        throw new Error("VIRTUAL_DISPLAY_INVALID_PARAMS");
      }
      if (
        windowId !== undefined &&
        (typeof windowId !== "string" ||
          windowId.trim().length === 0 ||
          windowId.length > AI_VIRTUAL_DISPLAY_MAX_WINDOW_ID_CHARS ||
          /[\r\n\0]/.test(windowId))
      ) {
        throw new Error("VIRTUAL_DISPLAY_INVALID_PARAMS");
      }
      if (
        title !== undefined &&
        (typeof title !== "string" ||
          title.trim().length === 0 ||
          title.length > AI_VIRTUAL_DISPLAY_MAX_TITLE_CHARS ||
          /[\r\n\0]/.test(title))
      ) {
        throw new Error("VIRTUAL_DISPLAY_INVALID_PARAMS");
      }
      if (pid === undefined && windowId === undefined && title === undefined) {
        throw new Error("VIRTUAL_DISPLAY_INVALID_PARAMS");
      }
      return {
        op: "route-window",
        target: "window",
        ...(pid !== undefined ? { pid } : {}),
        ...(windowId !== undefined ? { windowId: windowId.trim() } : {}),
        ...(title !== undefined ? { title: title.trim() } : {}),
      };
    }
    default:
      throw new Error("VIRTUAL_DISPLAY_INVALID_PARAMS");
  }
}

export function parseAiVirtualDisplayInfo(raw: unknown): AiVirtualDisplayInfo | null {
  if (!isRecord(raw)) return null;
  if (typeof raw.displayId !== "string" || raw.displayId.length === 0 || raw.displayId.length > 128) return null;
  if (typeof raw.label !== "string" || raw.label.length === 0 || raw.label.length > AI_VIRTUAL_DISPLAY_MAX_LABEL_CHARS) return null;
  if (typeof raw.backend !== "string" || !BACKENDS.has(raw.backend)) return null;
  if (typeof raw.createdAt !== "number" || !Number.isFinite(raw.createdAt) || raw.createdAt < 0) return null;
  const geom = raw.geometry;
  if (
    !isRecord(geom) ||
    !isFiniteCoord(geom.x) ||
    !isFiniteCoord(geom.y) ||
    !isDimension(geom.width, 1, 16_384) ||
    !isDimension(geom.height, 1, 16_384) ||
    typeof geom.scaleFactor !== "number" ||
    !Number.isFinite(geom.scaleFactor) ||
    geom.scaleFactor <= 0 ||
    geom.scaleFactor > 8
  ) {
    return null;
  }
  const x11Display =
    typeof raw.x11Display === "string" && /^:\d{1,5}(?:\.\d{1,2})?$/.test(raw.x11Display)
      ? raw.x11Display
      : undefined;
  const remoteDesktopDisplayId =
    typeof raw.remoteDesktopDisplayId === "string" &&
    raw.remoteDesktopDisplayId.length > 0 &&
    raw.remoteDesktopDisplayId.length <= 128
      ? raw.remoteDesktopDisplayId
      : undefined;
  return {
    displayId: raw.displayId,
    label: raw.label,
    backend: raw.backend as AiVirtualDisplayBackendKind,
    geometry: {
      x: geom.x,
      y: geom.y,
      width: geom.width,
      height: geom.height,
      scaleFactor: geom.scaleFactor,
    },
    createdAt: raw.createdAt,
    ...(x11Display ? { x11Display } : {}),
    ...(remoteDesktopDisplayId ? { remoteDesktopDisplayId } : {}),
  };
}

export function parseAiVirtualDisplayStatus(raw: unknown): AiVirtualDisplayStatus | null {
  if (!isRecord(raw)) return null;
  if (typeof raw.supported !== "boolean" || typeof raw.active !== "boolean") return null;
  if (typeof raw.platform !== "string" || !PLATFORMS.has(raw.platform)) return null;
  if (typeof raw.backend !== "string" || !BACKENDS.has(raw.backend)) return null;
  const caps = raw.capabilities;
  if (
    !isRecord(caps) ||
    typeof caps.create !== "boolean" ||
    typeof caps.routeWindow !== "boolean" ||
    typeof caps.routeBrowser !== "boolean" ||
    typeof caps.remoteDesktopView !== "boolean" ||
    typeof caps.nonFocusStealing !== "boolean"
  ) {
    return null;
  }
  const display = raw.display === null ? null : parseAiVirtualDisplayInfo(raw.display);
  if (raw.display !== null && !display) return null;
  const unsupportedCode = isAiVirtualDisplayErrorCode(raw.unsupportedCode)
    ? raw.unsupportedCode
    : undefined;
  const unsupportedReason =
    typeof raw.unsupportedReason === "string" && raw.unsupportedReason.length > 0
      ? raw.unsupportedReason.slice(0, 512)
      : undefined;
  return {
    supported: raw.supported,
    platform: raw.platform as AiVirtualDisplayPlatform,
    backend: raw.backend as AiVirtualDisplayBackendKind,
    active: raw.active,
    display,
    ...(unsupportedCode ? { unsupportedCode } : {}),
    ...(unsupportedReason ? { unsupportedReason } : {}),
    capabilities: {
      create: caps.create,
      routeWindow: caps.routeWindow,
      routeBrowser: caps.routeBrowser,
      remoteDesktopView: caps.remoteDesktopView,
      nonFocusStealing: caps.nonFocusStealing,
    },
  };
}

export function extractAiVirtualDisplayErrorCode(error: unknown): AiVirtualDisplayErrorCode | null {
  if (isRecord(error) && isAiVirtualDisplayErrorCode(error.errorCode)) {
    return error.errorCode;
  }
  const message = error instanceof Error ? error.message : typeof error === "string" ? error : "";
  const match = message.match(/\b(?:VIRTUAL_DISPLAY_[A-Z_]+|UNSUPPORTED_BY_HOST)\b/);
  return match && isAiVirtualDisplayErrorCode(match[0]) ? match[0] : null;
}

/**
 * 判断远端调用错误是否源于旧宿主未注册 `device-link:ai-virtual-display:v1` 通道。
 */
export function isLegacyHostChannelNotAllowed(error: unknown): boolean {
  if (isRecord(error) && error.code === "CHANNEL_NOT_ALLOWED") return true;
  const message = error instanceof Error ? error.message : typeof error === "string" ? error : "";
  return /\bCHANNEL_NOT_ALLOWED\b/.test(message);
}

/**
 * 控制端调用旧宿主收到 `CHANNEL_NOT_ALLOWED` 时的统一优雅降级。
 */
export function degradeLegacyHostAiVirtualDisplayError(
  error: unknown,
): { ok: false; errorCode: AiVirtualDisplayErrorCode; message: string } {
  if (isLegacyHostChannelNotAllowed(error)) {
    return {
      ok: false,
      errorCode: "UNSUPPORTED_BY_HOST",
      message:
        "The target computer is running an older version of Cindy that does not support AI virtual displays yet. Update Cindy on that computer to use this feature.",
    };
  }
  const code = extractAiVirtualDisplayErrorCode(error) ?? "VIRTUAL_DISPLAY_UNAVAILABLE";
  const rawMessage = error instanceof Error ? error.message : typeof error === "string" ? error : "";
  const cleaned = rawMessage.replace(/^\[[A-Z0-9_]+\]\s*/, "").trim();
  return {
    ok: false,
    errorCode: code,
    message: cleaned || "AI virtual display request failed.",
  };
}

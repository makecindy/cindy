import type { RemoteDesktopCapabilities } from "./remoteDesktop.js";
import type { RemoteDesktopConnectionRoute } from "./remoteDesktopIceConfig.js";

export const DIRECT_OFFER_RESEND_DELAY_MS = 600;
export const DIRECT_OFFER_EARLY_REFUSAL_MS = 2000;

const PASSING_OFFER_REFUSALS: ReadonlySet<string> = new Set([
  "DESKTOP_VIDEO_BUSY",
  "DESKTOP_VIDEO_STOPPED",
  "DESKTOP_VIDEO_UNAVAILABLE",
]);

const DIAGNOSTIC_OFFER_CODES: ReadonlySet<string> = new Set([
  ...PASSING_OFFER_REFUSALS,
  "DESKTOP_VIDEO_TIMEOUT",
  "DESKTOP_CAPTURE_PENDING",
  "DESKTOP_AUDIO_UNAVAILABLE",
  "DESKTOP_SCREEN_PERMISSION_REQUIRED",
  "DESKTOP_LOCK_SCREEN_SERVICE_REQUIRED",
  "DESKTOP_DISPLAY_MISSING",
  "DESKTOP_LEASE_EXPIRED",
  "DESKTOP_DISABLED",
  "DESKTOP_STOPPED",
  "DESKTOP_BUSY",
  "DESKTOP_UNAVAILABLE",
  "INVOKE_TIMEOUT",
  "NOT_CONNECTED",
  "DEVICE_OFFLINE",
]);

const DIAGNOSTIC_ATTEMPT_REASONS: ReadonlySet<string> = new Set([
  "host",
  "capture-pending",
  "answer",
  "answer-timeout",
  "candidates",
  "connect-timeout",
  "transport",
  "disconnected",
  "first-frame-timeout",
  "setup",
  "unsupported",
]);

export type RemoteDesktopOfferRefusal = {
  route: RemoteDesktopConnectionRoute;
  code: string;
  resend: boolean;
};

export function resolveAutoVideoRoute(input: {
  preference: RemoteDesktopConnectionRoute;
  linkDirect: boolean;
  directFailed: boolean;
  caps: Pick<RemoteDesktopCapabilities, "iceTransportPolicy"> | null | undefined;
}): RemoteDesktopConnectionRoute {
  if (input.preference !== "auto") return input.preference;
  return input.linkDirect &&
    !input.directFailed &&
    input.caps?.iceTransportPolicy === true
    ? "direct"
    : "auto";
}

export function directRouteFailed(
  route: RemoteDesktopConnectionRoute | null,
  reason: unknown,
): boolean {
  return route === "direct" && reason !== "capture-pending";
}

export function remoteDesktopOfferErrorCode(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error ?? "");
  const tokens = text.match(/[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+/g) ?? [];
  for (let index = tokens.length - 1; index >= 0; index--)
    if (DIAGNOSTIC_OFFER_CODES.has(tokens[index]!)) return tokens[index]!;
  return "OTHER";
}

export function remoteDesktopAttemptEndReason(reason: unknown): string {
  return typeof reason === "string" && DIAGNOSTIC_ATTEMPT_REASONS.has(reason)
    ? reason
    : "other";
}

function answeredByDevice(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const detail = error as Error & {
    deviceAnswered?: unknown;
    uncertainDelivery?: unknown;
    code?: unknown;
  };
  if (detail.uncertainDelivery === true) return false;
  if (detail.deviceAnswered === true) return true;
  return detail.code === undefined;
}

export function directOfferResendable(
  route: RemoteDesktopConnectionRoute | null,
  error: unknown,
  elapsedMs: number,
): boolean {
  return (
    route === "direct" &&
    elapsedMs >= 0 &&
    elapsedMs <= DIRECT_OFFER_EARLY_REFUSAL_MS &&
    answeredByDevice(error) &&
    PASSING_OFFER_REFUSALS.has(remoteDesktopOfferErrorCode(error))
  );
}

export class RemoteDesktopAutoVideoRoute {
  private directFailed = false;
  private chosen: RemoteDesktopConnectionRoute | null = null;

  needsLink(
    preference: RemoteDesktopConnectionRoute,
    caps: Pick<RemoteDesktopCapabilities, "iceTransportPolicy"> | null | undefined,
  ): boolean {
    return preference === "auto" && !this.directFailed && caps?.iceTransportPolicy === true;
  }

  route(
    preference: RemoteDesktopConnectionRoute,
    linkDirect: () => boolean,
    caps: Pick<RemoteDesktopCapabilities, "iceTransportPolicy"> | null | undefined,
  ): RemoteDesktopConnectionRoute {
    if (preference !== "auto") return preference;
    return (this.chosen ??= resolveAutoVideoRoute({
      preference,
      linkDirect: this.needsLink(preference, caps) && linkDirect(),
      directFailed: this.directFailed,
      caps,
    }));
  }

  get current(): RemoteDesktopConnectionRoute | null {
    return this.chosen;
  }

  attemptEnded(reason: unknown): void {
    if (directRouteFailed(this.chosen, reason)) this.directFailed = true;
    this.chosen = null;
  }

  rebuild(): void {
    this.chosen = null;
  }

  restart(): void {
    this.directFailed = false;
    this.chosen = null;
  }
}

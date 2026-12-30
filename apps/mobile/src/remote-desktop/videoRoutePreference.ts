import {
  RemoteDesktopAutoVideoRoute,
  type RemoteDesktopCapabilities,
  type RemoteDesktopConnectionRoute,
} from "@cindy/device-link";

export type MobileVideoPreference = RemoteDesktopConnectionRoute | "preferDirect";

export const DIRECT_VIDEO_CONNECT_MS = 4_000;

export class MobileVideoRoute {
  private readonly automatic = new RemoteDesktopAutoVideoRoute();
  private recovery: "none" | "udp" | "all" = "none";
  private chosen: RemoteDesktopConnectionRoute | null = null;
  private directAttempted = false;
  private preference: MobileVideoPreference = "auto";

  get current() {
    return this.chosen;
  }

  get preferUdpRelay() {
    return this.chosen === "relay" && this.recovery === "udp";
  }

  receiverMessage(message: object) {
    if (!("type" in message)) return message;
    if (this.chosen === "relay" && this.recovery !== "none" && message.type === "answer")
      return { ...message, retryRelay: true };
    if (this.chosen !== "direct") return message;
    if (message.type === "iceConfig" && this.preference !== "direct")
      return { ...message, relayAfterDirect: true };
    if (message.type === "answer" && (this.preference !== "direct" || !this.directAttempted))
      return {
        ...message,
        ...(this.preference !== "auto" ? { directConnectMs: DIRECT_VIDEO_CONNECT_MS } : {}),
        ...(this.preference !== "direct" ? { relayAfterDirect: true } : {}),
      };
    return message;
  }

  route(
    preference: MobileVideoPreference,
    linkDirect: () => boolean,
    caps: Pick<RemoteDesktopCapabilities, "iceTransportPolicy">,
  ): RemoteDesktopConnectionRoute {
    if (this.chosen) return this.chosen;
    this.preference = preference;
    if (preference === "preferDirect") {
      this.chosen = !caps.iceTransportPolicy
        ? "auto"
        : this.recovery === "none" ? "direct" : "relay";
    } else {
      this.chosen = this.automatic.route(
        preference,
        () => this.recovery === "none" && linkDirect(),
        caps,
      );
    }
    return this.chosen;
  }

  attemptEnded(reason: unknown) {
    if (reason === "first-frame-timeout") {
      this.rebuild();
      return false;
    }
    if (this.chosen === "direct") this.directAttempted = true;
    const failedDirect = this.chosen === "direct" &&
      (reason === "connect-timeout" || reason === "transport" ||
        reason === "failed" || reason === "disconnected" || reason === "candidates");
    if (failedDirect) this.recovery = "udp";
    else if (this.preferUdpRelay && reason !== "capture-pending") this.recovery = "all";
    this.automatic.attemptEnded(reason);
    this.chosen = null;
    return failedDirect;
  }

  rebuild() {
    this.chosen = null;
    this.automatic.rebuild();
  }

  restart() {
    this.chosen = null;
    this.recovery = "none";
    this.directAttempted = false;
    this.automatic.restart();
  }
}

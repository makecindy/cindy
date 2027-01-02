import {
  RemoteDesktopAutoVideoRoute,
  type RemoteDesktopCapabilities,
  type RemoteDesktopConnectionRoute,
} from "@cindy/device-link";

export type MobileVideoPreference = RemoteDesktopConnectionRoute | "preferDirect";

export const DIRECT_VIDEO_CONNECT_MS = 4_000;
const MAX_DIRECT_WITHOUT_PICTURE = 2;
const CONNECTION_FAILURES: ReadonlySet<unknown> = new Set([
  "connect-timeout", "transport", "failed", "disconnected", "candidates",
]);

export class MobileVideoRoute {
  private readonly automatic = new RemoteDesktopAutoVideoRoute();
  private recovery: "none" | "udp" | "all" = "none";
  private chosen: RemoteDesktopConnectionRoute | null = null;
  private directAttempted = false;
  private directWithoutPicture = 0;
  private relayShowedPicture = false;
  private preference: MobileVideoPreference = "auto";

  get current() {
    return this.chosen;
  }

  get preferUdpRelay() {
    return this.chosen === "relay" && this.recovery === "udp";
  }

  private get directShowsNothing() {
    return this.directWithoutPicture >= MAX_DIRECT_WITHOUT_PICTURE;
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
    } else if (preference === "auto" && this.directShowsNothing && caps.iceTransportPolicy) {
      this.chosen = "relay";
    } else {
      this.chosen = this.automatic.route(
        preference,
        () => this.recovery === "none" && linkDirect(),
        caps,
      );
    }
    return this.chosen;
  }

  attemptEnded(reason: unknown, silentDirect = false) {
    const noPicture = reason === "first-frame-timeout";
    const connectionFailed = CONNECTION_FAILURES.has(reason);
    if (noPicture && this.chosen === "direct" && this.preference !== "direct")
      this.directWithoutPicture = silentDirect && this.preference === "auto"
        ? MAX_DIRECT_WITHOUT_PICTURE
        : this.directWithoutPicture + 1;
    else if (connectionFailed && this.chosen === "relay" && !this.relayShowedPicture)
      this.directWithoutPicture = 0;
    else this.forgetMissingPicture();
    this.relayShowedPicture = false;
    if (noPicture && (this.chosen !== "direct" || !this.directShowsNothing)) {
      this.chosen = null;
      this.automatic.rebuild();
      return false;
    }
    if (this.chosen === "direct") this.directAttempted = true;
    const failedDirect = this.chosen === "direct" && (noPicture || connectionFailed);
    if (failedDirect) this.recovery = noPicture ? "all" : "udp";
    else if (this.preferUdpRelay && reason !== "capture-pending") this.recovery = "all";
    this.automatic.attemptEnded(reason);
    this.chosen = null;
    return failedDirect;
  }

  pictureShown() {
    if (this.chosen === "relay") this.relayShowedPicture = true;
    this.forgetMissingPicture();
  }

  private forgetMissingPicture() {
    if (!this.directShowsNothing) this.directWithoutPicture = 0;
  }

  rebuild() {
    this.chosen = null;
    this.relayShowedPicture = false;
    this.forgetMissingPicture();
    this.automatic.rebuild();
  }

  restart() {
    this.chosen = null;
    this.recovery = "none";
    this.directAttempted = false;
    this.directWithoutPicture = 0;
    this.relayShowedPicture = false;
    this.automatic.restart();
  }
}

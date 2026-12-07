import {
  isDesktopAttemptId,
  isDesktopIceCursor,
  parseDesktopIceCandidates,
  parseDesktopIceReply,
} from "./remoteDesktopIce.js";
import {
  remoteDesktopVideoSettingsWire,
  type RemoteDesktopCapabilities,
  type RemoteDesktopLease,
  type RemoteDesktopVideoSettings,
} from "./remoteDesktop.js";
import type { DesktopViewerRequest } from "./remoteDesktopViewerSession.js";
import {
  desktopStunServers,
  selectDesktopAnswerIce,
  desktopVideoIceIsFresh,
  type DesktopIceRouteOverride,
  type DesktopIceTransportPolicy,
  type DesktopVideoIceConfig,
  type RemoteDesktopConnectionRoute,
} from "./remoteDesktopIceConfig.js";

type MediaAttempt = {
  id: string;
  lease: string;
  offerStarted: boolean;
  answered: boolean;
  streaming: boolean;
  region?: string;
  route: RemoteDesktopConnectionRoute;
  iceTransportPolicy: DesktopIceTransportPolicy;
  offerIceRoute?: DesktopIceRouteOverride;
  canRetire: boolean;
  canRelaxPolicy: boolean;
};

type RegionPlan = {
  lease: string;
  route: RemoteDesktopConnectionRoute;
  region?: string;
  backup?: string;
  relayFallback?: boolean;
  retiring?: Promise<void>;
};

/** Signaling adapter shared by both viewer shells. It retains the region plan
 * for the lease; the WebView / native receiver own the existing retry timers.
 */
export class RemoteDesktopViewerMedia {
  private attempt: MediaAttempt | null = null;
  private plan: RegionPlan | null = null;
  private lastConfig: { id: string; lease: string } | null = null;
  constructor(
    private readonly deps: {
      request: DesktopViewerRequest;
      loadIce: (attemptId: string) => Promise<DesktopVideoIceConfig>;
      /** Registers a direct (STUN-only) media attempt with the host bridge when `loadIce` is skipped. */
      beginDirect?: (attemptId: string) => Promise<unknown> | void;
      send: (message: object) => void;
      current: () => {
        lease: RemoteDesktopLease;
        caps: RemoteDesktopCapabilities;
        settings: RemoteDesktopVideoSettings;
        route?: RemoteDesktopConnectionRoute;
      } | null;
      onAttempt?: (attempt: string) => void;
      onOfferStart?: (lease: RemoteDesktopLease) => void;
      onOfferSettled?: (lease: RemoteDesktopLease) => void;
      onOfferFailure?: () => void;
      onIceAvailability?: (hasTurn: boolean) => void;
    },
  ) {}
  reset(): void {
    this.retireAttempt();
    this.plan = null;
    this.lastConfig = null;
  }
  resetPlan(): void {
    this.plan = null;
  }
  retireAttempt(): void {
    this.attempt = null;
  }
  matches(attempt: unknown): boolean {
    return this.attempt !== null && attempt === this.attempt.id;
  }
  get attemptId(): string | undefined {
    return this.attempt?.id;
  }
  streaming(attemptId: unknown): boolean {
    const attempt = this.attempt;
    if (attemptId === undefined) return true;
    if (!attempt || attempt.id !== attemptId) return false;
    attempt.streaming = true;
    return true;
  }
  fallback(message: Record<string, unknown>): boolean {
    const attempt = this.attempt;
    if (message.attemptId === undefined) return true;
    // Unsupported runtimes report failure before requesting ICE configuration.
    if (!attempt) return message.reason === "unsupported";
    if (attempt.id !== message.attemptId) return false;
    const plan = this.plan?.lease === attempt.lease ? this.plan : null;
    if (
      message.retry !== false &&
      (message.reason === "connect-timeout" ||
        message.reason === "transport") &&
      attempt.answered &&
      !attempt.streaming &&
      !plan?.retiring
    ) {
      const switchingRegion =
        plan !== null &&
        plan.region !== undefined &&
        plan.region === attempt.region &&
        Boolean(plan.backup);
      const nextPlan: RegionPlan | null = switchingRegion
        ? { lease: plan!.lease, route: plan!.route, region: plan!.backup }
        : attempt.route === "auto" &&
            !plan?.relayFallback &&
            (attempt.iceTransportPolicy === "relay" || attempt.canRelaxPolicy)
          ? {
              lease: attempt.lease,
              route: "auto",
              ...(plan?.region === undefined ? {} : { region: plan.region }),
              relayFallback: true,
            }
          : null;
      if (nextPlan) {
        const needsRetire =
          attempt.canRetire &&
          (switchingRegion || attempt.iceTransportPolicy === "relay");
        if (!needsRetire) {
          this.plan = nextPlan;
        } else {
          const retiringPlan =
            plan ?? (this.plan = { lease: attempt.lease, route: attempt.route });
          const check = () => {
            if (
              this.plan !== retiringPlan ||
              this.deps.current()?.lease.lease !== retiringPlan.lease
            )
              throw new Error("DESKTOP_VIDEO_STOPPED");
          };
          // The viewer has already closed its PC. The host can still be gathering
          // primary candidates; never hand out backup credentials before its ACK.
          retiringPlan.retiring = this.deps
            .request<unknown>(
              {
                op: "ice",
                lease: attempt.lease,
                attemptId: attempt.id,
                retire: true,
                after: 0,
                candidates: [],
              },
              check,
            )
            .then((value) => {
              if (this.plan !== retiringPlan) return;
              const reply = parseDesktopIceReply(value);
              if (
                reply.attemptId === attempt.id &&
                reply.complete &&
                reply.next === 0 &&
                !reply.candidates.length
              )
                this.plan = nextPlan;
            })
            .catch(() => {})
            .finally(() => {
              retiringPlan.retiring = undefined;
            });
        }
      }
    }
    this.retireAttempt();
    return true;
  }
  async handle(message: Record<string, unknown>): Promise<boolean> {
    if (!["iceConfig", "offer", "ice"].includes(String(message.type)))
      return false;
    const current = this.deps.current();
    if (
      !current ||
      message.epoch !== current.lease.lease ||
      !isDesktopAttemptId(message.attemptId)
    )
      return true;
    const id = message.attemptId;
    const lease = current.lease.lease;
    const currentRoute: RemoteDesktopConnectionRoute = current.route ?? "auto";
    if (message.type === "iceConfig") {
      // Requests originate in the ordered local media bridge. Suppress a
      // repeat even if the last attempt has already failed or been retired.
      if (this.lastConfig?.id === id && this.lastConfig.lease === lease)
        return true;
      this.lastConfig = { id, lease };
      this.attempt = {
        id,
        lease,
        offerStarted: false,
        answered: false,
        streaming: false,
        route: currentRoute,
        iceTransportPolicy: "all",
        canRetire:
          current.caps.iceRegion === true && current.caps.trickleIce === true,
        canRelaxPolicy: current.caps.iceTransportPolicy === true,
      };
      if (
        this.plan &&
        (this.plan.lease !== lease || this.plan.route !== currentRoute)
      )
        this.plan = null;
      this.deps.onAttempt?.(id);
    }
    const attempt = this.attempt;
    if (!attempt || attempt.id !== id || attempt.lease !== lease) return true;
    const valid = () =>
      this.attempt === attempt && this.deps.current()?.lease.lease === lease;
    const check = () => {
      if (!valid()) throw new Error("DESKTOP_VIDEO_STOPPED");
    };
    const send = (value: object) => {
      if (valid())
        this.deps.send({
          ...value,
          epoch: lease,
          attemptId: id,
        });
    };
    if (message.type === "iceConfig") {
      try {
        if (this.plan?.retiring) await this.plan.retiring;
        if (!valid() || attempt.offerStarted) return true;
        const route = this.deps.current()?.route ?? attempt.route;
        attempt.route = route;
        if (route === "direct") {
          attempt.iceTransportPolicy = "all";
          attempt.offerIceRoute = "direct";
          if (this.deps.beginDirect) {
            await this.deps.beginDirect(id);
            if (!valid() || attempt.offerStarted) return true;
            const latest = this.deps.current();
            if (!latest || latest.lease.lease !== lease) return true;
            const activeRoute = latest.route ?? route;
            if (activeRoute !== "direct") {
              attempt.route = activeRoute;
            } else {
              send({ type: "iceConfig", iceServers: desktopStunServers() });
              return true;
            }
          } else {
            send({ type: "iceConfig", iceServers: desktopStunServers() });
            return true;
          }
        }
        const config = await this.deps.loadIce(id);
        // The receiver already started with its STUN deadline if it offered first.
        if (!valid() || attempt.offerStarted) return true;
        const latest = this.deps.current();
        if (!latest || latest.lease.lease !== lease) return true;
        const activeRoute = latest.route ?? route;
        attempt.route = activeRoute;
        if (activeRoute === "direct") {
          attempt.iceTransportPolicy = "all";
          attempt.offerIceRoute = "direct";
          send({ type: "iceConfig", iceServers: desktopStunServers() });
          return true;
        }
        if (this.plan && this.plan.route !== activeRoute) this.plan = null;
        const negotiated =
          latest.caps.iceRegion === true && latest.caps.trickleIce === true;
        if (
          negotiated &&
          config.kind === "grouped" &&
          desktopVideoIceIsFresh(config) &&
          (!this.plan || this.plan.region === undefined)
        ) {
          const [primary, backup] = config.groups;
          if (primary)
            this.plan = {
              lease,
              route: activeRoute,
              region: primary.region,
              backup: backup?.region,
              ...(this.plan?.relayFallback ? { relayFallback: true } : {}),
            };
        }
        const region = negotiated ? this.plan?.region : undefined;
        const routeOverride: DesktopIceRouteOverride | undefined =
          activeRoute === "relay"
            ? "relay"
            : activeRoute === "auto" && this.plan?.relayFallback === true
              ? "all"
              : undefined;
        const selected = selectDesktopAnswerIce(config, region, routeOverride);
        this.deps.onIceAvailability?.(selected.hasTurn);
        if (selected.kind === "grouped") attempt.region = region;
        attempt.iceTransportPolicy = selected.iceTransportPolicy;
        attempt.offerIceRoute =
          activeRoute === "relay" && selected.hasTurn
            ? "relay"
            : activeRoute === "auto" && this.plan?.relayFallback === true
              ? "all"
              : undefined;
        if (
          activeRoute === "auto" &&
          selected.iceTransportPolicy === "relay" &&
          !this.plan
        ) {
          this.plan = { lease, route: "auto" };
        }
        send({
          type: "iceConfig",
          iceServers: selected.iceServers,
          ...(selected.iceTransportPolicy === "relay"
            ? { iceTransportPolicy: "relay" }
            : {}),
        });
      } catch (error) {
        if (valid() && !attempt.offerStarted) throw error;
      }
    } else if (message.type === "offer") {
      if (
        attempt.offerStarted ||
        typeof message.sdp !== "string" ||
        message.sdp.length > 64_000
      )
        return true;
      attempt.offerStarted = true;
      if (this.plan?.retiring) {
        // Bridge deadline: don't start a new host PC while closing the old one.
        send({ type: "fallback", retry: true });
        return true;
      }
      const route = attempt.route;
      const region =
        route !== "direct" &&
        current.caps.iceRegion === true &&
        current.caps.trickleIce === true
          ? this.plan?.region
          : undefined;
      const relayFallback =
        route === "auto" &&
        this.plan?.lease === lease &&
        this.plan.route === "auto" &&
        this.plan.relayFallback === true;
      const iceRoute =
        current.caps.iceTransportPolicy === true
          ? (attempt.offerIceRoute ??
            (route === "direct"
              ? "direct"
              : relayFallback
                ? "all"
                : undefined))
          : undefined;
      this.deps.onOfferStart?.(current.lease);
      try {
        const answer = await this.deps.request<{ sdp: string }>(
          {
            op: "offer",
            lease,
            sdp: message.sdp,
            ...(current.caps.trickleIce ? { attemptId: id } : {}),
            ...(region === undefined ? {} : { iceRegion: region }),
            ...(iceRoute === undefined ? {} : { iceRoute }),
            cursorOverlay: current.caps.cursorOverlay === true,
            ...(current.caps.videoSettings
              ? { settings: remoteDesktopVideoSettingsWire(current.settings) }
              : {}),
          },
          check,
        );
        attempt.answered = true;
        send({ type: "answer", sdp: answer.sdp });
      } catch (error) {
        const permanent =
          /DESKTOP_(AUDIO_UNAVAILABLE|SCREEN_PERMISSION_REQUIRED|DISABLED|STOPPED|LEASE_EXPIRED)/.test(
            String(error),
          );
        const capturePending = /DESKTOP_CAPTURE_PENDING/.test(String(error));
        send({ type: "fallback", retry: !permanent, capturePending });
        if (valid() && !capturePending) this.deps.onOfferFailure?.();
      } finally {
        this.deps.onOfferSettled?.(current.lease);
      }
    } else {
      if (
        !current.caps.trickleIce ||
        !isDesktopIceCursor(message.after) ||
        !Number.isSafeInteger(message.exchangeId)
      )
        return true;
      try {
        const reply = parseDesktopIceReply(
          await this.deps.request(
            {
              op: "ice",
              lease,
              attemptId: id,
              after: message.after,
              candidates: parseDesktopIceCandidates(message.candidates),
            },
            check,
          ),
        );
        if (reply.attemptId === id)
          send({ type: "ice", exchangeId: message.exchangeId, ...reply });
      } catch {
        send({ type: "ice", exchangeId: message.exchangeId, error: true });
      }
    }
    return true;
  }
}

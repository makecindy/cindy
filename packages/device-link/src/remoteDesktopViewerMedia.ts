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
import {
  DIRECT_OFFER_RESEND_DELAY_MS,
  directOfferResendable,
  remoteDesktopOfferErrorCode,
  type RemoteDesktopOfferRefusal,
} from "./remoteDesktopVideoRoute.js";

const isUdpRelay = (url: string) =>
  url.startsWith("turn:") && !url.endsWith("?transport=tcp");
const hasUdpRelay = (server: { urls: string[] }) => server.urls.some(isUdpRelay);

type MediaAttempt = {
  id: string;
  lease: string;
  offerStarted: boolean;
  capturePending?: boolean;
  answered: boolean;
  streaming: boolean;
  region?: string;
  route: RemoteDesktopConnectionRoute;
  iceTransportPolicy: DesktopIceTransportPolicy;
  offerIceRoute?: DesktopIceRouteOverride;
  canRetire: boolean;
  canRelaxPolicy: boolean;
  deferredRelayTransports?: boolean;
};

type RegionPlan = {
  lease: string;
  route: RemoteDesktopConnectionRoute;
  region?: string;
  backup?: string;
  relayFallback?: boolean;
  retiring?: Promise<void>;
};

export class RemoteDesktopViewerMedia {
  private attempt: MediaAttempt | null = null;
  private revision = 0;
  private awaitingFrame = false;
  private plan: RegionPlan | null = null;
  private lastConfig: { id: string; lease: string } | null = null;
  constructor(
    private readonly deps: {
      request: DesktopViewerRequest;
      loadIce: (attemptId: string) => Promise<DesktopVideoIceConfig>;
      preferUdpRelay?: () => boolean;
      beginDirect?: (attemptId: string) => Promise<unknown> | void;
      send: (message: object) => void;
      current: () => {
        lease: RemoteDesktopLease;
        caps: RemoteDesktopCapabilities;
        settings: RemoteDesktopVideoSettings;
        route?: RemoteDesktopConnectionRoute;
      } | null;
      onAttempt?: (attempt: string) => void;
      prepareRoute?: (isCurrent: () => boolean) => Promise<void> | undefined;
      onOfferStart?: (lease: RemoteDesktopLease) => void;
      onOfferSettled?: (lease: RemoteDesktopLease) => void;
      onOfferFailure?: () => void;
      onOfferRefused?: (refusal: RemoteDesktopOfferRefusal) => void;
      onIceAvailability?: (hasTurn: boolean) => void;
    },
  ) {}
  reset(): void {
    this.retireAttempt();
    this.revision = 0;
    this.awaitingFrame = false;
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
  get displayRevision(): number {
    return this.revision;
  }
  get waitingForDisplay(): boolean {
    return this.awaitingFrame;
  }
  displayChanged(videoKept?: boolean): void {
    this.revision++;
    this.awaitingFrame = !videoKept;
    if (!videoKept) this.retireAttempt();
  }
  screenshotPresented(revision: unknown): boolean {
    if ((revision ?? 0) !== this.revision) return false;
    this.awaitingFrame = false;
    return true;
  }
  streaming(attemptId: unknown): boolean {
    const attempt = this.attempt;
    if (attemptId === undefined) return this.revision === 0;
    if (!attempt || attempt.id !== attemptId) return false;
    this.awaitingFrame = false;
    attempt.streaming = true;
    return true;
  }
  fallbackReason(message: Record<string, unknown>): unknown {
    const attempt = this.attempt;
    return message.reason === "host" &&
      attempt?.capturePending === true &&
      attempt.id === message.attemptId &&
      attempt.lease === message.epoch
      ? "capture-pending"
      : message.reason;
  }
  fallback(message: Record<string, unknown>): boolean {
    const attempt = this.attempt;
    if (message.attemptId === undefined) return true;
    if (!attempt) return message.reason === "unsupported";
    if (attempt.id !== message.attemptId) return false;
    const plan = this.plan?.lease === attempt.lease ? this.plan : null;
    if (
      message.retry !== false &&
      (message.reason === "connect-timeout" ||
        message.reason === "transport") &&
      attempt.answered &&
      !attempt.deferredRelayTransports &&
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
        const preparingRoute = this.deps.prepareRoute?.(() => valid() && !attempt.offerStarted);
        if (preparingRoute) await preparingRoute;
        if (!valid() || attempt.offerStarted) return true;
        if (
          this.plan &&
          (this.plan.lease !== lease ||
            this.plan.route !== (this.deps.current()?.route ?? attempt.route))
        )
          this.plan = null;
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
          const [first, second] = config.groups;
          const useBackupFirst = activeRoute === "relay" && this.deps.preferUdpRelay?.() &&
            second && !first?.iceServers.some(hasUdpRelay) && second.iceServers.some(hasUdpRelay);
          const [primary, backup] = useBackupFirst ? [second, first] : [first, second];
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
        let iceServers = selected.iceServers;
        if (activeRoute === "relay" && this.deps.preferUdpRelay?.() && iceServers.some(hasUdpRelay)) {
          const udp = iceServers.flatMap((server) => {
            const urls = server.urls.filter(isUdpRelay);
            return urls.length ? [{ ...server, urls }] : [];
          });
          attempt.deferredRelayTransports = iceServers.some((server) =>
            server.urls.some((url) => /^turns?:/.test(url) && !isUdpRelay(url)),
          );
          iceServers = udp;
        }
        send({
          type: "iceConfig",
          iceServers,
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
      const offer = {
        op: "offer" as const,
        lease,
        sdp: message.sdp,
        ...(current.caps.trickleIce ? { attemptId: id } : {}),
        ...(region === undefined ? {} : { iceRegion: region }),
        ...(iceRoute === undefined ? {} : { iceRoute }),
        cursorOverlay: current.caps.cursorOverlay === true,
        ...(current.caps.videoSettings
          ? { settings: remoteDesktopVideoSettingsWire(current.settings) }
          : {}),
      };
      this.deps.onOfferStart?.(current.lease);
      try {
        const sentAt = Date.now();
        let answer: { sdp: string };
        try {
          answer = await this.deps.request<{ sdp: string }>(offer, check);
        } catch (error) {
          if (route !== "direct") throw error;
          const resend =
            valid() && directOfferResendable(route, error, Date.now() - sentAt);
          this.deps.onOfferRefused?.({
            route,
            code: remoteDesktopOfferErrorCode(error),
            resend,
          });
          if (!resend) throw error;
          await new Promise((resolve) =>
            setTimeout(resolve, DIRECT_OFFER_RESEND_DELAY_MS),
          );
          check();
          try {
            answer = await this.deps.request<{ sdp: string }>(offer, check);
          } catch (retryError) {
            this.deps.onOfferRefused?.({
              route,
              code: remoteDesktopOfferErrorCode(retryError),
              resend: false,
            });
            throw retryError;
          }
        }
        attempt.answered = true;
        send({ type: "answer", sdp: answer.sdp });
      } catch (error) {
        const lockScreenServiceRequired =
          /DESKTOP_LOCK_SCREEN_SERVICE_REQUIRED/.test(String(error));
        if (lockScreenServiceRequired) {
          if (!valid()) return true;
          this.retireAttempt();
          this.deps.send({
            type: "fallback",
            retry: false,
            capturePending: false,
            epoch: lease,
            attemptId: id,
          });
          throw error;
        }
        if (valid() && this.plan?.lease === lease && this.plan.backup &&
          this.plan.region === attempt.region && attempt.iceTransportPolicy === "relay" &&
          (/\bDESKTOP_RELAY_UNAVAILABLE\b/.test(String(error)) ||
            (error as { code?: unknown } | null)?.code === "DESKTOP_RELAY_UNAVAILABLE")) {
          this.plan = { lease, route: attempt.route, region: this.plan.backup };
        }
        const permanent =
          /DESKTOP_(AUDIO_UNAVAILABLE|SCREEN_PERMISSION_REQUIRED|DISABLED|STOPPED|LEASE_EXPIRED)/.test(
            String(error),
          );
        const capturePending = /DESKTOP_CAPTURE_PENDING/.test(String(error));
        attempt.capturePending = capturePending;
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

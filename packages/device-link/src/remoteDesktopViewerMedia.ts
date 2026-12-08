import {
  isDesktopAttemptId,
  isDesktopIceCursor,
  parseDesktopIceCandidates,
  parseDesktopIceReply,
  REMOTE_DESKTOP_NETWORK,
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
  normalizeDesktopIceNodeIds,
  type DesktopIceRouteOverride,
  type DesktopIceTransportPolicy,
  type DesktopVideoIceConfig,
  type RemoteDesktopConnectionRoute,
} from "./remoteDesktopIceConfig.js";

export interface DynamicDesktopIcePlan {
  queue: string[];
  initialPolicy?: DesktopIceTransportPolicy;
}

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
  queue: string[];
  index: number;
  dynamic?: boolean;
  initialPolicy?: DesktopIceTransportPolicy;
  relayFallback?: boolean;
  cachedConfig?: DesktopVideoIceConfig;
  retiring?: Promise<void>;
};

export class RemoteDesktopViewerMedia {
  private attempt: MediaAttempt | null = null;
  private plan: RegionPlan | null = null;
  private lastConfig: { id: string; lease: string } | null = null;
  constructor(
    private readonly deps: {
      request: DesktopViewerRequest;
      loadIce: (
        attemptId: string,
        nodeIds?: readonly string[],
      ) => Promise<DesktopVideoIceConfig>;
      selectDynamicPlan?: (
        attemptId: string,
        route: RemoteDesktopConnectionRoute,
      ) => Promise<DynamicDesktopIcePlan | null>;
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
      onNodeSelected?: (selection: {
        attemptId: string;
        nodeId?: string;
        iceTransportPolicy: DesktopIceTransportPolicy;
        dynamic: boolean;
        relayFallback: boolean;
      }) => void;
      onNodeAttemptFailed?: (info: {
        attemptId: string;
        nodeId?: string;
        reason: string;
      }) => void;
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
  setDynamicPlan(
    lease: string,
    route: RemoteDesktopConnectionRoute,
    queue: readonly string[],
    initialPolicy?: DesktopIceTransportPolicy,
    cachedConfig?: DesktopVideoIceConfig,
  ): void {
    const normalized = normalizeDesktopIceNodeIds(queue, 3);
    if (!normalized.length) {
      this.plan = null;
      return;
    }
    this.plan = {
      lease,
      route,
      queue: normalized,
      index: 0,
      dynamic: true,
      ...(initialPolicy === undefined ? {} : { initialPolicy }),
      ...(cachedConfig === undefined ? {} : { cachedConfig }),
    };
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
  get activeNodeId(): string | undefined {
    return this.attempt?.region;
  }
  get activeTransportPolicy(): DesktopIceTransportPolicy | undefined {
    return this.attempt?.iceTransportPolicy;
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
    if (!attempt) return message.reason === "unsupported";
    if (attempt.id !== message.attemptId) return false;
    const plan = this.plan?.lease === attempt.lease ? this.plan : null;
    const connectionFailed =
      message.retry !== false &&
      (message.reason === "connect-timeout" ||
        message.reason === "transport") &&
      attempt.answered &&
      !attempt.streaming;
    if (connectionFailed) {
      this.deps.onNodeAttemptFailed?.({
        attemptId: attempt.id,
        ...(attempt.region === undefined ? {} : { nodeId: attempt.region }),
        reason: String(message.reason),
      });
    }
    if (connectionFailed && !plan?.retiring) {
      const currentRegion = plan?.queue[plan.index];
      const hasNextCandidate =
        plan !== null &&
        currentRegion !== undefined &&
        currentRegion === attempt.region &&
        plan.index + 1 < plan.queue.length;
      const nextPlan: RegionPlan | null = hasNextCandidate
        ? {
            lease: plan!.lease,
            route: plan!.route,
            queue: plan!.queue,
            index: plan!.index + 1,
            ...(plan!.dynamic ? { dynamic: true } : {}),
            ...(plan!.initialPolicy === undefined
              ? {}
              : { initialPolicy: plan!.initialPolicy }),
            ...(plan!.cachedConfig === undefined
              ? {}
              : { cachedConfig: plan!.cachedConfig }),
          }
        : attempt.route === "auto" &&
            !plan?.relayFallback &&
            (attempt.iceTransportPolicy === "relay" || attempt.canRelaxPolicy)
          ? {
              lease: attempt.lease,
              route: "auto",
              queue: plan?.queue ?? [],
              index: plan?.index ?? 0,
              ...(plan?.dynamic ? { dynamic: true } : {}),
              ...(plan?.cachedConfig === undefined
                ? {}
                : { cachedConfig: plan.cachedConfig }),
              relayFallback: true,
            }
          : null;
      if (nextPlan) {
        const needsRetire =
          attempt.canRetire &&
          (hasNextCandidate || attempt.iceTransportPolicy === "relay");
        if (!needsRetire) {
          this.plan = nextPlan;
        } else {
          const retiringPlan =
            plan ??
            (this.plan = {
              lease: attempt.lease,
              route: attempt.route,
              queue: [],
              index: 0,
            });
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
        const preFetchLatest = this.deps.current();
        if (!preFetchLatest || preFetchLatest.lease.lease !== lease)
          return true;
        const preFetchRoute = preFetchLatest.route ?? attempt.route;
        attempt.route = preFetchRoute;
        if (this.plan && this.plan.route !== preFetchRoute) this.plan = null;
        const preFetchNegotiated =
          preFetchLatest.caps.iceRegion === true &&
          preFetchLatest.caps.trickleIce === true;
        const dynamicCapable =
          preFetchNegotiated &&
          preFetchLatest.caps.iceNodeSelection === true &&
          preFetchLatest.caps.iceTransportPolicy === true;
        if (
          dynamicCapable &&
          (!this.plan || this.plan.queue.length === 0) &&
          this.deps.selectDynamicPlan
        ) {
          const dynamicSelection = await this.deps.selectDynamicPlan(
            id,
            preFetchRoute,
          );
          if (!valid() || attempt.offerStarted) return true;
          const postSelectLatest = this.deps.current();
          if (!postSelectLatest || postSelectLatest.lease.lease !== lease)
            return true;
          const postSelectRoute = postSelectLatest.route ?? preFetchRoute;
          attempt.route = postSelectRoute;
          if (postSelectRoute === "direct") {
            attempt.iceTransportPolicy = "all";
            attempt.offerIceRoute = "direct";
            send({ type: "iceConfig", iceServers: desktopStunServers() });
            return true;
          }
          if (
            dynamicSelection &&
            dynamicSelection.queue.length > 0 &&
            (!this.plan || this.plan.queue.length === 0)
          ) {
            const normalized = normalizeDesktopIceNodeIds(
              dynamicSelection.queue,
              3,
            );
            if (normalized.length > 0) {
              this.plan = {
                lease,
                route: postSelectRoute,
                queue: normalized,
                index: 0,
                dynamic: true,
                ...(dynamicSelection.initialPolicy === undefined
                  ? {}
                  : { initialPolicy: dynamicSelection.initialPolicy }),
                ...(this.plan?.relayFallback ? { relayFallback: true } : {}),
              };
            }
          }
        }

        let config: DesktopVideoIceConfig;
        const activeDynamicPlan =
          this.plan?.dynamic === true && this.plan.queue.length > 0
            ? this.plan
            : null;
        if (activeDynamicPlan) {
          const targetRegion = activeDynamicPlan.queue[activeDynamicPlan.index];
          const cached = activeDynamicPlan.cachedConfig;
          if (
            cached &&
            cached.kind === "grouped" &&
            desktopVideoIceIsFresh(cached) &&
            targetRegion !== undefined &&
            cached.groups.some((group) => group.region === targetRegion)
          ) {
            config = cached;
          } else {
            const batch = activeDynamicPlan.queue.slice(
              activeDynamicPlan.index,
              activeDynamicPlan.index + 2,
            );
            config = await this.deps.loadIce(id, batch);
            if (!valid() || attempt.offerStarted) return true;
            if (
              this.plan === activeDynamicPlan &&
              config.kind === "grouped" &&
              desktopVideoIceIsFresh(config)
            ) {
              activeDynamicPlan.cachedConfig = config;
              if (
                targetRegion !== undefined &&
                !config.groups.some((group) => group.region === targetRegion)
              ) {
                const matchedIndex = activeDynamicPlan.queue.findIndex(
                  (candidate, idx) =>
                    idx >= activeDynamicPlan.index &&
                    config.kind === "grouped" &&
                    config.groups.some((group) => group.region === candidate),
                );
                if (matchedIndex >= 0) {
                  activeDynamicPlan.index = matchedIndex;
                } else {
                  activeDynamicPlan.dynamic = false;
                  activeDynamicPlan.queue = config.groups.map(
                    (group) => group.region,
                  );
                  activeDynamicPlan.index = 0;
                }
              }
            }
          }
        } else {
          config = await this.deps.loadIce(id);
          if (!valid() || attempt.offerStarted) return true;
        }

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
          (!this.plan || this.plan.queue.length === 0)
        ) {
          const regions = config.groups.map((group) => group.region);
          if (regions.length > 0)
            this.plan = {
              lease,
              route: activeRoute,
              queue: regions,
              index: 0,
              ...(this.plan?.relayFallback ? { relayFallback: true } : {}),
            };
        }
        const region = negotiated ? this.plan?.queue[this.plan.index] : undefined;
        const isDynamic = this.plan?.dynamic === true;
        const routeOverride: DesktopIceRouteOverride | undefined =
          activeRoute === "relay"
            ? "relay"
            : activeRoute === "auto" && this.plan?.relayFallback === true
              ? "all"
              : activeRoute === "auto" &&
                  isDynamic &&
                  this.plan?.initialPolicy !== undefined
                ? this.plan.initialPolicy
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
              : activeRoute === "auto" &&
                  isDynamic &&
                  this.plan?.initialPolicy === "relay" &&
                  selected.hasTurn
                ? "relay"
                : activeRoute === "auto" &&
                    isDynamic &&
                    this.plan?.initialPolicy === "all"
                  ? "all"
                  : undefined;
        if (
          activeRoute === "auto" &&
          selected.iceTransportPolicy === "relay" &&
          !this.plan
        ) {
          this.plan = { lease, route: "auto", queue: [], index: 0 };
        }
        this.deps.onNodeSelected?.({
          attemptId: id,
          ...(attempt.region === undefined ? {} : { nodeId: attempt.region }),
          iceTransportPolicy: selected.iceTransportPolicy,
          dynamic: isDynamic,
          relayFallback: this.plan?.relayFallback === true,
        });
        const connectMs = isDynamic
          ? selected.hasTurn && this.plan?.relayFallback !== true
            ? REMOTE_DESKTOP_NETWORK.connectTurnMs
            : REMOTE_DESKTOP_NETWORK.connectFallbackMs
          : undefined;
        const switchRetryMs =
          isDynamic &&
          this.plan !== null &&
          this.plan.index + 1 < this.plan.queue.length
            ? REMOTE_DESKTOP_NETWORK.switchRetryMs
            : undefined;
        send({
          type: "iceConfig",
          iceServers: selected.iceServers,
          ...(selected.iceTransportPolicy === "relay"
            ? { iceTransportPolicy: "relay" }
            : {}),
          ...(connectMs === undefined ? {} : { connectMs }),
          ...(switchRetryMs === undefined ? {} : { switchRetryMs }),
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
          ? this.plan?.queue[this.plan.index]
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

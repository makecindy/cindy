import { retryAfterDeadline } from "@cindy/auth-client";
import { AppState, Platform } from "react-native";
import { requireOptionalNativeModule } from "expo-modules-core";
import type { ClientEndpointRegion } from "@cindy/maker-shared/client-endpoints";
import {
  AUTH_REGION,
  getActiveMobileSessionRealm,
  getMobileEndpointForRealm,
} from "@/config/env";
import { getActiveSelfHostedRelay } from "@/device-link/selfHostedRelayRouting";
import {
  getMobileAuthOwner,
  isMobileAuthOwnerCurrent,
} from "@/auth/authOwnerGeneration";
import { resolvePushAppVariant } from "@/notifications/pushRegistrationModel";
import { readIosPushEnvironment } from "@/notifications/nativePushEnvironment";
import { mobileDebugLog } from "@/debug/mobileDebugLog";
import type { AgentActivitySink } from "./agentActivitySync";

export interface ActivityPushRegistration {
  platform?: "ios" | "android";
  supported?: boolean;
  accountScope: string | null;
  enabled: boolean;
  active?: boolean;
  notificationsEnabled?: boolean;
  canPostPromoted?: boolean;
  startToken: string | null;
  updateToken: string | null;
  activityId: string | null;
  dismissed: boolean;
  supportsInputPushToken: boolean;
  isStale?: boolean;
  confirmedAt?: number | null;
  staleAt?: number | null;
}
export interface AndroidActivityChannels {
  fcmToken: string | null;
  directStream: boolean;
}
export interface ActivityRecoveryState {
  failure?: { enabled: boolean; until: number; delay: number };
  pendingRefreshActivity?: string | null;
  identity?: string;
  acceptedIdentity?: string | null;
  lastRefreshAt?: number;
  wasStale?: boolean;
  contentKey?: string;
  expiryDeadline?: number;
  terminalRejectedIdentity?: string;
}
export interface AgentActivityNative extends AgentActivitySink {
  isSupported?(): boolean;
  updateForeground?(account: string, json: string | null, observedAtMs: number): void;
  configureAccount?(accountScope: string | null, userId?: string | null, channelName?: string | null): Promise<void>;
  setPreferenceEnabled?(enabled: boolean): Promise<void>;
  openSystemSettings?(): Promise<boolean>;
  getPushRegistration?(): Promise<ActivityPushRegistration>;
  addListener?(
    event: "pushRegistrationChanged" | "foregroundActivityConflict",
    listener: () => void,
  ): { remove(): void };
}
function loadAgentActivityNative(): AgentActivityNative | null {
  if (Platform.OS === "ios") {
    return requireOptionalNativeModule<AgentActivityNative>("CindyAgentActivity");
  }
  if (Platform.OS === "android") {
    const mod = requireOptionalNativeModule<AgentActivityNative>("CindyAgentActivity");
    return mod?.isSupported?.() === true ? mod : null;
  }
  return null;
}
export const agentActivityNative = loadAgentActivityNative();
const path = "/api/device-link/live-activity";
const EXPIRED_GRACE_MS = 20_000;
const ANDROID_FCM_TOKEN_PATTERN = /^[\x21-\x7e]{1,512}$/;
let generation = 0;
const requests = new Set<Promise<void>>();
let registeredOnceForGeneration = -1;

function isExpiredJwtToken(token: string): boolean {
  const parts = token.split(".");
  if (parts.length !== 3) return false;
  try {
    const raw = parts[1].replace(/-/g, "+").replace(/_/g, "/");
    const padded = raw + "=".repeat((4 - (raw.length % 4)) % 4);
    const decoded = typeof atob === "function"
      ? atob(padded)
      : Buffer.from(padded, "base64").toString("utf8");
    const claims = JSON.parse(decoded) as { exp?: unknown };
    return typeof claims.exp === "number" && Number.isFinite(claims.exp) && claims.exp * 1_000 <= Date.now();
  } catch {
    return false;
  }
}

function normalizeAndroidFcmToken(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return ANDROID_FCM_TOKEN_PATTERN.test(trimmed) ? trimmed : null;
}

async function readDefaultAndroidChannels(): Promise<AndroidActivityChannels> {
  const [fcmToken, directStream] = await Promise.all([
    (async () => {
      try {
        const notifications = (await import("@/notifications/nativeNotifications")).default;
        const deviceToken = await notifications.getDevicePushTokenAsync();
        return normalizeAndroidFcmToken(deviceToken?.data);
      } catch {
        return null;
      }
    })(),
    (async () => {
      try {
        const [{ readPushEnabled }, { readChatBackgroundEnabled }] = await Promise.all([
          import("@/notifications/pushNotifications"),
          import("@/notifications/chatBackground"),
        ]);
        const [pushEnabled, backgroundEnabled] = await Promise.all([
          readPushEnabled(),
          readChatBackgroundEnabled(),
        ]);
        return pushEnabled && backgroundEnabled;
      } catch {
        return false;
      }
    })(),
  ]);
  return { fcmToken, directStream };
}

function sendRegistration(
  baseUrl: string,
  token: string,
  method: "PUT" | "DELETE",
  body?: unknown,
) {
  const request = (async () => {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 8_000);
    try {
      const response = await fetch(baseUrl + path, {
        method,
        signal: controller.signal,
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      if (!response.ok)
        throw Object.assign(new Error("activity-registration-failed"), {
          status: response.status,
          retryAt: response.status === 429 || response.status === 503 ? retryAfterDeadline(response) : undefined,
        });
    } finally {
      clearTimeout(timeout);
    }
  })();
  requests.add(request);
  void request.finally(() => requests.delete(request)).catch(() => {});
  return request;
}

export function activityAccountScope(accountId: string): string {
  return JSON.stringify([
    getActiveSelfHostedRelay()?.baseUrl ??
      getMobileEndpointForRealm(
        getActiveMobileSessionRealm(),
        "deviceLinkApiBaseUrl",
      ),
    accountId,
  ]);
}

export function startActivityPushSync(options: {
  accountScope: string;
  getAccessToken(): Promise<string | null>;
  refreshAccessToken?(): Promise<string | null>;
  labels: Record<
    "attention" | "completed" | "error" | "running" | "stale",
    string
  >;
  urlScheme: string;
  onRegistered(hasActivity: boolean): void;
  initiallyRegistered?: boolean;
  paused?: boolean;
  recovery?: ActivityRecoveryState;
  readAndroidChannels?(): Promise<AndroidActivityChannels>;
}) {
  const native = agentActivityNative;
  if (!native?.getPushRegistration || getActiveSelfHostedRelay()) {
    options.onRegistered(false);
    return { sync(_refresh = false) {}, dispose() {} };
  }
  const paused = options.paused === true;
  if (paused) options.onRegistered(false);
  const captured = generation;
  const owner = getMobileAuthOwner();
  const realm = getActiveMobileSessionRealm();
  const baseUrl = getMobileEndpointForRealm(realm, "deviceLinkApiBaseUrl");
  const controller = new AbortController();
  let running: Promise<void> | undefined;
  let pending = false;
  let pendingRefresh = false;
  type Trigger = "event" | "deferred-event" | "retry";
  let pendingTrigger: Trigger = "retry";
  let deferredRegistration = false;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let last: string | undefined;
  let accepted = options.initiallyRegistered === true;
  let unsupported = false;
  let rejectedToken: string | undefined;
  let expiry: { activityId: string | null; timer: ReturnType<typeof setTimeout> } | undefined;
  let lastExpiryActivityId: string | null | undefined;
  const recovery = options.recovery ?? {};
  const watchExpiry = (activityId: string | null, expired: boolean) => {
    if (expiry && (!expired || expiry.activityId !== activityId)) {
      clearTimeout(expiry.timer);
      expiry = undefined;
    }
    if (!expired || (lastExpiryActivityId !== undefined && lastExpiryActivityId !== activityId)) {
      recovery.expiryDeadline = undefined;
    }
    lastExpiryActivityId = activityId;
    if (!expired || expiry) return;
    const deadline = recovery.expiryDeadline ??= Date.now() + EXPIRED_GRACE_MS;
    const timer = setTimeout(() => {
      expiry = undefined;
      void (async () => {
        try {
          assertCurrent();
          const latest = await native.getPushRegistration!();
          assertCurrent();
          if (latest.accountScope !== options.accountScope ||
              latest.activityId !== activityId) return;
          if (latest.isStale !== true) {
            recovery.expiryDeadline = undefined;
            return;
          }
          native.setState(null);
          mobileDebugLog("info", "lifecycle", "activity-expired");
        } catch {
        }
      })();
    }, Math.max(0, deadline - Date.now()));
    expiry = { activityId, timer };
  };
  const assertCurrent = () => {
    if (
      controller.signal.aborted ||
      captured !== generation ||
      !isMobileAuthOwnerCurrent(owner) ||
      getActiveSelfHostedRelay()
    )
      throw new Error("stale-activity-owner");
  };
  let backgroundDemand = false;
  const retryAfter = (delay: number) => {
    retry ??= setTimeout(() => {
      retry = undefined;
      const trigger = backgroundDemand ? "deferred-event" : "retry";
      backgroundDemand = false;
      void sync(false, trigger);
    }, Math.min(delay, 2_147_483_647));
  };
  const attempt = async (refresh: boolean, trigger: Trigger) => {
    try {
      assertCurrent();
      if (trigger === "retry" && AppState.currentState !== "active") return;
      const registration = await native.getPushRegistration!();
      assertCurrent();
      if (registration.accountScope !== options.accountScope) return;
      const isAndroid = Platform.OS === "android" || registration.platform === "android";
      const effectiveEnabled = registration.enabled && !paused;
      const hasLiveActivity = isAndroid ? registration.active === true : !!registration.updateToken;
      if (accepted && !isAndroid && effectiveEnabled && !registration.dismissed && !hasLiveActivity) options.onRegistered(false);
      if (unsupported) {
        watchExpiry(registration.activityId, effectiveEnabled && registration.isStale === true && hasLiveActivity);
        return;
      }
      const environment = !isAndroid && effectiveEnabled
        ? await readIosPushEnvironment()
        : null;
      const androidChannels = isAndroid && effectiveEnabled
        ? await (options.readAndroidChannels ?? readDefaultAndroidChannels)()
        : null;
      assertCurrent();
      if (!isAndroid && effectiveEnabled &&
          environment !== "development" && environment !== "production") {
        throw new Error("Unknown ActivityKit APNs signing environment");
      }
      const { isStale, confirmedAt, staleAt, ...wireRegistration } = registration;
      const normalizedFcmToken = isAndroid ? normalizeAndroidFcmToken(androidChannels?.fcmToken) : null;
      const directStream = isAndroid && androidChannels?.directStream === true;
      const identity = JSON.stringify([captured, owner.generation, options.accountScope,
        registration.activityId, isAndroid ? `${normalizedFcmToken ?? ""}:${directStream}` : registration.updateToken]);
      if (recovery.identity !== identity) {
        watchExpiry(registration.activityId, false);
        recovery.identity = identity;
        recovery.lastRefreshAt = -Infinity;
        recovery.wasStale = false;
        recovery.contentKey = undefined;
      }
      const becameStale = isStale === true && !recovery.wasStale;
      if (becameStale) mobileDebugLog("info", "lifecycle", "activity-stale");
      if (isStale === false && recovery.wasStale)
        mobileDebugLog("info", "lifecycle", "activity-recovered");
      recovery.wasStale = isStale === true;
      const expired = effectiveEnabled && isStale === true && hasLiveActivity;
      const acceptedForIdentity = recovery.acceptedIdentity === identity
        || (options.initiallyRegistered === true && recovery.acceptedIdentity === undefined);
      const deferExpiryUntilRegistered = !isAndroid && expired && !acceptedForIdentity;
      if (!deferExpiryUntilRegistered) watchExpiry(registration.activityId, expired);
      else if (recovery.terminalRejectedIdentity === identity) watchExpiry(registration.activityId, true);
      const times = {
        confirmedAt: typeof confirmedAt === "number" && Number.isFinite(confirmedAt) ? confirmedAt : null,
        staleAt: typeof staleAt === "number" && Number.isFinite(staleAt) ? staleAt : null,
      };
      const contentKey = JSON.stringify([isStale, times]);
      if (contentKey !== recovery.contentKey) {
        recovery.contentKey = contentKey;
        mobileDebugLog("debug", "lifecycle", "activity-content", { ...times, stale: isStale === true });
      }
      const failure = recovery.failure;
      if (recovery.pendingRefreshActivity !== registration.activityId || isStale === false ||
          registration.dismissed || !effectiveEnabled || !hasLiveActivity) {
        recovery.pendingRefreshActivity = undefined;
      }
      const wantsRefresh = (refresh || becameStale || recovery.pendingRefreshActivity !== undefined) && isStale !== false &&
        effectiveEnabled && !registration.dismissed && hasLiveActivity &&
        AppState.currentState === "active";
      const refreshAt = (recovery.lastRefreshAt ?? -Infinity) + 30_000;
      const shouldRefresh = wantsRefresh && Date.now() >= refreshAt;
      if (failure && wantsRefresh) recovery.pendingRefreshActivity = registration.activityId;
      const body = isAndroid
        ? {
            platform: "android" as const,
            accountScope: wireRegistration.accountScope,
            enabled: effectiveEnabled,
            fcmToken: normalizedFcmToken,
            directStream,
            active: registration.active === true,
            dismissed: wireRegistration.dismissed,
            schemaVersion: 1,
            labels: options.labels,
            urlScheme: options.urlScheme,
            appVariant: resolvePushAppVariant(AUTH_REGION),
          }
        : {
            accountScope: wireRegistration.accountScope,
            enabled: effectiveEnabled,
            startToken: wireRegistration.startToken,
            updateToken: wireRegistration.updateToken,
            activityId: wireRegistration.activityId,
            dismissed: wireRegistration.dismissed,
            supportsInputPushToken: wireRegistration.supportsInputPushToken,
            schemaVersion: 1,
            labels: options.labels,
            urlScheme: options.urlScheme,
            appVariant: resolvePushAppVariant(AUTH_REGION),
            apnsEnv: environment === "development" ? "sandbox" : "prod",
          };
      const missingDeliveryChannel = isAndroid
        ? !normalizedFcmToken && !directStream
        : !registration.startToken && !registration.updateToken;
      const shouldUnregisterMissingChannel = isAndroid && effectiveEnabled && missingDeliveryChannel &&
        (accepted || (last !== undefined && last !== "disabled"));
      if (effectiveEnabled && missingDeliveryChannel && !shouldUnregisterMissingChannel) {
        options.onRegistered(false);
        return;
      }
      const sendPut = effectiveEnabled && !shouldUnregisterMissingChannel;
      const key = sendPut ? JSON.stringify(body) : "disabled";
      if (failure?.enabled === sendPut && Date.now() < failure.until && (key !== last || wantsRefresh)) {
        deferredRegistration ||= key !== last;
        backgroundDemand ||= trigger !== "retry" && key !== last;
        retryAfter(failure.until - Date.now());
        if (!accepted) options.onRegistered(false);
        return;
      }
      if (key === last && !shouldRefresh) {
        if (wantsRefresh && recovery.pendingRefreshActivity !== undefined) retryAfter(refreshAt - Date.now());
        return;
      }
      const token = await options.getAccessToken();
      assertCurrent();
      if (!token || token === rejectedToken) {
        if (token) {
          recovery.terminalRejectedIdentity = identity;
          if (deferExpiryUntilRegistered) watchExpiry(registration.activityId, true);
        }
        if (!accepted) options.onRegistered(false);
        return;
      }
      while (requests.size > 0) {
        await Promise.allSettled([...requests]);
        assertCurrent();
      }
      if (trigger === "retry" && AppState.currentState !== "active") return;
      const refreshStale = shouldRefresh && sendPut && AppState.currentState === "active";
      if (key === last && !refreshStale) return;
      const refreshedAt = Date.now();
      const sendWithToken = (accessToken: string) =>
        sendRegistration(
          baseUrl,
          accessToken,
          sendPut ? "PUT" : "DELETE",
          sendPut ? {
            ...body,
            ...(hasLiveActivity && times.staleAt !== null ? { staleAt: times.staleAt } : {}),
            ...(refreshStale ? { refreshStale: true } : {}),
          } : undefined,
        );
      try {
        try {
          await sendWithToken(token);
        } catch (firstError) {
          const firstStatus = firstError && typeof firstError === "object" && "status" in firstError
            ? Number(firstError.status)
            : undefined;
          if (firstStatus === 401 && options.refreshAccessToken) {
            assertCurrent();
            const refreshedToken = await options.refreshAccessToken();
            assertCurrent();
            if (!refreshedToken || refreshedToken === token) {
              rejectedToken = token;
              throw firstError;
            }
            await sendWithToken(refreshedToken);
          } else {
            throw firstError;
          }
        }
      } catch (error) {
        assertCurrent();
        const delay = Math.min(Math.max((failure?.delay ?? 500) * 2, refreshStale ? 30_000 : 1_000), 60_000);
        const retryAt = error && typeof error === "object" && "retryAt" in error && typeof error.retryAt === "number"
          ? error.retryAt : 0;
        const until = Math.max(Date.now() + delay, retryAt);
        recovery.failure = { enabled: sendPut, until, delay };
        if (refreshStale) recovery.pendingRefreshActivity = registration.activityId;
        const status = error && typeof error === "object" && "status" in error ? Number(error.status) : undefined;
        const needsUpdateToken = !isAndroid && sendPut && hasLiveActivity;
        const isRetryableStatus = status === undefined || status === 408 || status === 429 || status >= 500;
        if (!isRetryableStatus) recovery.terminalRejectedIdentity = identity;
        if ((accepted || deferredRegistration || paused || needsUpdateToken) && key !== last &&
            (trigger === "event" || AppState.currentState === "active") &&
            isRetryableStatus) {
          backgroundDemand ||= trigger === "event";
          retryAfter(until - Date.now());
        } else if (deferExpiryUntilRegistered && !isRetryableStatus) {
          watchExpiry(registration.activityId, true);
        }
        throw error;
      }
      assertCurrent();
      if (refreshStale) {
        recovery.lastRefreshAt = refreshedAt;
        recovery.pendingRefreshActivity = undefined;
      }
      recovery.failure = undefined;
      recovery.terminalRejectedIdentity = undefined;
      deferredRegistration = false;
      backgroundDemand = false;
      clearTimeout(retry);
      retry = undefined;
      if (wantsRefresh && recovery.pendingRefreshActivity !== undefined) retryAfter(Math.max(0, refreshAt - Date.now()));
      last = key;
      accepted = sendPut;
      recovery.acceptedIdentity = sendPut ? identity : null;
      if (deferExpiryUntilRegistered && sendPut) {
        watchExpiry(registration.activityId, false);
        watchExpiry(registration.activityId, true);
      }
      if (sendPut) registeredOnceForGeneration = captured;
      const registeredWithBackground = sendPut && (isAndroid ? Boolean(normalizedFcmToken || directStream) : !!registration.updateToken);
      mobileDebugLog("info", "lifecycle", "activity-registration", {
        outcome: "accepted", refresh: refreshStale, hasActivity: registeredWithBackground,
      });
      options.onRegistered(registeredWithBackground);
    } catch (error) {
      if (
        error &&
        typeof error === "object" &&
        "status" in error &&
        [403, 404, 405].includes(Number(error.status))
      )
        unsupported = true;
      try {
        assertCurrent();
        mobileDebugLog("warn", "lifecycle", "activity-registration", {
          outcome: "failed",
          category: error instanceof TypeError ? "network" : error instanceof Error && error.name === "AbortError" ? "timeout" : "request",
          status: error && typeof error === "object" && "status" in error && typeof error.status === "number"
            ? error.status : undefined,
        });
        if (!accepted) options.onRegistered(false);
      } catch {
      }
    }
  };
  const sync = (refresh = false, trigger: Trigger = "event") => {
    if (trigger === "event" || pendingTrigger === "retry") pendingTrigger = trigger;
    pending = true;
    pendingRefresh ||= refresh;
    running ??= Promise.resolve().then(async () => {
      try {
        while (pending && !controller.signal.aborted) {
          const refreshNow = pendingRefresh;
          const triggerNow = pendingTrigger;
          pendingTrigger = "retry";
          pending = pendingRefresh = false;
          await attempt(refreshNow, triggerNow);
        }
      } finally {
        running = undefined;
      }
    });
    return running;
  };
  const listener = native.addListener?.("pushRegistrationChanged", () => { void sync(); });
  sync(true);
  return {
    sync,
    dispose() {
      controller.abort();
      clearTimeout(retry);
      listener?.remove();
      if (expiry) clearTimeout(expiry.timer);
      expiry = undefined;
    },
  };
}

export async function unregisterActivityPush(
  accessToken: string | null,
  realm: ClientEndpointRegion,
): Promise<void> {
  generation += 1;
  try {
    if (Platform.OS === "android") {
      await agentActivityNative?.configureAccount?.(null, null, null);
    } else {
      await agentActivityNative?.configureAccount?.(null);
    }
  } catch {
  }
  try {
    agentActivityNative?.setState(null);
  } catch {
  }
  await Promise.allSettled([...requests]);
  const supportedPlatform = Platform.OS === "ios" || (Platform.OS === "android" && agentActivityNative !== null);
  if (!accessToken || !supportedPlatform || getActiveSelfHostedRelay() || isExpiredJwtToken(accessToken))
    return;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 3_000);
  try {
    const baseUrl = getMobileEndpointForRealm(realm, "deviceLinkApiBaseUrl");
    await fetch(baseUrl + path, {
      method: "DELETE",
      signal: controller.signal,
      headers: { Authorization: `Bearer ${accessToken}` },
    });
  } catch {
  } finally {
    clearTimeout(timeout);
  }
}

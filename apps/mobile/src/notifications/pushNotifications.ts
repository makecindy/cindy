import { setAndroidPushAvailability } from './androidPushAvailability';
import { i18n } from '@/i18n';
import { getMobileAuthOwner, isMobileAuthOwnerCurrent, type MobileAuthOwnerGeneration } from '@/auth/authOwnerGeneration';
import { mobileDebugLog } from '@/debug/mobileDebugLog';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { Platform } from 'react-native';
import type { ClientEndpointRegion } from '@cindy/maker-shared/client-endpoints';
import type { ApiFetchOptions } from '@/api/client';
import {
  AUTH_REGION,
  BUILD_AUTH_REGION,
  getActiveMobileSessionRealm,
  getMobileEndpointForRealm,
  loadMobileEndpointsForRealm,
} from '@/config/env';
import {
  getDevServerEnvironment,
  type DevServerEnvironment,
} from '@/config/devServerEnvironment';
import { getActiveSelfHostedRelay } from '@/device-link/selfHostedRelayRouting';
import { mobileAgentNetPushScope, mobileAgentNetPushSelected, mutateMobileAgentNetPush, clearMobileAgentNetPush, refreshMobileAgentNetPushPreferences } from '@/device-link/agentNetPushRegistry';
import Notifications from './nativeNotifications';
import { readIosPushEnvironment } from './nativePushEnvironment';
import {
  ACTION_RESULT_DATA_KEY, APPROVE_ACTION, DENY_ACTION, OPEN_ACTION, PERMISSION_CATEGORY, QUESTION_CARD_CATEGORY,
  REPLY_ACTION, REPLY_CATEGORY,
} from './notificationActionIds';
import { clearNotificationBadge } from './notificationBadge';
import { buildPushTokenRegistrationBody, parseNotificationResponseDeepLink } from './pushRegistrationModel';
import { readHomeViewPreferences } from '@/session/homeViewPreferenceStore';
import {
  hasActiveMobileLiveActivityFilters,
  resolveMobileLiveActivityFilterScope,
} from '@/widgets/agentActivity';

const PUSH_ENABLED_KEY = 'cindy.push.enabled';
const PUSH_REGISTERED_KEY = 'cindy.push.registered';
const PUSH_LAST_REGISTRATION_KEY = 'cindy.push.lastRegistration';

interface PushRegistrationStatus {
  version: 1;
  at: number;
  realm: ClientEndpointRegion;
  stage: string;
  appVariant?: string;
  apnsEnv?: string;
  endpoints?: Array<{ service: 'device-link' | 'chat'; outcome: 'accepted' | 'unsupported' | 'failed'; status?: number; deliveryConfigured?: boolean }>;
}

function httpErrorStatus(error: unknown): number | undefined {
  const status = (error as { status?: unknown } | null)?.status;
  return typeof status === 'number' && Number.isInteger(status) && status >= 100 && status <= 599 ? status : undefined;
}

async function saveRegistrationStatus(status: PushRegistrationStatus, scope: PushStateScope): Promise<void> {
  const key = pushStateStorageKeys(PUSH_LAST_REGISTRATION_KEY, scope.environment).primary;
  await AsyncStorage.setItem(key, JSON.stringify(status)).catch(() => undefined);
}
const PUSH_PENDING_UNREGISTER_KEY = 'cindy.push.pendingUnregister';
const PUSH_TOKEN_PATH = '/api/device-link/push-token';
const PUSH_REALM_STATE_VERSION = 1;
const PUSH_DEVICE_TOKEN_MAX_LENGTH = 512;
const PUSH_UNREGISTER_TIMEOUT_MS = 3_000;

interface PushRealmState {
  version: typeof PUSH_REALM_STATE_VERSION;
  realms: ClientEndpointRegion[];
}

interface PushStateScope {
  environment: DevServerEnvironment;
  legacyRealm: ClientEndpointRegion;
}

function capturePushStateScope(
  legacyRealm: ClientEndpointRegion = BUILD_AUTH_REGION,
): PushStateScope {
  return { environment: getDevServerEnvironment(), legacyRealm };
}

function pushStateStorageKeys(
  baseKey: string,
  environment: DevServerEnvironment,
): {
  primary: string;
  migrationFallback: string | null;
} {
  if (AUTH_REGION !== 'dev') {
    return { primary: baseKey, migrationFallback: null };
  }
  return {
    primary: `${baseKey}.${environment}`,
    migrationFallback: environment === 'dev' ? baseKey : null,
  };
}

let pushMutationTail: Promise<void> = Promise.resolve();
let pushLifecycleGeneration = 0;
let pushTaskBadgePreferenceOwner = '';
let eventRegistration: {
  generation: number;
  owner: MobileAuthOwnerGeneration;
  agentNetScope: string | null;
  token: string;
  taskBadgeVersion: 0 | 1;
} | null = null;
let activePushRegistrations = 0;
type DevicePushToken = Awaited<ReturnType<typeof Notifications.getDevicePushTokenAsync>>;
type PushTokenRead = { generation: number; owner: MobileAuthOwnerGeneration; token?: string };
let activeTokenRead: PushTokenRead | undefined;

export function setPushTaskBadgePreferenceOwner(owner: string): void {
  pushTaskBadgePreferenceOwner = owner;
}

async function resolveDesiredTaskBadgeVersion(
  preferenceOwner: string,
  accountKey: string,
): Promise<0 | 1> {
  const supported = Platform.OS === 'ios' || (await import('./nativeTaskBadge')).supportsTaskBadgePush();
  if (!supported) return 0;
  try {
    const preferences = await readHomeViewPreferences(preferenceOwner, accountKey);
    const scope = resolveMobileLiveActivityFilterScope(preferences);
    return hasActiveMobileLiveActivityFilters(scope) ? 0 : 1;
  } catch {
    return 0;
  }
}

export function captureActivePushTokenRead(): Readonly<PushTokenRead> | undefined {
  return activeTokenRead;
}
const PERSISTENT_PUSH_CONFIG_FAILURE_COOLDOWN_MS = 15 * 60_000;
const PUSH_FAILURE_CODES = new Set([
  'AGENT_NET_NOT_READY',
  'AGENT_NET_OWNER_CHANGED',
  'AGENT_NET_PUSH_STATE_CHANGED',
  'AGENT_NET_NATIVE_BINARY_REQUIRED',
  'AGENT_NET_NOTIFICATION_SERVER_UPDATE_REQUIRED',
  'NOTIFICATION_PROVIDER_NOT_CONFIGURED',
  'INVALID_PUSH_REGISTRATION',
  'REQUEST_TIMEOUT',
  'NETWORK_ERROR',
]);
const PERSISTENT_PUSH_CONFIG_FAILURE_CODES = new Set([
  'AGENT_NET_NOTIFICATION_SERVER_UPDATE_REQUIRED',
  'NOTIFICATION_PROVIDER_NOT_CONFIGURED',
]);
type RefusedPushToken = {
  token: string;
  generation: number;
  owner: MobileAuthOwnerGeneration;
  agentNetScope: string | null;
  until: number;
};
let refusedPushTokens: RefusedPushToken[] = [];
let deferredTokenReadFailed = false;
let tokenCheckFailed = false;

const AGENT_NET_NOTIFICATION_DIAGNOSTIC_CODE_RE =
  /(?:^|\s)(AGENT_NET_NOTIFICATION_(?:CONFIG_INVALID:[A-Z0-9_]{1,32}|KEYCHAIN_FAILED:(?:ADD|UPDATE|UPDATE_RETRY):-?\d{1,10}|STORE_FAILED))(?=$|\s)/;

export function extractAllowedPushFailureCode(error: unknown): string | undefined {
  if (!error || typeof error !== 'object') return undefined;
  const rawCode = 'code' in error ? (error as { code?: unknown }).code : undefined;
  if (typeof rawCode === 'string' && PUSH_FAILURE_CODES.has(rawCode)) return rawCode;
  if (error instanceof Error) {
    if (PUSH_FAILURE_CODES.has(error.message)) return error.message;
    const diagnostic = AGENT_NET_NOTIFICATION_DIAGNOSTIC_CODE_RE.exec(error.message)?.[1];
    if (diagnostic) return diagnostic;
  }
  return undefined;
}

function isRefusalCurrent(refusal: RefusedPushToken): boolean {
  return refusal.generation === pushLifecycleGeneration
    && isMobileAuthOwnerCurrent(refusal.owner)
    && Date.now() < refusal.until;
}

function withoutRefusal(token: string, agentNetScope: string | null): RefusedPushToken[] {
  return refusedPushTokens.filter(refusal => refusal.token !== token || refusal.agentNetScope !== agentNetScope);
}

function rememberRefusedPushToken(
  error: unknown,
  token: string,
  agentNetScope: string | null,
  generation: number,
  owner: MobileAuthOwnerGeneration,
): void {
  const code = extractAllowedPushFailureCode(error);
  if (!code || !PERSISTENT_PUSH_CONFIG_FAILURE_CODES.has(code)
    || generation !== pushLifecycleGeneration || !isMobileAuthOwnerCurrent(owner)) return;
  refusedPushTokens = [
    ...withoutRefusal(token, agentNetScope).filter(isRefusalCurrent),
    { token, generation, owner, agentNetScope, until: Date.now() + PERSISTENT_PUSH_CONFIG_FAILURE_COOLDOWN_MS },
  ];
}

function currentRefusedPushTokens(): RefusedPushToken[] {
  const agentNetScope = mobileAgentNetPushScope();
  return refusedPushTokens.filter(refusal => refusal.agentNetScope === agentNetScope && isRefusalCurrent(refusal));
}

export function isPushTokenRefused(token: string): boolean {
  return currentRefusedPushTokens().some(refusal => refusal.token === token.trim());
}

async function readQueuedDeviceToken(
  generation: number,
  owner: MobileAuthOwnerGeneration,
  readToken: () => Promise<DevicePushToken> = () => Notifications.getDevicePushTokenAsync(),
): Promise<DevicePushToken> {
  const read: PushTokenRead = { generation, owner };
  activeTokenRead = read;
  try {
    const deviceToken = await readToken();
    read.token = normalizeDeviceToken(deviceToken?.data) ?? undefined;
    return deviceToken;
  } finally {
    if (activeTokenRead === read) activeTokenRead = undefined;
  }
}

async function checkAutomaticPushRegistration(
  readDeviceToken: () => Promise<DevicePushToken>,
  eventToken?: DevicePushToken,
): Promise<{ deferred: boolean; deviceToken?: DevicePushToken }> {
  let deviceToken = eventToken;
  if (currentRefusedPushTokens().length === 0) return { deferred: false, deviceToken };
  const generation = pushLifecycleGeneration;
  if (!deviceToken) {
    try {
      deviceToken = await readDeviceToken();
      deferredTokenReadFailed = false;
    } catch (error) {
      if (generation !== pushLifecycleGeneration) return { deferred: true };
      if (!deferredTokenReadFailed) {
        const code = extractAllowedPushFailureCode(error);
        mobileDebugLog('warn', 'network', 'push registration', { stage: 'deferred', failedAt: 'device-token', ...(code ? { code } : {}) });
      }
      deferredTokenReadFailed = true;
      return { deferred: true };
    }
  }
  return {
    deferred: typeof deviceToken?.data !== 'string' || !deviceToken.data.trim() || isPushTokenRefused(deviceToken.data),
    deviceToken,
  };
}

export async function shouldDeferAutomaticPushRegistration(): Promise<boolean> {
  return (await checkAutomaticPushRegistration(() => Notifications.getDevicePushTokenAsync())).deferred;
}

export function noteAutomaticPushRegistrationFailure(error: unknown, token: string, agentNetScope: string | null): void {
  rememberRefusedPushToken(error, token, agentNetScope, pushLifecycleGeneration, getMobileAuthOwner());
}

export function isPushRegistrationInFlight(): boolean {
  return activePushRegistrations > 0;
}

export function hasConfirmedPushRegistration(expectedTaskBadgeVersion?: 0 | 1): boolean {
  return eventRegistration?.generation === pushLifecycleGeneration
    && isMobileAuthOwnerCurrent(eventRegistration.owner)
    && eventRegistration.agentNetScope === mobileAgentNetPushScope()
    && (expectedTaskBadgeVersion === undefined || eventRegistration.taskBadgeVersion === expectedTaskBadgeVersion);
}

function isConfirmedPushToken(token: string | null): boolean {
  return token !== null && hasConfirmedPushRegistration() && eventRegistration?.token === token;
}

function runPushMutation<T>(operation: () => Promise<T>): Promise<T> {
  const result = pushMutationTail.then(operation, operation);
  pushMutationTail = result.then(
    () => undefined,
    () => undefined,
  );
  return result;
}

export function invalidateRotatedPushRegistration(token: string): Promise<void> {
  return runPushMutation(async () => {
    if (eventRegistration && eventRegistration.token !== token.trim()) eventRegistration = null;
  });
}

function isClientEndpointRegion(value: unknown): value is ClientEndpointRegion {
  return value === 'cn' || value === 'global';
}

async function readPushRealms(
  key: string,
  scope: PushStateScope,
): Promise<Set<ClientEndpointRegion>> {
  try {
    const storageKeys = pushStateStorageKeys(key, scope.environment);
    const primaryRaw = await AsyncStorage.getItem(storageKeys.primary);
    const raw =
      primaryRaw ??
      (storageKeys.migrationFallback
        ? await AsyncStorage.getItem(storageKeys.migrationFallback)
        : null);
    if (!raw || raw === '0') return new Set();
    if (raw === '1') return new Set([scope.legacyRealm]);
    const parsed: unknown = JSON.parse(raw);
    if (
      typeof parsed !== 'object' ||
      parsed === null ||
      (parsed as { version?: unknown }).version !== PUSH_REALM_STATE_VERSION ||
      !Array.isArray((parsed as { realms?: unknown }).realms)
    ) {
      return new Set();
    }
    return new Set(
      (parsed as PushRealmState).realms.filter(isClientEndpointRegion),
    );
  } catch {
    return new Set();
  }
}

async function writePushRealms(
  key: string,
  realms: ReadonlySet<ClientEndpointRegion>,
  scope: PushStateScope,
): Promise<void> {
  const storageKeys = pushStateStorageKeys(key, scope.environment);
  if (realms.size === 0) {
    await AsyncStorage.removeItem(storageKeys.primary);
    if (storageKeys.migrationFallback) {
      await AsyncStorage.removeItem(storageKeys.migrationFallback).catch(
        () => undefined,
      );
    }
    return;
  }
  const state: PushRealmState = {
    version: PUSH_REALM_STATE_VERSION,
    realms: (['cn', 'global'] as const).filter((realm) => realms.has(realm)),
  };
  await AsyncStorage.setItem(storageKeys.primary, JSON.stringify(state));
  if (storageKeys.migrationFallback) {
    await AsyncStorage.removeItem(storageKeys.migrationFallback).catch(
      () => undefined,
    );
  }
}

async function addPushRealm(
  key: string,
  realm: ClientEndpointRegion,
  scope: PushStateScope,
): Promise<void> {
  const realms = await readPushRealms(key, scope);
  realms.add(realm);
  await writePushRealms(key, realms, scope);
}

async function removePushRealm(
  key: string,
  realm: ClientEndpointRegion,
  scope: PushStateScope,
): Promise<void> {
  const realms = await readPushRealms(key, scope);
  realms.delete(realm);
  await writePushRealms(key, realms, scope);
}

function normalizeDeviceToken(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const token = value.trim();
  if (token.length === 0 || token.length > PUSH_DEVICE_TOKEN_MAX_LENGTH) {
    return null;
  }
  return token;
}

async function getNativeDeviceTokenBestEffort(): Promise<string | null> {
  try {
    const deviceToken = await Notifications.getDevicePushTokenAsync();
    return normalizeDeviceToken(deviceToken.data);
  } catch {
    return null;
  }
}

function deviceLinkBaseForRealm(realm: ClientEndpointRegion): string {
  return getMobileEndpointForRealm(realm, 'deviceLinkApiBaseUrl');
}

function pushTargets(realm: ClientEndpointRegion, method: 'PUT' | 'DELETE' = 'DELETE') {
  const skipDeviceLink = method === 'PUT' && (getActiveSelfHostedRelay() !== null || mobileAgentNetPushSelected());
  const targets = skipDeviceLink
    ? []
    : [{ baseUrl: deviceLinkBaseForRealm(realm), path: PUSH_TOKEN_PATH, optional: false, service: 'task' }];
  try {
    const baseUrl = getMobileEndpointForRealm(realm, 'chatApiBaseUrl');
    if (baseUrl) targets.push({ baseUrl, path: '/v1/push-token', optional: true, service: 'chat' });
  } catch { }
  return targets;
}
async function mutatePushTokens(
  apiFetch: AuthedApiFetch,
  realm: ClientEndpointRegion,
  method: 'PUT' | 'DELETE',
  body?: unknown,
  registration?: PushRegistrationStatus,
  taskBadgeVersion: 0 | 1 = 0,
) {
  await mutateMobileAgentNetPush(method, body);
  const targets = pushTargets(realm, method);
  const outcomes: NonNullable<PushRegistrationStatus['endpoints']> = [];
  const results = await Promise.allSettled(targets.map(async target => {
    const service = target.optional ? 'chat' as const : 'device-link' as const;
    try {
      let requestBody = body;
      if (method === 'PUT' && target.path === PUSH_TOKEN_PATH && body) {
        requestBody = { ...body, ...(taskBadgeVersion === 1 ? { taskBadgeVersion: 1 } : {}) };
      }
      const response = await apiFetch<{ deliveryConfigured?: unknown } | null>(target.path, { baseUrl: target.baseUrl, method, headers: { 'Accept-Language': i18n.language || 'en' }, ...(requestBody ? { body: requestBody } : {}) });
      const deliveryConfigured = method === 'PUT' && typeof response?.deliveryConfigured === 'boolean'
        ? response.deliveryConfigured : undefined;
      outcomes.push({ service, outcome: 'accepted', ...(deliveryConfigured === undefined ? {} : { deliveryConfigured }) });
      return { service: target.service, deliveryConfigured: deliveryConfigured === true };
    }
    catch (error) {
      const status = httpErrorStatus(error);
      if (target.optional && [404, 405].includes(status ?? 0)) {
        outcomes.push({ service, outcome: 'unsupported', ...(status ? { status } : {}) });
        return { service: target.service, deliveryConfigured: false };
      }
      outcomes.push({ service, outcome: 'failed', ...(status ? { status } : {}) });
      throw error;
    }
  }));
  if (registration) registration.endpoints = outcomes;
  for (const result of results) if (result.status === 'rejected') throw result.reason;
  const configured = (service: string) => results.some(result => result.status === 'fulfilled'
    && result.value.service === service && result.value.deliveryConfigured);
  return { task: configured('task'), chat: configured('chat') };
}

function pushDeleteBody(token: string | null): { token: string } | undefined {
  return token ? { token } : undefined;
}

async function deletePushTokenWithAccessToken(
  realm: ClientEndpointRegion,
  accessToken: string,
): Promise<void> {
  await loadMobileEndpointsForRealm(realm);
  const deviceToken = await getNativeDeviceTokenBestEffort();
  const controller = new AbortController();
  const timer = setTimeout(
    () => controller.abort(),
    PUSH_UNREGISTER_TIMEOUT_MS,
  );
  try {
    const results = await Promise.allSettled(pushTargets(realm).map(async target => {
    const response = await fetch(
      target.baseUrl + target.path,
      {
        method: 'DELETE',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          ...(deviceToken ? { 'content-type': 'application/json' } : {}),
        },
        ...(deviceToken
          ? { body: JSON.stringify({ token: deviceToken }) }
          : {}),
        signal: controller.signal,
      },
    );
    if (!response.ok && !(target.optional && [404,405].includes(response.status))) {
      throw new Error(`unregister failed: ${response.status}`);
    }
    }));
    for (const result of results) if (result.status === 'rejected') throw result.reason;
  } finally {
    clearTimeout(timer);
  }
}

export function isPushSupported(): boolean {
  return Platform.OS === 'ios' || Platform.OS === 'android';
}

const pushPreferenceListeners = new Set<(signedOut?: boolean) => void>();
export function subscribePushPreferences(listener: (signedOut?: boolean) => void) {
  pushPreferenceListeners.add(listener); return () => { pushPreferenceListeners.delete(listener); };
}
export async function readPushPreviewEnabled() { return (await AsyncStorage.getItem('cindy.push.preview')) !== '0'; }
export async function writePushPreviewEnabled(enabled: boolean) {
  await AsyncStorage.setItem('cindy.push.preview', enabled ? '1' : '0');
  await refreshMobileAgentNetPushPreferences();
  for (const listener of pushPreferenceListeners) listener();
}
export async function readPushEnabled(): Promise<boolean> {
  try {
    return (await AsyncStorage.getItem(PUSH_ENABLED_KEY)) === '1';
  } catch {
    return false;
  }
}

export async function writePushEnabled(enabled: boolean): Promise<void> {
  await AsyncStorage.setItem(PUSH_ENABLED_KEY, enabled ? '1' : '0');
  if (!enabled) clearMobileAgentNetPush();
  if (!enabled && isPushSupported()) await clearNotificationBadge().catch(() => undefined);
  for (const listener of pushPreferenceListeners) listener();
}

export async function registerNotificationActionCategories(): Promise<void> {
  if (Platform.OS !== 'ios') return;
  const background = { opensAppToForeground: false };
  await Notifications.setNotificationCategoryAsync(PERMISSION_CATEGORY, [
    { identifier: APPROVE_ACTION, buttonTitle: i18n.t('interaction.permission.allowOnce'),
      options: { ...background, isAuthenticationRequired: true } },
    { identifier: DENY_ACTION, buttonTitle: i18n.t('interaction.permission.deny'),
      options: { ...background, isDestructive: true } },
  ]);
  const reply = {
    identifier: REPLY_ACTION, buttonTitle: i18n.t('message.renderer.reply'), options: background,
    textInput: { submitButtonTitle: i18n.t('message.renderer.reply'), placeholder: i18n.t('settings.notifications.actionReplyPlaceholder') },
  };
  await Notifications.setNotificationCategoryAsync(REPLY_CATEGORY, [reply]);
  const open = { identifier: OPEN_ACTION, buttonTitle: i18n.t('plugins.openTask'), options: { opensAppToForeground: true } };
  await Notifications.setNotificationCategoryAsync(QUESTION_CARD_CATEGORY, [reply, open]);
}

export function configureForegroundNotificationBehavior(
  isReading: (path: string) => boolean = () => false,
  current: () => boolean = () => true,
): void {
  Notifications.setNotificationHandler({
    handleNotification: async notification => {
      const generation = pushLifecycleGeneration;
      const route = parseNotificationResponseDeepLink({ notification });
      const enabled = await readPushEnabled();
      const stillCurrent = () => generation === pushLifecycleGeneration && current();
      const unread = enabled && stillCurrent() && !!route && !isReading(route);
      const undelivered = stillCurrent() && notification.request.content.data?.[ACTION_RESULT_DATA_KEY] === true;
      const show = undelivered || (unread && !!route?.startsWith('/companions/groups/'));
      return { shouldShowBanner: show, shouldShowList: undelivered || unread, shouldPlaySound: show, shouldSetBadge: false };
    },
  });
}

export type PushSyncResult =
  | 'registered'
  | 'unregistered'
  | 'permission-denied'
  | 'unsupported'
  | 'local-only'
  | 'skipped';

export type AuthedApiFetch = <T>(
  path: string,
  opts: Omit<ApiFetchOptions, 'token'>,
) => Promise<T>;

async function syncPushRegistrationInternal(
  opts: {
    enabled: boolean;
    automatic: boolean;
    apiFetch: AuthedApiFetch;
    deviceToken?: DevicePushToken;
    onPermissionGranted?: () => Promise<void>;
  },
  lifecycleGeneration: number,
  registration: PushRegistrationStatus,
  stateScope: PushStateScope,
  owner: MobileAuthOwnerGeneration,
): Promise<PushSyncResult> {
  const registrationCurrent = () => lifecycleGeneration === pushLifecycleGeneration
    && (!opts.enabled || !!owner.accountKey && isMobileAuthOwnerCurrent(owner));
  if (!isPushSupported()) return 'unsupported';
  if (!registrationCurrent()) return 'skipped';
  const realm = stateScope.legacyRealm;
  if (opts.enabled && opts.deviceToken) {
    const desiredTaskBadgeVersion = await resolveDesiredTaskBadgeVersion(
      pushTaskBadgePreferenceOwner,
      owner.accountKey,
    );
    if (!registrationCurrent()) return 'skipped';
    const registered = hasConfirmedPushRegistration(desiredTaskBadgeVersion)
      && isConfirmedPushToken(normalizeDeviceToken(opts.deviceToken.data));
    if (registered) return 'skipped';
  }
  eventRegistration = null;

  if (!opts.enabled) {
    const registeredRealms = await readPushRealms(
      PUSH_REGISTERED_KEY,
      stateScope,
    );
    if (!registrationCurrent()) return 'skipped';
    if (!registeredRealms.has(realm)) return 'skipped';
    const token = await getNativeDeviceTokenBestEffort();
    if (!registrationCurrent()) return 'skipped';
    try {
      await mutatePushTokens(opts.apiFetch, realm, 'DELETE', pushDeleteBody(token));
    } catch (error) {
      await addPushRealm(PUSH_PENDING_UNREGISTER_KEY, realm, stateScope).catch(
        () => undefined,
      );
      throw error;
    }
    await removePushRealm(PUSH_REGISTERED_KEY, realm, stateScope);
    await removePushRealm(PUSH_PENDING_UNREGISTER_KEY, realm, stateScope);
    return 'unregistered';
  }

  registration.stage = 'permission';
  let permission = await Notifications.getPermissionsAsync();
  if (!registrationCurrent()) return 'skipped';
  if (permission.status !== 'granted' && permission.canAskAgain) {
    permission = await Notifications.requestPermissionsAsync({
      ios: { allowAlert: true, allowSound: true, allowBadge: true },
    });
    if (!registrationCurrent()) return 'skipped';
  }
  if (permission.status !== 'granted') {
    mobileDebugLog('warn', 'network', 'push registration', { stage: 'permission-denied', realm });
    return 'permission-denied';
  }

  if (Platform.OS === 'android') await opts.onPermissionGranted?.();
  if (lifecycleGeneration !== pushLifecycleGeneration) return 'skipped';

  let deviceToken;
  registration.stage = 'device-token';
  try {
    deviceToken = opts.deviceToken ?? await readQueuedDeviceToken(lifecycleGeneration, owner);
  }
  catch (error) {
    if (!registrationCurrent()) return 'skipped';
    if (Platform.OS === 'android') return 'local-only';
    throw error;
  }
  if (!registrationCurrent()) return 'skipped';
  registration.stage = 'signing-environment';
  const apnsEnvironment = Platform.OS === 'ios' ? await readIosPushEnvironment() : undefined;
  if (!registrationCurrent()) return 'skipped';
  const body = buildPushTokenRegistrationBody({
    token: typeof deviceToken.data === 'string' ? deviceToken.data : '',
    region: AUTH_REGION,
    apnsEnvironment,
    platform: Platform.OS === 'android' ? 'android' : 'ios',
  });
  if (!body) return 'skipped';
  Object.assign(registration, { stage: 'registering', appVariant: body.appVariant, apnsEnv: body.apnsEnv });
  await saveRegistrationStatus(registration, stateScope);
  mobileDebugLog('info', 'network', 'push registration', { stage: 'registering', realm,
    appVariant: body.appVariant, apnsEnv: body.apnsEnv });

  await addPushRealm(PUSH_REGISTERED_KEY, realm, stateScope);
  if (!registrationCurrent()) {
    await addPushRealm(PUSH_PENDING_UNREGISTER_KEY, realm, stateScope);
    return 'skipped';
  }
  let delivery: { task: boolean; chat: boolean };
  let agentNetScope: string | null = null;
  let taskBadgeVersion: 0 | 1;
  try {
    const preview = await readPushPreviewEnabled();
    taskBadgeVersion = await resolveDesiredTaskBadgeVersion(
      pushTaskBadgePreferenceOwner,
      owner.accountKey,
    );
    if (!registrationCurrent()) return 'skipped';
    agentNetScope = mobileAgentNetPushScope();
    if (opts.automatic && isPushTokenRefused(body.token)) return 'skipped';
    delivery = await mutatePushTokens(opts.apiFetch, realm, 'PUT', { ...body, preview }, registration, taskBadgeVersion);
  } catch (error) {
    rememberRefusedPushToken(error, body.token, agentNetScope, lifecycleGeneration, owner);
    if (registrationCurrent() && Platform.OS === 'android') {
      setAndroidPushAvailability('unavailable');
      return 'local-only';
    }
    if (!registrationCurrent()) {
      await addPushRealm(PUSH_PENDING_UNREGISTER_KEY, realm, stateScope).catch(
        () => undefined,
      );
    } else if (!await readPushEnabled()) {
      await addPushRealm(PUSH_PENDING_UNREGISTER_KEY, realm, stateScope);
      try {
        if (!registrationCurrent()) throw error;
        await mutatePushTokens(opts.apiFetch, realm, 'DELETE', { token: body.token });
        await removePushRealm(PUSH_REGISTERED_KEY, realm, stateScope);
        await removePushRealm(PUSH_PENDING_UNREGISTER_KEY, realm, stateScope);
      } catch { }
    }
    throw error;
  }
  if (!registrationCurrent()) {
    await addPushRealm(PUSH_PENDING_UNREGISTER_KEY, realm, stateScope);
    return 'skipped';
  }
  await removePushRealm(PUSH_PENDING_UNREGISTER_KEY, realm, stateScope);
  eventRegistration = { generation: lifecycleGeneration, owner, agentNetScope, token: body.token, taskBadgeVersion };
  refusedPushTokens = withoutRefusal(body.token, agentNetScope);
  if (Platform.OS === 'android') setAndroidPushAvailability(delivery.task && delivery.chat ? 'available' : 'unavailable');
  mobileDebugLog('info', 'network', 'push registration', { stage: 'registered', realm,
    appVariant: body.appVariant, apnsEnv: body.apnsEnv });
  return 'registered';
}

export function syncPushRegistration(opts: {
  enabled: boolean;
  apiFetch: AuthedApiFetch;
  deviceToken?: DevicePushToken;
  tokenRead?: Readonly<PushTokenRead>;
  skipConfirmed?: boolean;
  onPermissionGranted?: () => Promise<void>;
}): Promise<PushSyncResult> {
  const lifecycleGeneration = pushLifecycleGeneration;
  const owner = getMobileAuthOwner();
  const tokenRead = opts.tokenRead;
  const eventToken = normalizeDeviceToken(opts.deviceToken?.data);
  const registrationCurrent = () => lifecycleGeneration === pushLifecycleGeneration && isMobileAuthOwnerCurrent(owner);
  if (opts.enabled) activePushRegistrations += 1;
  return runPushMutation(async () => {
    try {
      if (!opts.enabled) { deferredTokenReadFailed = false; tokenCheckFailed = false; }
      if (
        opts.enabled && tokenRead && eventToken
        && tokenRead.generation === lifecycleGeneration
        && isMobileAuthOwnerCurrent(tokenRead.owner)
        && tokenRead.token === eventToken
      ) {
        return 'skipped';
      }
      const automatic = opts.enabled && !!(opts.skipConfirmed || opts.deviceToken);
      let deviceToken = opts.deviceToken;
      if (automatic) {
        if (opts.skipConfirmed && !await readPushEnabled()) return 'skipped';
        const desiredTaskBadgeVersion = opts.skipConfirmed
          ? await resolveDesiredTaskBadgeVersion(pushTaskBadgePreferenceOwner, owner.accountKey)
          : undefined;
        if (!registrationCurrent()) return 'skipped';
        const readFreshToken = Platform.OS === 'android' ? Notifications.getFreshDevicePushTokenAsync : undefined;
        if (readFreshToken && eventToken && !isConfirmedPushToken(eventToken)) {
          let code: string | undefined;
          const current = await readQueuedDeviceToken(lifecycleGeneration, owner, readFreshToken)
            .catch((error: unknown) => { code = extractAllowedPushFailureCode(error); return undefined; });
          if (!await readPushEnabled() || !registrationCurrent()) return 'skipped';
          const checked = normalizeDeviceToken(current?.data) !== null;
          if (checked) deviceToken = current;
          else if (!tokenCheckFailed) {
            mobileDebugLog('warn', 'network', 'push registration', { stage: 'unverified', failedAt: 'device-token', ...(code ? { code } : {}) });
          }
          tokenCheckFailed = !checked;
        }
        if (opts.skipConfirmed && hasConfirmedPushRegistration(desiredTaskBadgeVersion)
          && (!deviceToken || isConfirmedPushToken(normalizeDeviceToken(deviceToken.data)))) return 'registered';
        const check = await checkAutomaticPushRegistration(
          () => readQueuedDeviceToken(lifecycleGeneration, owner), deviceToken);
        if (check.deferred || !registrationCurrent()) return 'skipped';
        deviceToken = check.deviceToken;
      }
      const scope = capturePushStateScope(getActiveMobileSessionRealm());
      const registration: PushRegistrationStatus = { version: 1, at: Date.now(), realm: scope.legacyRealm, stage: 'starting' };
      const fromTokenEvent = !!opts.deviceToken;
      let advanced = !fromTokenEvent;
      if (opts.enabled && !fromTokenEvent) await saveRegistrationStatus(registration, scope);
      try {
        const result = await syncPushRegistrationInternal({ ...opts, automatic, deviceToken }, lifecycleGeneration, registration, scope, owner);
        advanced ||= registration.stage !== 'starting';
        registration.stage = result;
        if (!opts.enabled) refusedPushTokens = [];
        return result;
      } catch (error: unknown) {
        advanced ||= registration.stage !== 'starting';
        const status = httpErrorStatus(error);
        const code = extractAllowedPushFailureCode(error);
        const failureStage = registration.stage;
        registration.stage = `failed:${failureStage}`;
        mobileDebugLog('warn', 'network', 'push registration', { stage: 'failed',
          ...(typeof status === 'number' ? { status } : {}),
          ...(code ? { code } : {}),
          ...(!code && typeof status !== 'number' ? { failedAt: failureStage } : {}) });
        throw error;
      } finally {
        if (opts.enabled && advanced) await saveRegistrationStatus({ ...registration, at: Date.now() }, scope);
      }
    } finally {
      if (opts.enabled) activePushRegistrations = Math.max(0, activePushRegistrations - 1);
    }
  });
}

export async function enablePushNotifications(opts: {
  apiFetch: AuthedApiFetch;
  onEnabled: () => void;
}): Promise<PushSyncResult> {
  let enabledLocally = false;
  const enableLocally = async () => {
    await writePushEnabled(true);
    opts.onEnabled();
    enabledLocally = true;
  };
  const result = await syncPushRegistration({ enabled: true, apiFetch: opts.apiFetch,
    onPermissionGranted: enableLocally });
  if (result !== 'permission-denied' && !enabledLocally) await enableLocally();
  return result;
}

async function unregisterPushTokenBestEffortInternal(
  realm: ClientEndpointRegion,
  accessToken: string | null,
): Promise<void> {
  if (!isPushSupported()) return;
  const stateScope = capturePushStateScope(realm);
  try {
    const registeredRealms = await readPushRealms(
      PUSH_REGISTERED_KEY,
      stateScope,
    );
    if (!registeredRealms.has(realm)) return;

    await addPushRealm(PUSH_PENDING_UNREGISTER_KEY, realm, stateScope);
    if (!accessToken) return;

    await deletePushTokenWithAccessToken(realm, accessToken);
    await removePushRealm(PUSH_REGISTERED_KEY, realm, stateScope);
    await removePushRealm(PUSH_PENDING_UNREGISTER_KEY, realm, stateScope);
  } catch {
    await addPushRealm(PUSH_PENDING_UNREGISTER_KEY, realm, stateScope).catch(
      () => undefined,
    );
  }
}

export function unregisterPushTokenBestEffort(
  accessToken: string | null,
  realm: ClientEndpointRegion = getActiveMobileSessionRealm(),
): Promise<void> {
  pushLifecycleGeneration += 1;
  pushTaskBadgePreferenceOwner = '';
  if (isPushSupported()) void clearNotificationBadge().catch(() => undefined);
  clearMobileAgentNetPush();
  eventRegistration = null;
  refusedPushTokens = [];
  deferredTokenReadFailed = false;
  tokenCheckFailed = false;
  activeTokenRead = undefined;
  if (Platform.OS === 'android') setAndroidPushAvailability('unknown');
  for (const listener of pushPreferenceListeners) listener(true);
  return unregisterPushTokenBestEffortInternal(realm, accessToken);
}

async function retryPendingUnregisterInternal(
  apiFetch: AuthedApiFetch,
): Promise<boolean> {
  if (!isPushSupported()) return true;
  const realm = getActiveMobileSessionRealm();
  const stateScope = capturePushStateScope(realm);
  const pendingRealms = await readPushRealms(
    PUSH_PENDING_UNREGISTER_KEY,
    stateScope,
  );
  if (!pendingRealms.has(realm)) return true;
  eventRegistration = null;

  try {
    const token = await getNativeDeviceTokenBestEffort();
    await mutatePushTokens(apiFetch, realm, 'DELETE', pushDeleteBody(token));
    await removePushRealm(PUSH_PENDING_UNREGISTER_KEY, realm, stateScope);
    await removePushRealm(PUSH_REGISTERED_KEY, realm, stateScope);
    return true;
  } catch {
    return false;
  }
}

export function retryPendingUnregister(
  apiFetch: AuthedApiFetch,
): Promise<boolean> {
  return runPushMutation(() => retryPendingUnregisterInternal(apiFetch));
}

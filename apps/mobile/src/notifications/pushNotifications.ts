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
import { mobileAgentNetPushSelected, mutateMobileAgentNetPush, clearMobileAgentNetPush, refreshMobileAgentNetPushPreferences } from '@/device-link/agentNetPushRegistry';
import Notifications from './nativeNotifications';
import { readIosPushEnvironment } from './nativePushEnvironment';
import {
  ACTION_RESULT_DATA_KEY, APPROVE_ACTION, DENY_ACTION, OPEN_ACTION, PERMISSION_CATEGORY, QUESTION_CARD_CATEGORY,
  REPLY_ACTION, REPLY_CATEGORY,
} from './notificationActionIds';
import { clearNotificationBadge } from './notificationBadge';
import { buildPushTokenRegistrationBody, parseNotificationResponseDeepLink } from './pushRegistrationModel';

/** APNs / FCM registration, scoped to the current account realm and lifecycle. */
const PUSH_ENABLED_KEY = 'cindy.push.enabled';
/** 成功或可能成功注册过 token 的区域集合，避免把注销请求发到错误区域。 */
const PUSH_REGISTERED_KEY = 'cindy.push.registered';
// Last registration attempt, not a delivery receipt. One bounded phone-local
// snapshot lets support distinguish registration from the compensation marker.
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
  // No token, account identity, endpoint URL, payload, or raw error is persisted.
  // This is registration state, independent of optional debug log recording.
  const key = pushStateStorageKeys(PUSH_LAST_REGISTRATION_KEY, scope.environment).primary;
  await AsyncStorage.setItem(key, JSON.stringify(status)).catch(() => undefined);
}
/**
 * 注销失败的区域集合。只允许在以后重新持有同一区域登录态时补偿，
 * 不会用 CN token 请求 Global，也不会用 Global token 请求 CN。
 */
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

/** 一次 mutation 内冻结存储 namespace，不能在异步读写之间重新取当前环境。 */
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
    // 旧 CindyDev 只连接 Dev；无环境后缀的存量状态只能归到 Dev，绝不能
    // 在首次切到 Release 时误迁移过去。
    migrationFallback: environment === 'dev' ? baseKey : null,
  };
}

/** React effects / token listener / 设置页可能同时触发，串行化避免注册与撤销倒序。 */
let pushMutationTail: Promise<void> = Promise.resolve();
/**
 * 终止登录不能排在 apiFetch 后面等待，否则 apiFetch 的 terminal handler 正在
 * await 注销时会形成环。注销递增 generation，使旧生命周期的排队操作失效。
 */
let pushLifecycleGeneration = 0;
// Memory-only lease: rotation events cannot create a subscription during logout or bootstrap.
let eventRegistration: { generation: number; owner: MobileAuthOwnerGeneration; token: string } | null = null;
let activePushRegistrations = 0;
let nextTokenReadId = 0;
let activeTokenRead: { id: number; generation: number; owner: MobileAuthOwnerGeneration } | null = null;
let lastCompletedTokenRead: { id: number; generation: number; owner: MobileAuthOwnerGeneration; token: string } | null = null;
/**
 * Cooldown for automatic foreground/profile recovery after persistent server-side
 * push configuration rejections (never falls back to unencrypted device-link push).
 */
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
let persistentConfigFailure: {
  generation: number;
  owner: MobileAuthOwnerGeneration;
  code: string;
  until: number;
} | null = null;

function extractAllowedPushFailureCode(error: unknown): string | undefined {
  if (!error || typeof error !== 'object') return undefined;
  const rawCode = 'code' in error ? (error as { code?: unknown }).code : undefined;
  if (typeof rawCode === 'string' && PUSH_FAILURE_CODES.has(rawCode)) return rawCode;
  if (error instanceof Error && PUSH_FAILURE_CODES.has(error.message)) return error.message;
  return undefined;
}

function rememberPersistentPushConfigFailure(error: unknown, generation: number, owner: MobileAuthOwnerGeneration): void {
  const code = extractAllowedPushFailureCode(error);
  if (code && PERSISTENT_PUSH_CONFIG_FAILURE_CODES.has(code)
    && generation === pushLifecycleGeneration && isMobileAuthOwnerCurrent(owner)) {
    persistentConfigFailure = {
      generation, owner, code, until: Date.now() + PERSISTENT_PUSH_CONFIG_FAILURE_COOLDOWN_MS,
    };
  }
}

/** Directory refresh is automatic recovery too; Settings retries intentionally bypass this check. */
export function shouldDeferAutomaticPushRegistration(): boolean {
  return !!persistentConfigFailure
    && persistentConfigFailure.generation === pushLifecycleGeneration
    && isMobileAuthOwnerCurrent(persistentConfigFailure.owner)
    && Date.now() < persistentConfigFailure.until;
}

export function noteAutomaticPushRegistrationFailure(error: unknown): void {
  rememberPersistentPushConfigFailure(error, pushLifecycleGeneration, getMobileAuthOwner());
}

export function isPushRegistrationInFlight(): boolean {
  return activePushRegistrations > 0;
}

function runPushMutation<T>(operation: () => Promise<T>): Promise<T> {
  const result = pushMutationTail.then(operation, operation);
  pushMutationTail = result.then(
    () => undefined,
    () => undefined,
  );
  return result;
}

function isClientEndpointRegion(value: unknown): value is ClientEndpointRegion {
  return value === 'cn' || value === 'global';
}

/**
 * v1 以前两个 key 都是 '0'/'1'。旧版没有区域字段：由仍持有登录上下文的
 * 调用方提供迁移区域，避免把历史状态错误归到安装包区域。
 */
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
  // 自建中转不转发系统推送(docs/self-hosted-relay-plan.md §5.3、§7):这时不在官方 device-link
  // 登记 token;注销仍发往官方地址(realm 缓存,不受中转覆盖),清掉以前的登记。
  const skipDeviceLink = method === 'PUT' && (getActiveSelfHostedRelay() !== null || mobileAgentNetPushSelected());
  const targets = skipDeviceLink
    ? []
    : [{ baseUrl: deviceLinkBaseForRealm(realm), path: PUSH_TOKEN_PATH, optional: false, service: 'task' }];
  try {
    const baseUrl = getMobileEndpointForRealm(realm, 'chatApiBaseUrl');
    if (baseUrl) targets.push({ baseUrl, path: '/v1/push-token', optional: true, service: 'chat' });
  } catch { /* Older endpoint snapshots do not advertise chat. */ }
  return targets;
}
async function mutatePushTokens(apiFetch: AuthedApiFetch, realm: ClientEndpointRegion, method: 'PUT' | 'DELETE', body?: unknown, registration?: PushRegistrationStatus) {
  await mutateMobileAgentNetPush(method, body);
  const targets = pushTargets(realm, method);
  const outcomes: NonNullable<PushRegistrationStatus['endpoints']> = [];
  const results = await Promise.allSettled(targets.map(async target => {
    const service = target.optional ? 'chat' as const : 'device-link' as const;
    try {
      let requestBody = body;
      if (method === 'PUT' && target.path === PUSH_TOKEN_PATH && body) {
        const supported = Platform.OS === 'ios' || (await import('./nativeTaskBadge')).supportsTaskBadgePush();
        requestBody = { ...body, ...(supported ? { taskBadgeVersion: 1 } : {}) };
      }
      const response = await apiFetch<{ deliveryConfigured?: unknown } | null>(target.path, { baseUrl: target.baseUrl, method, headers: { 'Accept-Language': i18n.language || 'en' }, ...(requestBody ? { body: requestBody } : {}) });
      // Older servers can accept tokens with no sending provider configured.
      // Only an explicit capability allows Android to release the direct channel.
      const deliveryConfigured = method === 'PUT' && typeof response?.deliveryConfigured === 'boolean'
        ? response.deliveryConfigured : undefined;
      outcomes.push({ service, outcome: 'accepted', ...(deliveryConfigured === undefined ? {} : { deliveryConfigured }) });
      return { service: target.service, deliveryConfigured: deliveryConfigured === true };
    }
    catch (error) {
      // An older chat server can roll forward independently of existing task pushes.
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

/**
 * 清理登录态时不能走 apiFetch：401 terminal handler 可能正在等待当前清理，
 * 形成自等待。调用方必须在切换 realm / 清空旧 access token 前进入此函数。
 */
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

/**
 * Registers the buttons a task alert can carry (iOS; Android alerts are drawn by the app's
 * own receiver and stay as they are). The push service picks a category per alert; an alert
 * without one, or an app that has not registered it, simply has no buttons. Wording is the
 * permission card's, so the alert and the app say the same thing. "Allow once" needs an
 * unlocked device (a worn, unlocked Apple Watch counts); denying and replying do not.
 */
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
  // The question card adds the option buttons when the alert is expanded; these are the buttons
  // every question alert has.
  // With "Reply" alone a long press goes straight to typing and never shows the expanded alert,
  // so a question also offers to open the task.
  const open = { identifier: OPEN_ACTION, buttonTitle: i18n.t('plugins.openTask'), options: { opensAppToForeground: true } };
  await Notifications.setNotificationCategoryAsync(QUESTION_CARD_CATEGORY, [reply, open]);
}

/** Suppress a foreground banner only while its conversation and thread are visible. */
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
      // Action failures remain visible even when ordinary push previews are suppressed.
      const undelivered = stillCurrent() && notification.request.content.data?.[ACTION_RESULT_DATA_KEY] === true;
      const show = undelivered || (unread && !!route?.startsWith('/companions/groups/'));
      // TaskBadgeBridge owns the foreground count. A push is not another task:
      // never increment here or overwrite the projection with an older payload.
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

/** AuthContext.apiFetch 的最小形状(带 Bearer + 401 自动 refresh)。 */
export type AuthedApiFetch = <T>(
  path: string,
  opts: Omit<ApiFetchOptions, 'token'>,
) => Promise<T>;

/**
 * 把本机开关状态同步到当前会话区域的 server 注册表。开 → 请求权限 + 拿 APNs
 * token + PUT；关 → 曾在当前区域注册过才 DELETE。
 */
async function syncPushRegistrationInternal(
  opts: {
    enabled: boolean;
    apiFetch: AuthedApiFetch;
    deviceToken?: Awaited<ReturnType<typeof Notifications.getDevicePushTokenAsync>>;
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
    // Only a token this lifecycle already registered is a duplicate. After a failed first
    // registration there is no lease, so a later valid token event must be able to recover it;
    // logout and account switches are fenced by registrationCurrent() instead.
    const registered = eventRegistration?.generation === lifecycleGeneration
      && isMobileAuthOwnerCurrent(eventRegistration.owner) && eventRegistration.token === opts.deviceToken.data;
    if (registered) return 'skipped';
  }
  // A new registration or opt-out supersedes the previous successful state.
  // Until it succeeds, recovery must retry even when initiated outside the bridge.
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

  // Android direct delivery must start while the Activity is visible, without
  // waiting for Google. iOS keeps its existing register-before-enable behavior.
  if (Platform.OS === 'android') await opts.onPermissionGranted?.();
  if (lifecycleGeneration !== pushLifecycleGeneration) return 'skipped';

  let deviceToken;
  registration.stage = 'device-token';
  // iOS emits a token event for every native token read, even when unchanged.
  // Rotation listeners must reuse the event's token instead of feeding a loop.
  try {
    if (opts.deviceToken) {
      deviceToken = opts.deviceToken;
    } else {
      const readId = ++nextTokenReadId;
      activeTokenRead = { id: readId, generation: lifecycleGeneration, owner };
      try {
        deviceToken = await Notifications.getDevicePushTokenAsync();
        if (typeof deviceToken?.data === 'string' && deviceToken.data) {
          lastCompletedTokenRead = { id: readId, generation: lifecycleGeneration, owner, token: deviceToken.data };
        }
      } finally {
        if (activeTokenRead?.id === readId) activeTokenRead = null;
      }
    }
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

  // PUT 响应丢失时无法判断服务端是否提交，发出前即标记“可能已注册”；
  // 后续只能在该区域持有有效会话时做幂等 DELETE。
  await addPushRealm(PUSH_REGISTERED_KEY, realm, stateScope);
  if (!registrationCurrent()) {
    await addPushRealm(PUSH_PENDING_UNREGISTER_KEY, realm, stateScope);
    return 'skipped';
  }
  let delivery: { task: boolean; chat: boolean };
  try {
    const preview = await readPushPreviewEnabled();
    if (!registrationCurrent()) return 'skipped';
    delivery = await mutatePushTokens(opts.apiFetch, realm, 'PUT', { ...body, preview }, registration);
  } catch (error) {
    if (registrationCurrent() && Platform.OS === 'android') {
      setAndroidPushAvailability('unavailable');
      return 'local-only';
    }
    if (!registrationCurrent()) {
      await addPushRealm(PUSH_PENDING_UNREGISTER_KEY, realm, stateScope).catch(
        () => undefined,
      );
    } else if (!await readPushEnabled()) {
      // A failed first enable must not leave either endpoint subscribed while
      // Settings still shows off. DELETE both: a lost PUT response is ambiguous.
      await addPushRealm(PUSH_PENDING_UNREGISTER_KEY, realm, stateScope);
      try {
        if (!registrationCurrent()) throw error;
        await mutatePushTokens(opts.apiFetch, realm, 'DELETE', { token: body.token });
        await removePushRealm(PUSH_REGISTERED_KEY, realm, stateScope);
        await removePushRealm(PUSH_PENDING_UNREGISTER_KEY, realm, stateScope);
      } catch { /* Keep the existing same-realm compensation marker for reconnect. */ }
    }
    throw error;
  }
  if (!registrationCurrent()) {
    await addPushRealm(PUSH_PENDING_UNREGISTER_KEY, realm, stateScope);
    return 'skipped';
  }
  await removePushRealm(PUSH_PENDING_UNREGISTER_KEY, realm, stateScope);
  eventRegistration = { generation: lifecycleGeneration, owner, token: body.token };
  persistentConfigFailure = null;
  // Both services must explicitly report configured cloud delivery before auto
  // mode may stop the shared native fallback. Registration alone is insufficient.
  if (Platform.OS === 'android') setAndroidPushAvailability(delivery.task && delivery.chat ? 'available' : 'unavailable');
  mobileDebugLog('info', 'network', 'push registration', { stage: 'registered', realm,
    appVariant: body.appVariant, apnsEnv: body.apnsEnv });
  return 'registered';
}

export function syncPushRegistration(opts: {
  enabled: boolean;
  apiFetch: AuthedApiFetch;
  deviceToken?: Awaited<ReturnType<typeof Notifications.getDevicePushTokenAsync>>;
  /** Profile/foreground recovery can reuse a confirmed registration for this owner. */
  skipConfirmed?: boolean;
  /** Android settings opt-in, after system permission and before token acquisition. */
  onPermissionGranted?: () => Promise<void>;
}): Promise<PushSyncResult> {
  const lifecycleGeneration = pushLifecycleGeneration;
  const owner = getMobileAuthOwner();
  // iOS synchronously emits addPushTokenListener while getDevicePushTokenAsync() is running.
  // Tag callbacks queued during our own read so if the parent attempt fails we do not hammer
  // the exact same failing registration again 30ms later for the echoed token.
  const echoedTokenReadId = opts.enabled
    && opts.deviceToken
    && activeTokenRead?.generation === lifecycleGeneration
    && isMobileAuthOwnerCurrent(activeTokenRead.owner)
    ? activeTokenRead.id
    : null;
  if (opts.enabled) activePushRegistrations += 1;
  return runPushMutation(async () => {
    try {
      if (
        echoedTokenReadId !== null
        && lastCompletedTokenRead?.id === echoedTokenReadId
        && lastCompletedTokenRead.generation === lifecycleGeneration
        && isMobileAuthOwnerCurrent(lastCompletedTokenRead.owner)
        && lastCompletedTokenRead.token === opts.deviceToken?.data
      ) {
        return 'skipped';
      }
      if (opts.enabled && (opts.skipConfirmed || opts.deviceToken)) {
        // A Settings opt-out may have run while this recovery was queued.
        if (opts.skipConfirmed && !await readPushEnabled()) return 'skipped';
        if (opts.skipConfirmed
          && lifecycleGeneration === pushLifecycleGeneration && isMobileAuthOwnerCurrent(owner)
          && eventRegistration?.generation === lifecycleGeneration && isMobileAuthOwnerCurrent(eventRegistration.owner)) {
          return 'registered';
        }
        if (shouldDeferAutomaticPushRegistration()) {
          return 'skipped';
        }
      }
      const scope = capturePushStateScope(getActiveMobileSessionRealm());
      const registration: PushRegistrationStatus = { version: 1, at: Date.now(), realm: scope.legacyRealm, stage: 'starting' };
      // A token-listener callback that dedupes or is fenced must not replace the evidence
      // of the registration attempt that triggered it.
      const fromTokenEvent = !!opts.deviceToken;
      let advanced = !fromTokenEvent;
      if (opts.enabled && !fromTokenEvent) await saveRegistrationStatus(registration, scope);
      try {
        const result = await syncPushRegistrationInternal(opts, lifecycleGeneration, registration, scope, owner);
        advanced ||= registration.stage !== 'starting';
        registration.stage = result;
        if (!opts.enabled) persistentConfigFailure = null;
        return result;
      } catch (error: unknown) {
        advanced ||= registration.stage !== 'starting';
        const status = httpErrorStatus(error);
        const code = extractAllowedPushFailureCode(error);
        const failureStage = registration.stage;
        if (opts.enabled) rememberPersistentPushConfigFailure(error, lifecycleGeneration, owner);
        registration.stage = `failed:${failureStage}`;
        // Only structured, non-secret diagnostics. Never log a token, request body or raw error.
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

/** User opt-in: activate Android's independent receiver as soon as permission allows. */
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

/**
 * 登出、终止或换账号/区域前的 best-effort 注销。realm 与 access token 都在
 * 调用开始时冻结，因此后续端点切换不会把旧 token 发到新区域。
 */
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
    // 离线/超时/旧 token 失效不能阻断退出或切换。标记只在以后登录同一区域时
    // 重试，绝不引入服务端互信或客户端跨区 token 发送。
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
  if (isPushSupported()) void clearNotificationBadge().catch(() => undefined);
  clearMobileAgentNetPush();
  eventRegistration = null;
  persistentConfigFailure = null;
  activeTokenRead = null;
  lastCompletedTokenRead = null;
  if (Platform.OS === 'android') setAndroidPushAvailability('unknown');
  for (const listener of pushPreferenceListeners) listener(true);
  // 不进入 pushMutationTail：当前 tail 可能正在 apiFetch → terminal handler →
  // clearLocalSession → 本函数。等待 tail 会形成自等待死锁。
  return unregisterPushTokenBestEffortInternal(realm, accessToken);
}

/**
 * 只补偿“当前会话区域”的注销。历史上另一区域的标记保持不动，直到用户再次
 * 登录该区域；当前 token 永远不会被发送给 peer endpoint。
 */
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
    // 保留标记，通知调用方在同区域恢复连接时补偿。
    return false;
  }
}

export function retryPendingUnregister(
  apiFetch: AuthedApiFetch,
): Promise<boolean> {
  return runPushMutation(() => retryPendingUnregisterInternal(apiFetch));
}

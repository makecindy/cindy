import type { CindyRegion } from '@cindy/maker-shared/brand-identity';
import TapDBAPI from '@/vendor/tapdb/tapdb.esm.min.js';
import { createLogger } from '@/lib/logger';
import { makerChatStore } from '@/lib/makerChatStore';
import type { AuthStateObserver } from '@/lib/authService';
import { CURRENT_CINDY_REGION } from '../../shared/brandRegion';
import { TAPDB_EVENT_URL_BY_REGION } from '../../shared/endpoints';

const log = createLogger('tapdb');

export const TAPDB_PROJECT_BY_REGION: Readonly<
  Record<CindyRegion, { appId: string; serverUrl: string }>
> = Object.freeze({
  cn: { appId: 'gczef0ey3e8ogpmizs', serverUrl: TAPDB_EVENT_URL_BY_REGION.cn },
  global: { appId: 'h08anxdfrvfocfs894', serverUrl: TAPDB_EVENT_URL_BY_REGION.global },
  dev: { appId: 'gczef0ey3e8ogpmizs', serverUrl: TAPDB_EVENT_URL_BY_REGION.dev },
});

const TAPDB_CONFIG = TAPDB_PROJECT_BY_REGION[CURRENT_CINDY_REGION];

let gateMounted = false;
let sdkInitialized = false;
let reportingAllowed = false;
let sdkAppliedAllowed: boolean | null = null;
let settingsEpoch = 0;
function validChargeAlias(value: string | undefined): string | null {
  return value && /^pay1_[a-f0-9]{48}$/.test(value) ? value : null;
}
function validUsageAlias(value: string | undefined): string | null {
  return value && /^use1_[a-f0-9]{48}$/.test(value) ? value : null;
}
let currentUsageAlias: string | null = null;
let lastUsageLoginDate: string | null = null;
let currentChargeAlias: string | null = null;
let registeredChargeAlias: string | null = null;
let lastChargeRegistrationAttempt: { alias: string; time: number } | null = null;
const BILLING_REGISTRATION_RETRY_AFTER_MS = 60_000;
const BILLING_REGISTRATION_SLOTS = Array.from({ length: 8 }, (_, index) =>
  'cindy_tapdb_billing_registered_digest_v1_' + index,
);

const ENGAGED_REPORT_INTERVAL_MS = 30 * 60 * 1000;
const ENGAGED_SHARED_LAST_REPORT_KEY = 'tapdb.lastEngagedReportAt';
const ENGAGED_SHARED_LOCK_NAME = 'cindy.tapdb.app-engaged';
let nextEngagedReportAt = 0;
let engagedDayEndsAt = 0;
let workingReportTimer: ReturnType<typeof setTimeout> | null = null;
let unsubscribeWorkingState: (() => void) | null = null;
let engagedReportLockPending = false;
let engagedReportLockAllowsNewDay = false;

function reportEngagedNowIfDue(allowNewDay: boolean): void {
  const now = Date.now();
  if (now < nextEngagedReportAt && (!allowNewDay || now < engagedDayEndsAt)) return;
  if (!sdkInitialized || !reportingAllowed) return;
  if (!allowNewDay && !hasWorkingSession()) return;
  try {
    reportActive('app_engaged');
  } catch (err) {
    log.error('engaged report failed (non-fatal)', err);
  }
}

function reportEngagedIfDue(allowNewDay: boolean): void {
  const now = Date.now();
  if (now < nextEngagedReportAt && (!allowNewDay || now < engagedDayEndsAt)) return;
  if (!sdkInitialized || !reportingAllowed) return;
  if (engagedReportLockPending) {
    if (allowNewDay) engagedReportLockAllowsNewDay = true;
    return;
  }

  const lockManager = navigator.locks;
  if (!lockManager) {
    reportEngagedNowIfDue(allowNewDay);
    return;
  }

  engagedReportLockPending = true;
  engagedReportLockAllowsNewDay = allowNewDay;
  try {
    void lockManager
      .request(ENGAGED_SHARED_LOCK_NAME, () => {
        reportEngagedNowIfDue(engagedReportLockAllowsNewDay);
      })
      .catch((err) => {
        log.warn('engagement Web Lock failed; falling back to local throttle', err);
        reportEngagedNowIfDue(engagedReportLockAllowsNewDay);
      })
      .finally(() => {
        engagedReportLockPending = false;
        engagedReportLockAllowsNewDay = false;
        syncWorkingReport();
      });
  } catch (err) {
    const fallbackAllowNewDay = engagedReportLockAllowsNewDay;
    engagedReportLockPending = false;
    engagedReportLockAllowsNewDay = false;
    log.warn('engagement Web Lock unavailable; falling back to local throttle', err);
    reportEngagedNowIfDue(fallbackAllowNewDay);
  }
}

function onEngagedSignal(): void {
  if (sdkInitialized && reportingAllowed) {
    try { reportUsageLogin(); } catch { log.warn('retention report deferred'); }
  }
  reportEngagedIfDue(true);
}

function hasWorkingSession(): boolean {
  for (const info of makerChatStore.getRunningSnapshot().values()) {
    if (info.isRunning) return true;
  }
  return false;
}

function clearWorkingReportTimer(): void {
  if (workingReportTimer === null) return;
  clearTimeout(workingReportTimer);
  workingReportTimer = null;
}

function syncWorkingReport(): void {
  if (!sdkInitialized || !reportingAllowed || !hasWorkingSession()) {
    clearWorkingReportTimer();
    return;
  }

  reportEngagedIfDue(false);
  if (engagedReportLockPending) return;
  if (workingReportTimer !== null) return;
  const delayMs = Math.max(1, nextEngagedReportAt - Date.now());
  workingReportTimer = setTimeout(() => {
    workingReportTimer = null;
    syncWorkingReport();
  }, delayMs);
}

export function initTapdb(auth: AuthStateObserver): void {
  if (gateMounted) return;
  gateMounted = true;

  const seed = auth.getSnapshot();
  currentUsageAlias = seed?.isAuthenticated ? validUsageAlias(seed.user?.tapdbUsageAlias) : null;
  currentChargeAlias = seed?.isAuthenticated ? validChargeAlias(seed.user?.tapdbChargeAlias) : null;

  try {
    auth.onAuthStateChange((state, source) => {
      try {
        const nextAlias = state.isAuthenticated ? validChargeAlias(state.user?.tapdbChargeAlias) : null;
        const nextUsage = state.isAuthenticated ? validUsageAlias(state.user?.tapdbUsageAlias) : null;
        const usageChanged = nextUsage !== currentUsageAlias;
        currentUsageAlias = nextUsage;
        if (usageChanged) lastUsageLoginDate = null;
        const previousAlias = currentChargeAlias;
        currentChargeAlias = nextAlias;
        if (source !== 'push') return;
        if (!sdkInitialized || !reportingAllowed) return;

        if (usageChanged && document.visibilityState === 'visible') reportUsageLogin();
        if (nextAlias === null) {
          if (previousAlias === null) return;

          TapDBAPI.logout();
          log.info('logout');
          registeredChargeAlias = null;
        }
      } catch (err) {
        log.error('auth state binding failed (non-fatal)', err);
      }
    });
  } catch (err) {
    log.error('onAuthStateChange subscription failed (non-fatal)', err);
  }

  try {
    window.addEventListener('focus', onEngagedSignal);
    window.addEventListener('keydown', onEngagedSignal, { capture: true });
    window.addEventListener('pointerdown', onEngagedSignal, { capture: true });
  } catch (err) {
    log.error('engagement listeners failed (non-fatal)', err);
  }

  try {
    unsubscribeWorkingState = makerChatStore.subscribeAll(syncWorkingReport);
    syncWorkingReport();
  } catch (err) {
    log.error('working-state subscription failed (non-fatal)', err);
  }

  try {
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) reportPageHide();
      else if (sdkInitialized && reportingAllowed) reportPageShow();
    });
  } catch (err) {
    log.error('page_hide subscription failed (non-fatal)', err);
  }

  try {
    window.electronAPI.onAnalyticsSettingsChange((payload) => {
      settingsEpoch += 1;
      applyReportingAllowed(payload.allowed === true);
    });
  } catch (err) {
    log.error('analytics settings subscription failed (non-fatal)', err);
  }

  const epochAtRead = settingsEpoch;
  void window.electronAPI
    .getAnalyticsSettings()
    .then((payload) => {
      if (epochAtRead !== settingsEpoch) {
        log.info('stale initial settings snapshot discarded');
        return;
      }
      applyReportingAllowed(payload.allowed === true);
    })
    .catch((err) => {
      log.error('analytics settings read failed; reporting stays disabled', err);
    });
}

let visibleSinceMs: number | null = null;

function reportPageShow(): void {
  TapDBAPI.track('cindy_desktop_page_show_v1');
  visibleSinceMs = performance.now();
}

function reportPageHide(): void {
  if (!sdkInitialized || !reportingAllowed) return;
  try {
    const start = visibleSinceMs;
    visibleSinceMs = null;
    const properties = start === null
      ? {}
      : { '#duration': Math.min(86400, Math.floor((performance.now() - start) / 1000)) };
    TapDBAPI.track('cindy_desktop_page_hide_v1', properties);
  } catch (err) {
    log.error('page_hide report failed (non-fatal)', err);
  }
}

function applyReportingAllowed(next: boolean): void {
  if (next === reportingAllowed && next === sdkAppliedAllowed && (!next || sdkInitialized)) {
    return;
  }

  if (!next) {
    reportingAllowed = false;
    visibleSinceMs = null;
    clearWorkingReportTimer();
  }

  try {
    if (!next) {
      if (!sdkInitialized) {
        sdkAppliedAllowed = false;
        log.info('reporting not allowed; TapDB stays uninitialized');
        return;
      }
      TapDBAPI.optOutTracking();
      sdkAppliedAllowed = false;
      registeredChargeAlias = null;
      lastUsageLoginDate = null;
      log.info('reporting disabled (opt-out)');
      return;
    }

    if (!sdkInitialized) {
      initSdk();
      if (!sdkInitialized) return;
      reportingAllowed = true;
      sdkAppliedAllowed = true;
      syncWorkingReport();
      return;
    }

    TapDBAPI.optInTracking();
    applySuperProperties();
    reportingAllowed = true;
    sdkAppliedAllowed = true;
    if (!document.hidden) reportPageShow();
    reportActive('app_start');
    syncWorkingReport();
    log.info('reporting re-enabled (opt-in)');
  } catch (err) {
    log.error('apply analytics permission failed; will retry on next change', err);
  }
}

function initSdk(): void {
  try {
    TapDBAPI.init({
      appId: TAPDB_CONFIG.appId,
      persistencePrefix: 'cindy_tapdb_pseudonymous_v1_',
      uuid: crypto.randomUUID(),
      serverUrl: TAPDB_CONFIG.serverUrl,
      send_method: 'ajax',
      textContent: 'form',
      isInitDeviceLogin: false,
      autoTrack: {
        pageShow: false,
        pageHide: false,
      },
    });

    TapDBAPI.optInTracking();
    TapDBAPI.logout();
    applySuperProperties();
    TapDBAPI.track('device_login');
    if (!document.hidden) reportPageShow();
    sdkInitialized = true;
    reportActive('app_start');
    log.info(`initialized, region=${CURRENT_CINDY_REGION}, appId=${TAPDB_CONFIG.appId}`);
  } catch (err) {
    log.error('init failed (non-fatal)', err);
  }
}

function applySuperProperties(): void {
  TapDBAPI.setSuperProperties({
    '#utm': '{}',
    '#app_version': window.electronAPI.appVersion,
    '#platform': window.electronAPI.platform,
  });
}

function reportActive(tag: 'app_start' | 'app_engaged'): void {
  const now = Date.now();
  nextEngagedReportAt = now + ENGAGED_REPORT_INTERVAL_MS;
  engagedDayEndsAt = nextLocalMidnightMs(now);

  if (tag === 'app_engaged') {
    try {
      const sharedLast = Number(window.localStorage.getItem(ENGAGED_SHARED_LAST_REPORT_KEY));
      if (
        Number.isFinite(sharedLast) &&
        now - sharedLast < ENGAGED_REPORT_INTERVAL_MS &&
        getLocalDateKey(new Date(sharedLast)) === getLocalDateKey(new Date(now))
      ) {
        nextEngagedReportAt = sharedLast + ENGAGED_REPORT_INTERVAL_MS;
        return;
      }
      window.localStorage.setItem(ENGAGED_SHARED_LAST_REPORT_KEY, String(now));
    } catch {
    }
  }

  TapDBAPI.trackEvent('cindy_desktop_page_view_v1', { cindy_activity_trigger: tag });
  log.info(`active ${tag}`);

  if (tag === 'app_start' && document.visibilityState === 'visible') reportUsageLogin();
}

function reportUsageLogin(): void {
  if (!currentUsageAlias) return;
  const now = new Date();
  const today = getLocalDateKey(now) + '/' + now.toISOString().slice(0, 10);
  if (lastUsageLoginDate === today) return;
  try {
    TapDBAPI.setUser(currentUsageAlias);
  } finally {
    TapDBAPI.logout();
  }
  lastUsageLoginDate = today;
}

type RegistrationSdk = Pick<typeof TapDBAPI, 'login' | 'track' | 'deviceUpdate' | 'logout' | 'setSuperProperties'>;
const sdkInstances = TapDBAPI as typeof TapDBAPI & { billingRegistration?: RegistrationSdk };

async function chargeAliasDigest(alias: string): Promise<string | null> {
  try {
    const data = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(alias));
    return Array.from(new Uint8Array(data), byte => byte.toString(16).padStart(2, '0')).join('');
  } catch {
    return null;
  }
}

function hasRegisteredChargeDigest(digest: string): boolean {
  try {
    return BILLING_REGISTRATION_SLOTS.some(key => window.localStorage.getItem(key) === digest);
  } catch {
    return false;
  }
}

function rememberRegisteredChargeDigest(digest: string): void {
  try {
    const empty = BILLING_REGISTRATION_SLOTS.find(key => window.localStorage.getItem(key) === null);
    const index = Number.parseInt(digest.slice(0, 2), 16) % BILLING_REGISTRATION_SLOTS.length;
    window.localStorage.setItem(empty ?? BILLING_REGISTRATION_SLOTS[index]!, digest);
  } catch {
  }
}

export async function registerTapdbChargeAliasForCheckout(): Promise<void> {
  try {
    if (!sdkInitialized || !reportingAllowed) return;
    const alias = currentChargeAlias;
    if (alias === null || registeredChargeAlias === alias) return;
    const digest = await chargeAliasDigest(alias);
    if (!reportingAllowed || currentChargeAlias !== alias || registeredChargeAlias === alias) return;
    if (digest !== null && hasRegisteredChargeDigest(digest)) {
      registeredChargeAlias = alias;
      return;
    }
    const now = performance.now();
    if (lastChargeRegistrationAttempt?.alias === alias &&
        now - lastChargeRegistrationAttempt.time < BILLING_REGISTRATION_RETRY_AFTER_MS) return;
    reportChargeLogin(alias, digest, now);
  } catch (err) {
    log.error('billing alias registration failed (non-fatal)', err);
  }
}

function reportChargeLogin(chargeAlias: string, digest: string | null, now: number): void {
  if (!sdkInstances.billingRegistration) {
    TapDBAPI.initInstance('billingRegistration', {
      uuid: crypto.randomUUID(),
      persistenceEnabled: false,
      persistencePrefix: 'cindy_tapdb_billing_v1_',
      isInitDeviceLogin: false,
      autoTrack: { pageShow: false, pageHide: false },
    });
  }
  const billing = sdkInstances.billingRegistration;
  if (!billing) return;
  billing.setSuperProperties({ '#utm': '{}' });
  try {
    billing.login(chargeAlias);
    lastChargeRegistrationAttempt = { alias: chargeAlias, time: now };
    billing.track('user_login', {}, undefined, () => {
      if (!reportingAllowed || currentChargeAlias !== chargeAlias) return;
      registeredChargeAlias = chargeAlias;
      if (digest !== null) rememberRegisteredChargeDigest(digest);
      log.info('billing alias accepted by TapDB transport');
    });
    billing.deviceUpdate({ has_user: true });
  } finally {
    billing.logout();
  }
}

function getLocalDateKey(date = new Date()): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

function nextLocalMidnightMs(nowMs: number): number {
  const d = new Date(nowMs);
  d.setHours(24, 0, 0, 0);
  return d.getTime();
}

export const __testing = {
  reset(): void {
    gateMounted = false;
    sdkInitialized = false;
    reportingAllowed = false;
    sdkAppliedAllowed = null;
    settingsEpoch = 0;
    currentChargeAlias = null;
    currentUsageAlias = null;
    lastUsageLoginDate = null;
    registeredChargeAlias = null;
    lastChargeRegistrationAttempt = null;
    visibleSinceMs = null;
    nextEngagedReportAt = 0;
    engagedDayEndsAt = 0;
    engagedReportLockPending = false;
    engagedReportLockAllowsNewDay = false;
    clearWorkingReportTimer();
    unsubscribeWorkingState?.();
    unsubscribeWorkingState = null;
    try {
      window.localStorage.removeItem(ENGAGED_SHARED_LAST_REPORT_KEY);
      for (const key of BILLING_REGISTRATION_SLOTS) window.localStorage.removeItem(key);
    } catch {
    }
  },
};

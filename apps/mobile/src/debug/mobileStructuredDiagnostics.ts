import AsyncStorage from '@react-native-async-storage/async-storage';
import * as Application from 'expo-application';
import * as Crypto from 'expo-crypto';
import { fetch as expoFetch } from 'expo/fetch';
import i18n from 'i18next';
import { useSyncExternalStore } from 'react';
import { Platform } from 'react-native';
import { diagnosticNetworkType } from '@/device-link/diagnosticNetworkType';
import { getAnalyticsConsentState, readPrivacyConsentPermission, subscribeAnalyticsConsent } from '@/analytics/analyticsConsentStore';
import { APP_BINARY_VERSION, AUTH_REGION, IS_TESTFLIGHT_BUILD } from '@/config/env';
import { getEffectiveAppState, subscribeAppForegroundState } from '@/platform/appForegroundState';
import { isTestFlightBuild } from '@/platform/appDistribution';
import { hydrateBetaChannel, isBetaChannel, subscribeBetaChannel } from '@/update/betaChannelStore';
import { hydrateCanaryChannel, isCanaryChannel, subscribeCanaryChannel } from '@/update/canaryChannelStore';
import { mobileDebugEnabled, mobileDebugLog } from './mobileDebugLog';
import { mobileRuntimeIdentity } from './mobileRuntimeIdentity';
import { observeCrashWork, sampleCrashWork } from './androidCrashWork';
import { createCrashSceneSampler } from './androidCrashScene';
import {
  acknowledgeStoredCrashDiagnostics,
  readStoredCrashDiagnostics,
  setCrashSceneReset,
  supportsCrashScene,
  updateCrashScene,
} from './nativeCrashDiagnostics';
import { startSevereJsStallMonitor } from './jsStallWatchdog';
import { readJsStallContext } from './runtimePressure';
import { mobileDiagnosticRoute, recordMobileHealth, setStructuredDiagnosticSink } from './structuredDiagnosticEvents';
import {
  createMobileStructuredDiagnostics,
  type AutoDiagnosticsAuthScope,
  type AutoDiagnosticsState,
  type DiagnosticActionResult,
  type DiagnosticFetch,
  type MobileStructuredDiagnostics,
} from './structuredDiagnostics';

const NETWORK_TYPES = new Set(['wifi', 'cellular', 'ethernet', 'vpn', 'bluetooth', 'wimax', 'other', 'none', 'unknown']);

let sceneSampler: ReturnType<typeof createCrashSceneSampler> | undefined;
let currentRoute: string | null = null;

export function setMobileDiagnosticsRoute(route: string | null): void {
  currentRoute = route === null ? null : mobileDiagnosticRoute(route);
  if (currentRoute) sceneSampler?.observe(getEffectiveAppState(), currentRoute);
}

let networkType = 'unknown';
let channelStoresReady = false;
let testFlightKnown = false;
let nativeTestFlight = false;
let channelPreparation: Promise<void> | null = null;
let deviceLinkStatus: string | null = null;
let controller: MobileStructuredDiagnostics | null = null;
let activeStarts = 0;

function scheduleTimer(callback: () => void, delayMs: number): () => void {
  const timer = setTimeout(callback, delayMs);
  return () => clearTimeout(timer);
}

const diagnosticFetch: DiagnosticFetch = (url, init) => expoFetch(url, init);

function getController(): MobileStructuredDiagnostics {
  controller ??= createMobileStructuredDiagnostics({
    queueStorage: AsyncStorage,
    preferenceStorage: AsyncStorage,
    rawTarget: process.env.EXPO_PUBLIC_CINDY_LOG_UPLOAD_TARGET ?? '',
    region: AUTH_REGION,
    platform: Platform.OS === 'ios' ? 'ios' : 'android',
    appVersion: APP_BINARY_VERSION,
    nativeBuildVersion: Application.nativeBuildVersion,
    osVersion: String(Platform.Version),
    fetch: diagnosticFetch,
    randomBytes: Crypto.getRandomBytes,
    randomId: Crypto.randomUUID,
    now: Date.now,
    getRoute: () => currentRoute,
    getAppState: getEffectiveAppState,
    scheduleTimer,
    readChannel: () => (channelStoresReady && testFlightKnown
      ? {
        isTestFlight: IS_TESTFLIGHT_BUILD || nativeTestFlight,
        isBeta: isBetaChannel(),
        isCanary: isCanaryChannel(),
        appVersion: APP_BINARY_VERSION,
      }
      : null),
    readUploadPermission: readPrivacyConsentPermission,
    getLocale: () => i18n.resolvedLanguage ?? i18n.language ?? null,
    readSnapshotCounters: () => ({
      appState: getEffectiveAppState(),
      networkType,
      ...(deviceLinkStatus ? { status: deviceLinkStatus } : {}),
    }),
    startStallMonitor: report => startSevereJsStallMonitor(
      (stalledMs, timing) => report(stalledMs, { ...readJsStallContext(), ...timing }),
      undefined,
      { reportHealth: signal => { recordMobileHealth({ ...signal, ...readJsStallContext() }); } },
    ),
    readStoredCrashes: readStoredCrashDiagnostics,
    acknowledgeStoredCrashes: acknowledgeStoredCrashDiagnostics,
  });
  return controller;
}

function prepareChannel(): Promise<void> {
  if (channelPreparation) return channelPreparation;
  void isTestFlightBuild().then((value) => {
    nativeTestFlight = value === true;
    testFlightKnown = true;
    getController().refreshDefault();
  }).catch(() => undefined);
  channelPreparation = Promise.allSettled([hydrateBetaChannel(), hydrateCanaryChannel()]).then(() => {
    channelStoresReady = true;
  });
  return channelPreparation;
}

function normalizeNetworkType(value: unknown): string {
  const lowered = typeof value === 'string' ? value.toLowerCase() : 'unknown';
  return NETWORK_TYPES.has(lowered) ? lowered : 'other';
}

export function startMobileStructuredDiagnostics(): () => void {
  const diagnostics = getController();
  activeStarts += 1;
  if (activeStarts === 1) diagnostics.handleAppStateChange(getEffectiveAppState());
  let stopped = false;
  setStructuredDiagnosticSink(input => diagnostics.record(input));
  void prepareChannel()
    .then(() => (stopped ? undefined : diagnostics.start()))
    .then(() => {
      if (!stopped) diagnostics.refreshDefault();
    })
    .catch(() => undefined);
  let lastStatus: AutoDiagnosticsState | undefined;
  let lastAt = -Infinity;
  const logStatus = (resume = false) => {
    if (!mobileDebugEnabled()) return;
    const state = diagnostics.getState();
    if (!state.ready) return;
    const now = Date.now();
    const { configured, enabled, online, pendingCount, uploading, lastUploadedAt } = state;
    const changed = lastStatus?.enabled !== enabled || lastStatus?.configured !== configured;
    if (!changed && !resume && (now - lastAt < 60_000
      || (lastStatus?.lastUploadedAt === lastUploadedAt && lastStatus?.pendingCount === pendingCount))) return;
    lastStatus = state;
    lastAt = now;
    const sinceUploadMs = enabled && lastUploadedAt != null ? Math.max(0, now - lastUploadedAt) : undefined;
    mobileDebugLog('info', 'lifecycle', 'automatic diagnostics status', {
      configured, enabled, online, pendingCount, uploading, sinceUploadMs,
    });
  };
  const supportsSampling = Platform.OS === 'android' && supportsCrashScene();
  let samplingEnabled = false;
  let revision = 0;
  const syncSampling = (consent?: boolean) => {
    if (!supportsSampling) return;
    const enabled = diagnostics.getState().enabled;
    if (consent === undefined && enabled === samplingEnabled) return;
    samplingEnabled = enabled;
    const check = ++revision;
    const stopSampling = () => {
      sceneSampler?.reset();
      setCrashSceneReset(undefined);
      sceneSampler = undefined;
    };
    if (!enabled || consent === false) return stopSampling();
    void readPrivacyConsentPermission().catch(() => 'unknown').then(permission => {
      if (stopped || check !== revision) return;
      if (permission !== 'allowed') return stopSampling();
      if (!sceneSampler) {
        const runtime = mobileRuntimeIdentity();
        const version = /^\d{1,5}(?:\.\d{1,5}){1,3}$/.test(runtime.version) ? runtime.version : 'unknown';
        const build = /^\d{1,12}$/.test(runtime.build) ? runtime.build : 'unknown';
        const ota = runtime.embedded ? 'embedded' : (runtime.updateId ?? 'unknown').replace(/-/g, '').toLowerCase();
        const origin = `${version}(${build})@${ota}`;
        sceneSampler = createCrashSceneSampler((states, actions, backgroundMs) => {
          if (!states) observeCrashWork();
          const work = sampleCrashWork(deviceLinkStatus);
          updateCrashScene(states, actions, origin, backgroundMs === undefined ? work : `${work}:${backgroundMs}`);
        });
        observeCrashWork(() => sceneSampler?.work());
      }
      setCrashSceneReset(resetObservedScene);
      sceneSampler.observe(getEffectiveAppState(), currentRoute);
    });
  };
  let previousConsent: boolean | undefined;
  const unsubscribeConsent = subscribeAnalyticsConsent(() => {
    const { consent } = getAnalyticsConsentState();
    if (previousConsent === consent) return;
    previousConsent = consent;
    diagnostics.refreshCrashPermission(consent);
    syncSampling(consent);
  });
  const unsubscribeStatus = diagnostics.subscribe(() => {
    syncSampling();
    logStatus();
  });
  syncSampling();
  logStatus();
  const appState = subscribeAppForegroundState((next) => {
    sceneSampler?.observe(next, currentRoute);
    diagnostics.handleAppStateChange(next);
    if (next === 'active') logStatus(true);
  });
  const unsubscribeBeta = subscribeBetaChannel(() => diagnostics.refreshDefault());
  const unsubscribeCanary = subscribeCanaryChannel(() => diagnostics.refreshDefault());
  let network: { remove(): void } | undefined;
  const applyNetwork = (state: { isConnected?: boolean | null; isInternetReachable?: boolean | null; type?: unknown }) => {
    networkType = normalizeNetworkType(diagnosticNetworkType(state));
    diagnostics.setOnline(state.isConnected !== false && state.isInternetReachable !== false);
  };
  void import('expo-network').then(({ addNetworkStateListener, getNetworkStateAsync }) => {
    if (stopped) return;
    network = addNetworkStateListener(applyNetwork);
    void getNetworkStateAsync().then((state) => {
      if (!stopped) applyNetwork(state);
    }).catch(() => undefined);
  }).catch(() => undefined);
  return () => {
    if (stopped) return;
    stopped = true;
    activeStarts -= 1;
    if (activeStarts === 0) {
      diagnostics.handleAppStateChange('unknown');
      sceneSampler?.reset();
      setCrashSceneReset(undefined);
      sceneSampler = undefined;
      setStructuredDiagnosticSink(null);
    }
    unsubscribeConsent();
    unsubscribeStatus();
    appState.remove();
    unsubscribeBeta();
    unsubscribeCanary();
    network?.remove();
  };
}

function resetObservedScene() {
  if (!sceneSampler) return;
  sceneSampler.reset();
  observeCrashWork(() => sceneSampler?.work());
  sceneSampler.observe(getEffectiveAppState(), null);
}

let previousScope: AutoDiagnosticsAuthScope;
export function setMobileDiagnosticsAuthScope(scope: AutoDiagnosticsAuthScope): void {
  if (typeof previousScope === 'string' && scope !== previousScope) resetObservedScene();
  previousScope = scope;
  getController().setAuthScope(scope);
}

export function setMobileDiagnosticsDeviceLinkStatus(status: string | null): void {
  if (deviceLinkStatus === status) return;
  deviceLinkStatus = status;
  sceneSampler?.work(status === 'stopped');
}

export function markMobileStartupEndpointsResolved(): void {
  testFlightKnown = true;
  getController().refreshDefault();
}

export function useAutoDiagnosticsState(): AutoDiagnosticsState {
  const diagnostics = getController();
  return useSyncExternalStore(diagnostics.subscribe, diagnostics.getState, diagnostics.getState);
}

export function setAutoDiagnosticsEnabled(enabled: boolean): Promise<boolean> {
  return getController().setUserEnabled(enabled);
}

export function sendAutoDiagnosticsSnapshot(): Promise<DiagnosticActionResult> {
  return getController().sendSnapshot();
}

export function uploadStructuredDiagnosticRecord(): Promise<DiagnosticActionResult> {
  return getController().uploadRecord();
}

import AsyncStorage from '@react-native-async-storage/async-storage';
import * as Application from 'expo-application';
import * as Crypto from 'expo-crypto';
import { fetch as expoFetch } from 'expo/fetch';
import i18n from 'i18next';
import { useSyncExternalStore } from 'react';
import { Platform } from 'react-native';
import { diagnosticNetworkType } from '@/device-link/diagnosticNetworkType';
import { readPrivacyConsentPermission } from '@/analytics/analyticsConsentStore';
import { APP_BINARY_VERSION, AUTH_REGION, IS_TESTFLIGHT_BUILD } from '@/config/env';
import { getEffectiveAppState, subscribeAppForegroundState } from '@/platform/appForegroundState';
import { isTestFlightBuild } from '@/platform/appDistribution';
import { hydrateBetaChannel, isBetaChannel, subscribeBetaChannel } from '@/update/betaChannelStore';
import { hydrateCanaryChannel, isCanaryChannel, subscribeCanaryChannel } from '@/update/canaryChannelStore';
import { mobileDebugEnabled, mobileDebugLog } from './mobileDebugLog';
import { acknowledgeStoredCrashDiagnostics, readStoredCrashDiagnostics } from './nativeCrashDiagnostics';
import { startSevereJsStallMonitor } from './jsStallWatchdog';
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

let currentRoute: string | null = null;

export function setMobileDiagnosticsRoute(route: string | null): void {
  currentRoute = route === null ? null : mobileDiagnosticRoute(route);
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
    startStallMonitor: report => startSevereJsStallMonitor(report, undefined, {
      reportHealth: recordMobileHealth,
    }),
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
  const unsubscribeStatus = diagnostics.subscribe(() => logStatus());
  logStatus();
  const appState = subscribeAppForegroundState((next) => {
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
    if (activeStarts === 0) setStructuredDiagnosticSink(null);
    unsubscribeStatus();
    appState.remove();
    unsubscribeBeta();
    unsubscribeCanary();
    network?.remove();
  };
}

export function setMobileDiagnosticsAuthScope(scope: AutoDiagnosticsAuthScope): void {
  getController().setAuthScope(scope);
}

export function setMobileDiagnosticsDeviceLinkStatus(status: string | null): void {
  deviceLinkStatus = status;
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

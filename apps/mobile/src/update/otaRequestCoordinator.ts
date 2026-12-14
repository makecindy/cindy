import AsyncStorage from '@react-native-async-storage/async-storage';
import * as Updates from 'expo-updates';

import type { UpdateChannel } from '@cindy/maker-shared/update-channel';

import { OTA_SERVER_BASE_URL } from '@/config/env';
import { updateChannelRequestHeaders } from './canaryChannelStore';
import { getNativeOtaBridge } from './nativeOtaBridge';
import { createNativeOtaRequestCoordinator, type NativeOtaBridge } from './nativeOtaRequestCoordinator';

export const SHARED_OTA_CLIENT_ID = '00000000-0000-4000-8000-000000000000';
export const EAS_CLIENT_ID_HEADER = 'EAS-Client-ID';

const STORAGE_KEY = 'cindy.mobile.update.request-header-baseline.v1';
const EMERGENCY_BASELINE_UPDATE_ID = 'embedded-emergency-launch';

export interface OtaCheckResult {
  isAvailable: boolean;
  manifest?: { id?: string };
}

export interface OtaFetchResult {
  isNew: boolean;
  manifest?: { id?: string };
}

export interface OtaRequestClient {
  checkForUpdateAsync: () => Promise<OtaCheckResult>;
  fetchUpdateAsync: () => Promise<OtaFetchResult>;
  reloadAsync: () => Promise<void>;
}

type HeaderMode = 'legacy' | 'shared';

interface HeaderBaseline {
  version: 1;
  mode: HeaderMode;
  updateId: string;
  runtimeVersion: string;
  updateUrl: string;
  channel: UpdateChannel;
}

interface UpdateRequestConfig {
  updateUrl: string;
  requestHeaders: Record<string, string>;
}

interface CoordinatorRunOptions {
  updateUrl: string;
  channel: UpdateChannel;
  currentUpdateId: string | null;
  currentRuntimeVersion: string | null;
  checkTimeoutMs?: number;
  fetchTimeoutMs?: number;
}

interface CoordinatorDeps {
  readBaseline: () => Promise<string | null>;
  writeBaseline: (raw: string) => Promise<void>;
  setConfigOverride: (config: UpdateRequestConfig) => void;
  client: OtaRequestClient;
}

export interface OtaRequestCoordinator {
  run: <T>(
    options: CoordinatorRunOptions,
    operation: (client: OtaRequestClient) => Promise<T>,
  ) => Promise<T>;
}

export interface OtaRequestTimeouts {
  checkTimeoutMs?: number;
  fetchTimeoutMs?: number;
}

const DEFAULT_CHECK_TIMEOUT_MS = 10_000;
const DEFAULT_FETCH_TIMEOUT_MS = 60_000;

function withRequestTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`ota-request-timeout(${ms}ms)`)), ms);
    promise.then(
      (value) => { clearTimeout(timer); resolve(value); },
      (error) => { clearTimeout(timer); reject(error); },
    );
  });
}

export function sharedOtaRequestHeaders(channel: UpdateChannel): Record<string, string> {
  return {
    ...updateChannelRequestHeaders(channel),
    [EAS_CLIENT_ID_HEADER]: SHARED_OTA_CLIENT_ID,
  };
}

function legacyOtaRequestHeaders(channel: UpdateChannel): Record<string, string> {
  return updateChannelRequestHeaders(channel);
}

function requestConfig(
  updateUrl: string,
  mode: HeaderMode,
  channel: UpdateChannel,
): UpdateRequestConfig {
  return {
    updateUrl,
    requestHeaders: mode === 'shared'
      ? sharedOtaRequestHeaders(channel)
      : legacyOtaRequestHeaders(channel),
  };
}

function sameRequestConfig(left: UpdateRequestConfig, right: UpdateRequestConfig): boolean {
  if (left.updateUrl !== right.updateUrl) return false;
  const leftEntries = Object.entries(left.requestHeaders);
  const rightEntries = Object.entries(right.requestHeaders);
  return leftEntries.length === rightEntries.length
    && leftEntries.every(([key, value]) => right.requestHeaders[key] === value);
}

function manifestUpdateId(manifest: { id?: string } | undefined): string | null {
  const id = manifest?.id;
  return typeof id === 'string' && id.trim() ? id.toLowerCase() : null;
}

function parseBaseline(raw: string | null): HeaderBaseline | null {
  if (!raw) return null;
  try {
    const value = JSON.parse(raw) as Partial<HeaderBaseline>;
    if (
      value.version !== 1
      || (value.mode !== 'legacy' && value.mode !== 'shared')
      || typeof value.updateId !== 'string'
      || !value.updateId.trim()
      || typeof value.runtimeVersion !== 'string'
      || !value.runtimeVersion.trim()
      || typeof value.updateUrl !== 'string'
      || !value.updateUrl.trim()
      || (value.channel !== 'release' && value.channel !== 'canary' && value.channel !== 'beta')
    ) {
      return null;
    }
    return {
      version: 1,
      mode: value.mode,
      updateId: value.updateId.toLowerCase(),
      runtimeVersion: value.runtimeVersion,
      updateUrl: value.updateUrl,
      channel: value.channel,
    };
  } catch {
    return null;
  }
}

function unavailableResult(result: OtaCheckResult): OtaCheckResult {
  return { ...result, isAvailable: false, manifest: undefined };
}

function notNewResult(result: OtaFetchResult): OtaFetchResult {
  return { ...result, isNew: false, manifest: undefined };
}

export function createOtaRequestCoordinator(deps: CoordinatorDeps): OtaRequestCoordinator {
  let queue: Promise<void> = Promise.resolve();
  let baseline: HeaderBaseline | null = null;

  async function persistBaseline(next: HeaderBaseline): Promise<void> {
    await deps.writeBaseline(JSON.stringify(next));
    baseline = next;
  }

  async function resolveBaseline(options: CoordinatorRunOptions): Promise<HeaderBaseline> {
    const currentUpdateId = options.currentUpdateId?.toLowerCase() ?? null;
    if (!currentUpdateId) throw new Error('ota-request-current-update-id-unavailable');
    const currentRuntimeVersion = options.currentRuntimeVersion?.trim() ?? '';
    if (!currentRuntimeVersion) throw new Error('ota-request-runtime-version-unavailable');

    if (baseline) {
      if (
        baseline.runtimeVersion === currentRuntimeVersion
        && (baseline.mode === 'shared' || baseline.updateId === currentUpdateId)
      ) return baseline;
      baseline = null;
    }

    const stored = parseBaseline(await deps.readBaseline());
    if (
      stored?.runtimeVersion === currentRuntimeVersion
      && (stored.mode === 'shared' || stored.updateId === currentUpdateId)
    ) {
      baseline = stored;
      return stored;
    }

    const initial: HeaderBaseline = {
      version: 1,
      mode: 'legacy',
      updateId: currentUpdateId,
      runtimeVersion: currentRuntimeVersion,
      updateUrl: options.updateUrl,
      channel: options.channel,
    };
    await persistBaseline(initial);
    return initial;
  }

  async function execute<T>(
    options: CoordinatorRunOptions,
    operation: (client: OtaRequestClient) => Promise<T>,
  ): Promise<{ result: Promise<T>; drained: Promise<void> }> {
    const currentUpdateId = options.currentUpdateId?.toLowerCase() ?? null;
    const currentRuntimeVersion = options.currentRuntimeVersion?.trim() ?? '';
    if (!currentRuntimeVersion) throw new Error('ota-request-runtime-version-unavailable');
    const startingBaseline = await resolveBaseline(options);
    const targetConfig = requestConfig(options.updateUrl, 'shared', options.channel);
    const pendingNativeRequests: Promise<unknown>[] = [];
    let appliedConfig: UpdateRequestConfig | null = null;

    function trackNativeRequest<T>(promise: Promise<T>): Promise<T> {
      pendingNativeRequests.push(promise);
      return promise;
    }

    function restoreBaseline(): void {
      const finalBaseline = baseline ?? startingBaseline;
      const config = requestConfig(
        finalBaseline.updateUrl,
        finalBaseline.mode,
        finalBaseline.channel,
      );
      if (appliedConfig && sameRequestConfig(appliedConfig, config)) return;
      deps.setConfigOverride(config);
      appliedConfig = config;
    }

    const coordinatedClient: OtaRequestClient = {
      checkForUpdateAsync: async () => {
        const result = await withRequestTimeout(
          trackNativeRequest(deps.client.checkForUpdateAsync()),
          options.checkTimeoutMs ?? DEFAULT_CHECK_TIMEOUT_MS,
        );
        const targetUpdateId = manifestUpdateId(result.manifest);
        if (
          result.isAvailable
          && targetUpdateId
          && (targetUpdateId === currentUpdateId || targetUpdateId === baseline?.updateId)
        ) {
          return unavailableResult(result);
        }
        return result;
      },
      fetchUpdateAsync: async () => {
        const nativeFetch = deps.client.fetchUpdateAsync().then(async (result) => {
          if (!result.isNew) return result;
          const targetUpdateId = manifestUpdateId(result.manifest);
          if (!targetUpdateId) throw new Error('ota-request-fetched-update-id-unavailable');
          if (targetUpdateId === currentUpdateId || targetUpdateId === baseline?.updateId) {
            return notNewResult(result);
          }

          await persistBaseline({
            version: 1,
            mode: 'shared',
            updateId: targetUpdateId,
            runtimeVersion: currentRuntimeVersion,
            updateUrl: options.updateUrl,
            channel: options.channel,
          });
          return result;
        });
        return withRequestTimeout(
          trackNativeRequest(nativeFetch),
          options.fetchTimeoutMs ?? DEFAULT_FETCH_TIMEOUT_MS,
        );
      },
      reloadAsync: deps.client.reloadAsync,
    };

    try {
      deps.setConfigOverride(targetConfig);
      appliedConfig = targetConfig;
    } catch (error) {
      restoreBaseline();
      throw error;
    }
    const result = Promise.resolve()
      .then(() => operation(coordinatedClient))
      .finally(restoreBaseline);
    const drained = result
      .then(() => undefined, () => undefined)
      .then(async () => {
        await Promise.allSettled(pendingNativeRequests);
        restoreBaseline();
      });
    return { result, drained };
  }

  return {
    run<T>(
      options: CoordinatorRunOptions,
      operation: (client: OtaRequestClient) => Promise<T>,
    ): Promise<T> {
      const transaction = queue.then(() => execute(options, operation));
      const result = transaction.then((started) => started.result);
      queue = transaction
        .then((started) => started.drained)
        .then(() => undefined, () => undefined);
      return result;
    },
  };
}

const nativeCoordinator = createOtaRequestCoordinator({
  readBaseline: () => AsyncStorage.getItem(STORAGE_KEY),
  writeBaseline: (raw) => AsyncStorage.setItem(STORAGE_KEY, raw),
  setConfigOverride: (config) => Updates.setUpdateURLAndRequestHeadersOverride(config),
  client: {
    checkForUpdateAsync: () => Updates.checkForUpdateAsync(),
    fetchUpdateAsync: () => Updates.fetchUpdateAsync(),
    reloadAsync: () => Updates.reloadAsync(),
  },
});

const nativeV1Coordinators = new WeakMap<NativeOtaBridge, ReturnType<typeof createNativeOtaRequestCoordinator>>();

export function runSelfHostedOtaRequest<T>(
  channel: UpdateChannel,
  operation: (client: OtaRequestClient) => Promise<T>,
  {
    checkTimeoutMs = DEFAULT_CHECK_TIMEOUT_MS,
    fetchTimeoutMs = DEFAULT_FETCH_TIMEOUT_MS,
  }: OtaRequestTimeouts = {},
): Promise<T> {
  try {
    const bridge = getNativeOtaBridge();
    if (bridge) {
      let coordinator = nativeV1Coordinators.get(bridge);
      if (!coordinator) {
        coordinator = createNativeOtaRequestCoordinator(bridge, {
          checkForUpdateAsync: () => Updates.checkForUpdateAsync(),
          fetchUpdateAsync: () => Updates.fetchUpdateAsync(),
          reloadAsync: () => Updates.reloadAsync(),
        });
        nativeV1Coordinators.set(bridge, coordinator);
      }
      return coordinator.run({
        channel,
        currentUpdateId: Updates.updateId,
        runtimeVersion: Updates.runtimeVersion,
        checkTimeoutMs,
        fetchTimeoutMs,
      }, operation);
    }
  } catch (error) {
    return Promise.reject(error);
  }
  if (!OTA_SERVER_BASE_URL) {
    return Promise.reject(new Error('endpoint manifest missing mobileUpdateBaseUrl'));
  }
  return nativeCoordinator.run({
    updateUrl: `${OTA_SERVER_BASE_URL}/manifest`,
    channel,
    currentUpdateId: Updates.updateId
      ?? (Updates.isEmergencyLaunch ? EMERGENCY_BASELINE_UPDATE_ID : null),
    currentRuntimeVersion: Updates.runtimeVersion,
    checkTimeoutMs,
    fetchTimeoutMs,
  }, operation);
}

export const __testing = {
  storageKey: STORAGE_KEY,
};

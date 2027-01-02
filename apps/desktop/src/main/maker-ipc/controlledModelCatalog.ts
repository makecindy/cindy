import { PROVIDER_SHARE_GROUP_STATUS_REQUEST, scrubSharedPluginEngineLabel, scrubSharedProviderCatalog, type InvokeResultPayload } from '@cindy/device-link';
import { isAccessRevokedRemoteError, PEER_APP_UNAVAILABLE_REMOTE_ERROR_MARKERS } from '@cindy/maker-shared/device-link-contract';
import { CONTROLLED_MODEL_CATALOG_RETRY_SHARE, MODEL_CATALOG_READ_CHANNELS, isLiveShareCatalogRead, type ControlledModelLocation } from '../../shared/controlledModelCatalog.js';
import { extractIpcError } from '../../shared/ipcError.js';
import type { IpcErrorCode } from '../../shared/ipc-errors.js';
import { PLUGIN_ENGINES_INVOKE, parseOfferedPluginEngines, pluginEngineKeyFromProviderId } from '../../shared/pluginEngines.js';
import { isProviderShareAgentDeviceId, providerShareIdOfAgentDeviceId } from '../../shared/providerShare.js';
import { throwIpcError } from '../utils/ipcValidate.js';

const PLUGIN_ENGINE_LIST = PLUGIN_ENGINES_INVOKE.LIST;

export const CONTROLLED_SOURCE_READ_TIMEOUT_MS = 20_000;

const TEMPORARY_SOURCE_FAILURES: Readonly<Record<string, IpcErrorCode>> = {
  TIMEOUT: 'DEVICE_LINK_TIMEOUT', INVOKE_TIMEOUT: 'DEVICE_LINK_TIMEOUT', DEVICE_LINK_TIMEOUT: 'DEVICE_LINK_TIMEOUT',
  UPSTREAM_INVOKE_TIMEOUT: 'DEVICE_LINK_TIMEOUT', REQUEST_TIMEOUT: 'DEVICE_LINK_TIMEOUT',
  DEVICE_OFFLINE: 'DEVICE_LINK_DEVICE_OFFLINE', DEVICE_LINK_DEVICE_OFFLINE: 'DEVICE_LINK_DEVICE_OFFLINE',
  NOT_CONNECTED: 'DEVICE_LINK_NOT_CONNECTED', DEVICE_LINK_NOT_CONNECTED: 'DEVICE_LINK_NOT_CONNECTED',
  LINK_CLOSED: 'DEVICE_LINK_NOT_CONNECTED', LINK_NOT_OPEN: 'DEVICE_LINK_NOT_CONNECTED',
  PEER_RESET: 'DEVICE_LINK_NOT_CONNECTED', NETWORK_ERROR: 'DEVICE_LINK_NOT_CONNECTED',
  ...Object.fromEntries(PEER_APP_UNAVAILABLE_REMOTE_ERROR_MARKERS.map((marker) => [marker, 'DEVICE_LINK_NOT_CONNECTED' as const])),
  BACKPRESSURE: 'DEVICE_LINK_BUSY', RATE_LIMITED: 'DEVICE_LINK_BUSY', SERVICE_UNAVAILABLE: 'DEVICE_LINK_BUSY',
  DEVICE_LINK_BUSY: 'DEVICE_LINK_BUSY',
  DEVICE_UNRESPONSIVE: 'DEVICE_LINK_DEVICE_UNRESPONSIVE', DEVICE_LINK_DEVICE_UNRESPONSIVE: 'DEVICE_LINK_DEVICE_UNRESPONSIVE',
};

function temporarySourceFailure(code: unknown, message: unknown): IpcErrorCode | undefined {
  const text = typeof message === 'string' ? message.trim() : '';
  const fromMessage = /^\[([A-Z_]+)\]/.exec(text)?.[1] ?? /^(?:Error:\s*)?([A-Z][A-Z0-9_]{2,})(?:\b|$)/.exec(text)?.[1];
  const key = typeof code === 'string' && code !== 'IPC_ERROR' ? code : fromMessage;
  return key ? TEMPORARY_SOURCE_FAILURES[key] : undefined;
}

export interface ControlledModelCatalogDeps {
  assertReceivedShareNotRemoved: ((shareId: string, pluginEngineDeviceId?: string) => void) | null;
  isAccessRevokedByPeer?(deviceId: string): boolean;
  assertCaller(): void;
  captureOwner(): () => void;
  retryShareDirectory(agentDeviceId: string): Promise<{ receivedChangeSequence?: number }>;
  locations(options?: { forceRefresh?: boolean }): Promise<LocationsSnapshot>;
  invoke(deviceId: string, channel: string, args: unknown[], assertOwner: () => void): Promise<InvokeResultPayload>;
}

export type LocationsSnapshot = { status: 'complete' | 'degraded'; locations: ControlledModelLocation[] };

export const CONTROLLED_SOURCE_ADMISSION_REUSE_MS = 30_000;

export function createControlledModelCatalogReader(deps: ControlledModelCatalogDeps) {
  let recent: { snapshot: LocationsSnapshot; at: number; assertOwner: () => void } | undefined;
  let inFlightLocations: {
    generation: number;
    forceRefresh: boolean;
    promise: Promise<LocationsSnapshot>;
    assertOwner: () => void;
  } | undefined;
  let directoryGeneration = 0;
  const readLocations = async (assertOwner: () => void, options?: { forceRefresh?: boolean }): Promise<LocationsSnapshot> => {
    const generation = directoryGeneration;
    const forceRefresh = options?.forceRefresh === true;
    const existing = inFlightLocations;
    if (existing && existing.generation === generation && (!forceRefresh || existing.forceRefresh)) {
      let sameOwner = false;
      try {
        existing.assertOwner();
        sameOwner = true;
      } catch {
        if (inFlightLocations === existing) inFlightLocations = undefined;
      }
      if (sameOwner) {
        const snapshot = await existing.promise;
        existing.assertOwner();
        assertOwner();
        return snapshot;
      }
    }
    const startedAt = Date.now();
    const promise = deps.locations(forceRefresh ? { forceRefresh: true } : undefined);
    const flight = { generation, forceRefresh, promise, assertOwner };
    inFlightLocations = flight;
    try {
      const snapshot = await promise;
      assertOwner();
      if (generation === directoryGeneration && (!recent || recent.at <= startedAt)) {
        recent = snapshot.status === 'complete' ? { snapshot, at: startedAt, assertOwner } : undefined;
      }
      return snapshot;
    } finally {
      if (inFlightLocations === flight) inFlightLocations = undefined;
    }
  };
  const admissionLocations = async (deviceId: string, assertOwner: () => void): Promise<LocationsSnapshot> => {
    const cached = recent;
    if (cached && Date.now() - cached.at <= CONTROLLED_SOURCE_ADMISSION_REUSE_MS
      && cached.snapshot.locations.some(location => location.agentDeviceId === deviceId)) {
      try {
        cached.assertOwner();
        return cached.snapshot;
      } catch {
        if (recent === cached) recent = undefined;
      }
    }
    return readLocations(assertOwner, { forceRefresh: true });
  };
  return async (raw: unknown): Promise<unknown> => {
    deps.assertCaller();
    const assertOwner = deps.captureOwner();
    assertOwner();
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throwIpcError('INVALID_PARAMS', 'Model catalog request required');
    }
    const request = raw as Record<string, unknown>;
    if (request.op === 'locations') {
      return readLocations(assertOwner);
    }
    if (request.op === CONTROLLED_MODEL_CATALOG_RETRY_SHARE) {
      const deviceId = request.agentDeviceId;
      if (typeof deviceId !== 'string' || !providerShareIdOfAgentDeviceId(deviceId)
        || Object.keys(request).some(key => key !== 'op' && key !== 'agentDeviceId')) {
        throwIpcError('INVALID_PARAMS', 'Invalid shared model directory retry');
      }
      directoryGeneration += 1;
      recent = undefined;
      const result = await deps.retryShareDirectory(deviceId).finally(() => {
        directoryGeneration += 1;
        recent = undefined;
      });
      assertOwner();
      return { ok: true, ...result };
    }
    const pluginEngineRead = request.channel === PLUGIN_ENGINE_LIST;
    if (request.op !== 'read'
      || typeof request.agentDeviceId !== 'string'
      || (!pluginEngineRead && !MODEL_CATALOG_READ_CHANNELS.some(channel => channel === request.channel))
      || !Array.isArray(request.args) || request.args.length > 1) {
      throwIpcError('INVALID_PARAMS', 'Invalid model catalog read');
    }
    const agentRead = request.channel === 'maker:get-capabilities' || request.channel === 'maker:agent:status';
    const providerOptions = request.args[0];
    const shareStatusRead = isProviderShareAgentDeviceId(request.agentDeviceId) && !!providerOptions
      && typeof providerOptions === 'object' && !Array.isArray(providerOptions)
      && Object.keys(providerOptions).length === 1
      && PROVIDER_SHARE_GROUP_STATUS_REQUEST in providerOptions
      && providerOptions[PROVIDER_SHARE_GROUP_STATUS_REQUEST] === true;
    const validProviderOptions = request.args.length === 0 || (!!providerOptions
      && typeof providerOptions === 'object' && !Array.isArray(providerOptions)
      && Object.keys(providerOptions).every(key => key === 'capabilities')
      && Array.isArray(providerOptions.capabilities)
      && providerOptions.capabilities.every((value: unknown) => typeof value === 'string'));
    const liveShareRead = isProviderShareAgentDeviceId(request.agentDeviceId)
      && isLiveShareCatalogRead(request.channel as string, request.args);
    if (agentRead ? request.args.length !== 1 || !['claude-code', 'codex', 'pi'].includes(request.args[0] as string)
      : request.channel === 'maker:provider:list' ? !validProviderOptions && !shareStatusRead && !liveShareRead : request.args.length !== 0) {
      throwIpcError('INVALID_PARAMS', 'Invalid model catalog arguments');
    }
    const deviceId = request.agentDeviceId;
    const snapshot = await admissionLocations(deviceId, assertOwner);
    const assertSourceAccess = () => {
      assertOwner();
      const shareId = providerShareIdOfAgentDeviceId(deviceId);
      if (shareId) {
        if (pluginEngineRead) deps.assertReceivedShareNotRemoved?.(shareId, deviceId);
        else deps.assertReceivedShareNotRemoved?.(shareId);
      } else if (!isProviderShareAgentDeviceId(deviceId) && deps.isAccessRevokedByPeer?.(deviceId)) {
        throwIpcError('DEVICE_LINK_ACCESS_REVOKED', 'The model computer has revoked access from the task computer');
      }
    };
    assertSourceAccess();
    const source = snapshot.locations.find(location => location.agentDeviceId === deviceId);
    if (!source) {
      if (snapshot.status === 'degraded') throwIpcError('MODEL_VISIBILITY_NOT_READY', 'Model source directory is temporarily unavailable');
      throwIpcError('PRECONDITION_FAILED', 'Model source is unavailable on the task computer');
    }
    const sharedProviderId = isProviderShareAgentDeviceId(deviceId) ? source.favoriteSource?.providerId : undefined;
    if (pluginEngineRead && sharedProviderId !== undefined && !pluginEngineKeyFromProviderId(sharedProviderId)) return [];
    let timer: ReturnType<typeof setTimeout> | undefined;
    let result: InvokeResultPayload;
    try {
      result = await Promise.race([
        deps.invoke(deviceId, request.channel as string, request.args, assertOwner),
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => reject(Object.assign(new Error('Model source read timed out'), { code: 'TIMEOUT' })),
            CONTROLLED_SOURCE_READ_TIMEOUT_MS);
        }),
      ]);
    } catch (error) {
      assertSourceAccess();
      if (!isProviderShareAgentDeviceId(deviceId) && isAccessRevokedRemoteError(error)) {
        throwIpcError('DEVICE_LINK_ACCESS_REVOKED', 'The model computer has revoked access from the task computer');
      }
      const row = error && typeof error === 'object' ? error as { code?: unknown; message?: unknown } : {};
      const temporary = temporarySourceFailure(row.code, row.message);
      if (!temporary) throw error;
      assertOwner();
      throwIpcError(temporary, 'Model source is temporarily unavailable');
    } finally {
      if (timer) clearTimeout(timer);
    }
    assertOwner();
    const current = await readLocations(assertOwner, { forceRefresh: true });
    assertSourceAccess();
    if (!current.locations.some(location => location.agentDeviceId === deviceId)) {
      if (current.status === 'degraded') throwIpcError('MODEL_VISIBILITY_NOT_READY', 'Model source directory is temporarily unavailable');
      throwIpcError('PRECONDITION_FAILED', 'Model source is no longer available');
    }
    if (!result.ok) {
      if (!isProviderShareAgentDeviceId(deviceId) && result.error.code === 'ACCESS_REVOKED') {
        throwIpcError('DEVICE_LINK_ACCESS_REVOKED', 'The model computer has revoked access from the task computer');
      }
      if (result.error.code === 'IPC_ERROR') {
        const error = extractIpcError(new Error(result.error.message));
        if (error) throwIpcError(error.code, error.message);
      }
      if (String(result.error.code) === 'MODEL_VISIBILITY_NOT_READY') {
        throwIpcError('MODEL_VISIBILITY_NOT_READY', result.error.message);
      }
      if (result.error.code === 'CHANNEL_NOT_ALLOWED') {
        throwIpcError('DEVICE_LINK_CHANNEL_NOT_ALLOWED', result.error.message);
      }
      const temporary = temporarySourceFailure(result.error.code, result.error.message);
      if (temporary) throwIpcError(temporary, 'Model source is temporarily unavailable');
      if (result.error.code === 'ACCESS_REVOKED' || result.error.code === 'REMOTE_DISABLED') {
        throwIpcError('PRECONDITION_FAILED', 'Model source refused access on the task computer');
      }
      throwIpcError('PRECONDITION_FAILED', 'Model source is currently unavailable');
    }
    if (pluginEngineRead) {
      const isShare = isProviderShareAgentDeviceId(deviceId);
      return parseOfferedPluginEngines(result.result)
        .filter(engine => sharedProviderId === undefined || engine.providerId === sharedProviderId)
        .map(({ reportsUsage: _reportsUsage, ...engine }) => (
          isShare
            ? { ...engine, name: scrubSharedPluginEngineLabel(engine.name, [], engine.providerId, Boolean(engine.accountProviderOf || engine.key.includes('~'))) }
            : engine
        ));
    }
    return request.channel === 'maker:provider:list' && isProviderShareAgentDeviceId(deviceId)
      ? scrubSharedProviderCatalog(result.result)
      : result.result;
  };
}

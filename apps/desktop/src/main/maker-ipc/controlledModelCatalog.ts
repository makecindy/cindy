import { PROVIDER_SHARE_GROUP_STATUS_REQUEST, scrubSharedProviderCatalog, type InvokeResultPayload } from '@cindy/device-link';
import { isAccessRevokedRemoteError } from '@cindy/maker-shared/device-link-contract';
import { CONTROLLED_MODEL_CATALOG_RETRY_SHARE, MODEL_CATALOG_READ_CHANNELS, type ControlledModelLocation } from '../../shared/controlledModelCatalog.js';
import { extractIpcError } from '../../shared/ipcError.js';
import type { IpcErrorCode } from '../../shared/ipc-errors.js';
import { PLUGIN_ENGINES_INVOKE, parseOfferedPluginEngines, pluginEngineKeyFromProviderId } from '../../shared/pluginEngines.js';
import { isProviderShareAgentDeviceId, providerShareIdOfAgentDeviceId } from '../../shared/providerShare.js';
import { throwIpcError } from '../utils/ipcValidate.js';

/**
 * Plugin engine list of a source, read through the task computer like its model catalog
 * (plugin-harnesses.md). Kept apart from MODEL_CATALOG_READ_CHANNELS: the provider metadata
 * snapshot path does not cover plugin engines.
 */
const PLUGIN_ENGINE_LIST = PLUGIN_ENGINES_INVOKE.LIST;

/**
 * The source read must settle before the controller's own 30s request does, so the controller
 * receives this computer's answer (a temporary failure) instead of timing out itself.
 */
export const CONTROLLED_SOURCE_READ_TIMEOUT_MS = 20_000;

/**
 * Temporary source failures keep their temporary meaning across the extra hop. Reporting them as
 * PRECONDITION_FAILED made Desktop and Mobile pickers drop a share's catalog (and stop retrying)
 * every time the sharer's computer was briefly slow or offline.
 */
const TEMPORARY_SOURCE_FAILURES: Readonly<Record<string, IpcErrorCode>> = {
  TIMEOUT: 'DEVICE_LINK_TIMEOUT', INVOKE_TIMEOUT: 'DEVICE_LINK_TIMEOUT', DEVICE_LINK_TIMEOUT: 'DEVICE_LINK_TIMEOUT',
  DEVICE_OFFLINE: 'DEVICE_LINK_DEVICE_OFFLINE', DEVICE_LINK_DEVICE_OFFLINE: 'DEVICE_LINK_DEVICE_OFFLINE',
  NOT_CONNECTED: 'DEVICE_LINK_NOT_CONNECTED', DEVICE_LINK_NOT_CONNECTED: 'DEVICE_LINK_NOT_CONNECTED',
  LINK_CLOSED: 'DEVICE_LINK_NOT_CONNECTED', LINK_NOT_OPEN: 'DEVICE_LINK_NOT_CONNECTED',
  PEER_RESET: 'DEVICE_LINK_NOT_CONNECTED', NETWORK_ERROR: 'DEVICE_LINK_NOT_CONNECTED',
  BACKPRESSURE: 'DEVICE_LINK_BUSY', RATE_LIMITED: 'DEVICE_LINK_BUSY', SERVICE_UNAVAILABLE: 'DEVICE_LINK_BUSY',
  DEVICE_LINK_BUSY: 'DEVICE_LINK_BUSY',
  DEVICE_UNRESPONSIVE: 'DEVICE_LINK_DEVICE_UNRESPONSIVE', DEVICE_LINK_DEVICE_UNRESPONSIVE: 'DEVICE_LINK_DEVICE_UNRESPONSIVE',
};

function temporarySourceFailure(code: unknown, message: unknown): IpcErrorCode | undefined {
  const fromMessage = typeof message === 'string' ? /^\[([A-Z_]+)\]/.exec(message)?.[1] : undefined;
  const key = typeof code === 'string' && code !== 'IPC_ERROR' ? code : fromMessage;
  return key ? TEMPORARY_SOURCE_FAILURES[key] : undefined;
}

export interface ControlledModelCatalogDeps {
  isAccessRevokedByPeer?(deviceId: string): boolean;
  assertCaller(): void;
  captureOwner(): () => void;
  retryShareDirectory(agentDeviceId: string): Promise<{ receivedChangeSequence?: number }>;
  locations(): Promise<LocationsSnapshot>;
  invoke(deviceId: string, channel: string, args: unknown[], assertOwner: () => void): Promise<InvokeResultPayload>;
}

type LocationsSnapshot = { status: 'complete' | 'degraded'; locations: ControlledModelLocation[] };

/**
 * How long a complete source directory may admit the *next* read before it is forwarded.
 *
 * Every forwarded read used to fetch the directory twice: once to admit the source and once to
 * re-check it after the source answered. Each fetch is a server directory read (~350–650ms on
 * the 2026-12-03 Mac mini trace), and a controller opening a picker sends its catalog reads in
 * bursts of 6–7 about a second apart, so every burst paid a full directory round trip up front
 * even though the previous burst had just fetched the same directory.
 *
 * Reusing it is only for admission. The post-read re-check still reads the directory after the
 * source answered and alone decides whether a catalog is published, so a revocation inside this
 * window can at most let one read-only request reach a source whose result is then discarded
 * (the source enforces its own access too). A source missing from the reused directory is not
 * refused from it: admission reads the directory again. Degraded directories are never reused.
 */
export const CONTROLLED_SOURCE_ADMISSION_REUSE_MS = 5_000;

/** B supplies both the locations and their catalogs; A's received shares are irrelevant. */
export function createControlledModelCatalogReader(deps: ControlledModelCatalogDeps) {
  /**
   * Last complete directory, kept with the owner fence of the request that read it. `at` is when
   * this request asked for it (it may have joined a read already in flight, so the directory can
   * be older by at most one directory read); a read requested before a newer one, or before a
   * share directory retry, never replaces it.
   */
  let recent: { snapshot: LocationsSnapshot; at: number; assertOwner: () => void } | undefined;
  let directoryGeneration = 0;
  const readLocations = async (assertOwner: () => void): Promise<LocationsSnapshot> => {
    const generation = directoryGeneration;
    const startedAt = Date.now();
    const snapshot = await deps.locations();
    assertOwner();
    if (generation === directoryGeneration && (!recent || recent.at <= startedAt)) {
      recent = snapshot.status === 'complete' ? { snapshot, at: startedAt, assertOwner } : undefined;
    }
    return snapshot;
  };
  const admissionLocations = async (deviceId: string, assertOwner: () => void): Promise<LocationsSnapshot> => {
    const cached = recent;
    if (cached && Date.now() - cached.at <= CONTROLLED_SOURCE_ADMISSION_REUSE_MS
      && cached.snapshot.locations.some(location => location.agentDeviceId === deviceId)) {
      try {
        // The account that read it must still be the current one.
        cached.assertOwner();
        return cached.snapshot;
      } catch {
        if (recent === cached) recent = undefined;
      }
    }
    return readLocations(assertOwner);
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
      // The share directory is being re-read: admit later reads only from a directory read
      // that started after the retry settled.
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
    if (agentRead ? request.args.length !== 1 || !['claude-code', 'codex', 'pi'].includes(request.args[0] as string)
      : request.channel === 'maker:provider:list' ? !validProviderOptions && !shareStatusRead : request.args.length !== 0) {
      throwIpcError('INVALID_PARAMS', 'Invalid model catalog arguments');
    }
    const deviceId = request.agentDeviceId;
    const snapshot = await admissionLocations(deviceId, assertOwner);
    // A fresh directory and the short-lived admission cache both describe availability
    // at an earlier instant. Only the task computer knows its current outbound grant.
    const assertSourceAccess = () => {
      assertOwner();
      if (!isProviderShareAgentDeviceId(deviceId) && deps.isAccessRevokedByPeer?.(deviceId)) {
        throwIpcError('DEVICE_LINK_ACCESS_REVOKED', 'The model computer has revoked access from the task computer');
      }
    };
    assertSourceAccess();
    const source = snapshot.locations.find(location => location.agentDeviceId === deviceId);
    if (!source) {
      if (snapshot.status === 'degraded') throwIpcError('MODEL_VISIBILITY_NOT_READY', 'Model source directory is temporarily unavailable');
      throwIpcError('PRECONDITION_FAILED', 'Model source is unavailable on the task computer');
    }
    // A share is one provider: a built-in provider share offers no plugin engine, so it is not asked.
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
    // A revoked/paused share or a disabled device must not publish a late catalog.
    // Always a directory read that ends after the source answered, never the admission reuse.
    const current = await readLocations(assertOwner);
    assertSourceAccess();
    if (!current.locations.some(location => location.agentDeviceId === deviceId)) {
      if (current.status === 'degraded') throwIpcError('MODEL_VISIBILITY_NOT_READY', 'Model source directory is temporarily unavailable');
      throwIpcError('PRECONDITION_FAILED', 'Model source is no longer available');
    }
    if (!result.ok) {
      if (!isProviderShareAgentDeviceId(deviceId) && result.error.code === 'ACCESS_REVOKED') {
        throwIpcError('DEVICE_LINK_ACCESS_REVOKED', 'The model computer has revoked access from the task computer');
      }
      // Keep source readiness/compatibility semantics across the extra hop.
      // Authorization above still wins over an obsolete source response.
      if (result.error.code === 'IPC_ERROR') {
        const error = extractIpcError(new Error(result.error.message));
        if (error) throwIpcError(error.code, error.message);
      }
      if (result.error.code === 'CHANNEL_NOT_ALLOWED') {
        throwIpcError('DEVICE_LINK_CHANNEL_NOT_ALLOWED', result.error.message);
      }
      const temporary = temporarySourceFailure(result.error.code, result.error.message);
      if (temporary) throwIpcError(temporary, 'Model source is temporarily unavailable');
      throwIpcError('PRECONDITION_FAILED', 'Model source is currently unavailable');
    }
    if (pluginEngineRead) {
      // Only well-formed engine views travel on. Account usage is read from the computer that has
      // the engine, never through the task computer, so the usage flag is dropped here; a share
      // keeps only the engine it was granted for.
      return parseOfferedPluginEngines(result.result)
        .filter(engine => sharedProviderId === undefined || engine.providerId === sharedProviderId)
        .map(({ reportsUsage: _reportsUsage, ...engine }) => engine);
    }
    // 分享来的供应商与控制端直读(ipc.ts)用同一份受邀者投影，远控时的模型列表同样按组判断能否选用
    // (provider-sharing.md §5.1)。
    return request.channel === 'maker:provider:list' && isProviderShareAgentDeviceId(deviceId)
      ? scrubSharedProviderCatalog(result.result)
      : result.result;
  };
}

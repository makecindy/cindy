import {
  DEVICE_REMOTE_SETTINGS_CHANNEL,
  parseDeviceRemoteSettingsOpenReply,
  type DeviceRemoteSettingsOpenReply,
} from '@cindy/device-link';
import {
  CLOUD_SETTINGS_DOMAINS,
  cloudSettingsReadErrorCodeSchema,
  cloudSettingsStateSchema,
  type CloudSettingsCapabilities,
  type CloudSettingsDomain,
  type CloudSettingsState,
} from '../../../shared/cloudSettings';
import type { ManagementCommand, ManagementResult } from '../../../shared/settingsManagement';
import {
  settingsWebResultSchema,
  settingsWebUpdateSchema,
  type SettingsWebResult,
} from '../../../shared/settingsWeb';
import { extractIpcError } from '@/utils/ipcError';
import type { CloudSettingsClient } from './client';

function isChannelUnsupported(error: unknown): boolean {
  const parsed = extractIpcError(error);
  if (parsed?.code === 'DEVICE_LINK_CHANNEL_NOT_ALLOWED') {
    return true;
  }
  const message = error instanceof Error ? error.message : String(error ?? '');
  return (
    message.includes('CHANNEL_NOT_ALLOWED')
    || message.includes('CLOUD_SETTINGS_UNSUPPORTED')
    || message.includes('not allowed remotely')
  );
}

function mapFailure(error: unknown): Error {
  if (error instanceof Error && error.message.startsWith('CLOUD_SETTINGS_')) return error;
  if (isChannelUnsupported(error)) return new Error('CLOUD_SETTINGS_UNSUPPORTED');
  const parsed = extractIpcError(error);
  if (parsed?.code?.startsWith('CLOUD_SETTINGS_')) return new Error(parsed.code);
  const message = error instanceof Error ? error.message : String(error ?? '');
  if (message.includes('ACCESS_REVOKED') || message.includes('REMOTE_DISABLED')) {
    return new Error('CLOUD_SETTINGS_SCOPE_CHANGED');
  }
  return new Error('CLOUD_SETTINGS_UNAVAILABLE');
}

function unwrapResult(raw: unknown): SettingsWebResult {
  const parsed = settingsWebResultSchema.safeParse(raw);
  if (!parsed.success) throw new Error('CLOUD_SETTINGS_INVALID_RESPONSE');
  if (!parsed.data.ok) {
    if (parsed.data.code === 'CONFLICT') throw new Error('CLOUD_SETTINGS_CONFLICT');
    if (parsed.data.code === 'UNSUPPORTED_CAPABILITY' || parsed.data.code === 'MANAGEMENT_UNAVAILABLE') {
      throw new Error('CLOUD_SETTINGS_UNSUPPORTED');
    }
    throw new Error('CLOUD_SETTINGS_UNAVAILABLE');
  }
  return parsed.data;
}

export function createDeviceLinkSettingsClient(
  deviceId: string,
  assertOwner: () => void,
): CloudSettingsClient {
  let closed = false;
  let writing = false;
  let generation = 0;
  let session: DeviceRemoteSettingsOpenReply | undefined;
  let connecting: Promise<CloudSettingsCapabilities> | undefined;
  const pendingAuthorizations = new Set<string>();

  const check = () => {
    if (closed) throw new Error('CLOUD_SETTINGS_SCOPE_CHANGED');
    assertOwner();
  };

  const cancelPending = () => {
    if (pendingAuthorizations.size === 0) return;
    const operationIds = [...pendingAuthorizations];
    pendingAuthorizations.clear();
    const invoke = window.electronAPI?.deviceLink?.invoke;
    if (!invoke) return;
    void (async () => {
      for (const operationId of operationIds) {
        try {
          assertOwner();
        } catch {
          return;
        }
        try {
          await invoke(deviceId, DEVICE_REMOTE_SETTINGS_CHANNEL, [
            {
              op: 'command',
              command: { kind: 'manage', command: { operation: 'cancel', operationId } },
            },
          ]);
        } catch {
          continue;
        }
      }
    })();
  };

  const invokeTarget = async <T>(payload: unknown): Promise<T> => {
    check();
    const start = generation;
    const invoke = window.electronAPI?.deviceLink?.invoke;
    if (!invoke) throw new Error('CLOUD_SETTINGS_UNAVAILABLE');
    let value: T;
    try {
      value = (await invoke(deviceId, DEVICE_REMOTE_SETTINGS_CHANNEL, [payload])) as T;
    } catch (error) {
      check();
      throw mapFailure(error);
    }
    check();
    if (start !== generation) throw new Error('CLOUD_SETTINGS_SCOPE_CHANGED');
    return value;
  };

  const project = (opened: DeviceRemoteSettingsOpenReply): CloudSettingsCapabilities => ({
    version: 1,
    deviceId,
    runtimeId: opened.runtimeId,
    ownerGeneration: opened.ownerGeneration,
    runtimeKind: opened.runtimeKind,
    domains: opened.domains.filter(
      (d): d is CloudSettingsDomain =>
        (CLOUD_SETTINGS_DOMAINS as string[]).includes(d)
        && !['personalization', 'gitSafety'].includes(d),
    ),
    ...(opened.managementV1
      ? { providerAuthorization: 1 as const, botAuthorization: 1 as const, mcpAuthorization: 1 as const }
      : {}),
    ...(opened.resourceCpuCores ? { cpuCount: opened.resourceCpuCores } : {}),
  });

  const connect = (): Promise<CloudSettingsCapabilities> => {
    check();
    if (session) return Promise.resolve(project(session));
    if (connecting) return connecting;
    const start = generation;
    connecting = (async () => {
      try {
        const raw = await invokeTarget<unknown>({ op: 'open' });
        const opened = parseDeviceRemoteSettingsOpenReply(raw);
        if (!opened) throw new Error('CLOUD_SETTINGS_INVALID_RESPONSE');
        check();
        if (start !== generation) throw new Error('CLOUD_SETTINGS_SCOPE_CHANGED');
        session = opened;
        return project(opened);
      } catch (error) {
        if (error instanceof Error && error.message === 'CLOUD_SETTINGS_UNSUPPORTED') {
          const fallback: DeviceRemoteSettingsOpenReply = {
            version: 1,
            runtimeId: 'legacy-device-link',
            ownerGeneration: 0,
            domains: [],
            managementV1: false,
          };
          session = fallback;
          return project(fallback);
        }
        throw mapFailure(error);
      }
    })().finally(() => {
      if (start === generation) connecting = undefined;
    });
    return connecting;
  };

  const read = async (domains: readonly CloudSettingsDomain[]): Promise<CloudSettingsState[]> => {
    const cap = await connect();
    check();
    if (!domains.length) return [];
    if (domains.some((d) => !cap.domains.includes(d))) {
      throw new Error('CLOUD_SETTINGS_UNSUPPORTED');
    }

    const pending = [...domains];
    const results = new Map<CloudSettingsDomain, CloudSettingsState>();
    let guard = 0;
    while (pending.length > 0 && guard < 16) {
      guard += 1;
      const raw = await invokeTarget<unknown>({
        op: 'command',
        command: { kind: 'readBatch', domains: pending },
      });
      const batch = unwrapResult(raw);
      if (!batch.ok || !('entries' in batch)) {
        throw new Error('CLOUD_SETTINGS_INVALID_RESPONSE');
      }
      for (const entry of batch.entries) {
        const domain = entry.domain as CloudSettingsDomain;
        const entryResult = entry.result;
        if (!entryResult.ok && cloudSettingsReadErrorCodeSchema.safeParse(entryResult.code).success) {
          results.set(
            domain,
            cloudSettingsStateSchema.parse({
              domain,
              status: 'unreadable',
              revision: null,
              readErrorCode: entryResult.code,
            }),
          );
          continue;
        }
        const okEntry = unwrapResult(entryResult);
        if (!okEntry.ok || !('settings' in okEntry) || okEntry.settings.domain !== domain) {
          throw new Error('CLOUD_SETTINGS_INVALID_RESPONSE');
        }
        results.set(domain, cloudSettingsStateSchema.parse(okEntry.settings));
      }
      pending.splice(0, pending.length, ...(batch.remainingDomains as CloudSettingsDomain[]));
    }

    const ordered: CloudSettingsState[] = [];
    for (const domain of domains) {
      const state = results.get(domain);
      if (!state) throw new Error('CLOUD_SETTINGS_INVALID_RESPONSE');
      ordered.push(state);
    }
    return ordered;
  };

  const manage = async (command: ManagementCommand): Promise<ManagementResult> => {
    await connect();
    check();
    if (
      !session?.managementV1
      || (command.operation === 'list' && !['providers', 'bots', 'mcp'].includes(command.section))
    ) {
      throw new Error('CLOUD_SETTINGS_UNSUPPORTED');
    }
    if (command.operation === 'run') {
      pendingAuthorizations.add(command.operationId);
    }
    const raw = await invokeTarget<unknown>({
      op: 'command',
      command: { kind: 'manage', command },
    });
    const parsedRaw = settingsWebResultSchema.safeParse(raw);
    if (command.operation === 'run' && parsedRaw.success && !parsedRaw.data.ok) {
      pendingAuthorizations.delete(command.operationId);
    }
    const unwrapped = unwrapResult(raw);
    if (!unwrapped.ok || !('management' in unwrapped)) {
      throw new Error('CLOUD_SETTINGS_INVALID_RESPONSE');
    }
    const m = unwrapped.management;
    if (
      command.operation === 'list'
        ? m.kind !== 'page'
          || m.section !== command.section
          || (m.offset ?? 0) !== (command.offset ?? 0)
        : m.kind !== 'operation' || m.operationId !== command.operationId
    ) {
      throw new Error('CLOUD_SETTINGS_INVALID_RESPONSE');
    }
    if (m.kind === 'operation' && !['running', 'waiting'].includes(m.phase)) {
      pendingAuthorizations.delete(m.operationId);
    }
    return m;
  };

  return {
    connect,
    read,
    manage,
    async reconnect() {
      check();
      if (writing) throw new Error('CLOUD_SETTINGS_NOT_READY');
      generation += 1;
      session = undefined;
      connecting = undefined;
      return connect();
    },
    async save(state, set, clear = []) {
      check();
      if (writing || !session || state.status !== 'ready' || !state.revision || !state.operationId) {
        throw new Error('CLOUD_SETTINGS_NOT_READY');
      }
      const change = settingsWebUpdateSchema.parse({
        domain: state.domain,
        operationId: state.operationId,
        expectedRevision: state.revision,
        set,
        clear,
      });
      writing = true;
      try {
        let raw: unknown;
        let answered = true;
        try {
          raw = await invokeTarget<unknown>({
            op: 'command',
            command: { kind: 'update', change },
          });
        } catch (error) {
          if (error instanceof Error && error.message === 'CLOUD_SETTINGS_SCOPE_CHANGED') {
            throw error;
          }
          answered = false;
          try {
            raw = await invokeTarget<unknown>({
              op: 'command',
              command: { kind: 'receipt', operationId: state.operationId },
            });
          } catch (receiptError) {
            if (receiptError instanceof Error && receiptError.message.includes('SCOPE_CHANGED')) {
              throw receiptError;
            }
            throw new Error('CLOUD_SETTINGS_SAVE_UNCONFIRMED');
          }
        }
        const parsedRaw = answered ? settingsWebResultSchema.safeParse(raw) : null;
        if (parsedRaw && parsedRaw.success && !parsedRaw.data.ok && parsedRaw.data.code !== 'CONFLICT') {
          throw new Error('CLOUD_SETTINGS_REJECTED');
        }
        const unwrapped = unwrapResult(raw);
        if (!unwrapped.ok || !('receipt' in unwrapped)) {
          throw new Error('CLOUD_SETTINGS_SAVE_UNCONFIRMED');
        }
        const receipt = unwrapped.receipt;
        if (
          !('operationId' in receipt)
          || receipt.operationId !== state.operationId
          || receipt.domain !== state.domain
          || !receipt.saved
          || receipt.status !== 'saved'
        ) {
          throw new Error(
            receipt.status !== 'rejected'
              ? 'CLOUD_SETTINGS_SAVE_UNCONFIRMED'
              : 'code' in receipt && receipt.code === 'CONFLICT'
                ? 'CLOUD_SETTINGS_CONFLICT'
                : 'CLOUD_SETTINGS_REJECTED',
          );
        }
        const [saved] = await read([state.domain]).catch((error: unknown) => {
          if (error instanceof Error && error.message.includes('SCOPE_CHANGED')) throw error;
          throw new Error('CLOUD_SETTINGS_CHANGED');
        });
        if (!saved || saved.status !== 'ready' || saved.revision !== receipt.revision) {
          throw new Error('CLOUD_SETTINGS_CHANGED');
        }
        return { state: saved, application: receipt.application };
      } finally {
        writing = false;
      }
    },
    cancelAuthorizations() {
      if (closed) return;
      cancelPending();
    },
    close() {
      if (closed) return;
      cancelPending();
      closed = true;
      generation += 1;
      session = undefined;
    },
  };
}

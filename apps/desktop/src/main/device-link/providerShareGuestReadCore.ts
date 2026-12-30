import { DeviceLinkError, isProviderAccessDeniedError, type InvokeResultPayload, type ProviderShareReceived } from '@cindy/device-link';

import type { IpcErrorCode } from '../../shared/ipc-errors.js';
import { isDataOwnerPushStamp } from '../../shared/dataOwnerPush.js';
import type { ProviderShareFavoriteRecovery, ProviderShareReceivedSnapshot } from '../../shared/providerShare.js';
import { parseProviderShareInsights, PROVIDER_SHARE_INSIGHTS_CHANNEL, type ProviderShareInsights } from '../../shared/providerShareInsights.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import { parseProviderShareAgentDeviceId } from './providerShareGuestCore.js';
import { requiredText } from './providerShareManagementRuntimeCore.js';

export const PROVIDER_SHARE_GUEST_READ_ACTIONS = ['insights', 'retry-model-catalog', 'received', 'received-snapshot'] as const;

export type ProviderShareGuestReadAction = typeof PROVIDER_SHARE_GUEST_READ_ACTIONS[number];

export type ProviderShareGuestReadCommand =
  | { action: 'insights'; shareId: string; includeUsage: boolean }
  | { action: 'retry-model-catalog'; agentDeviceId: string }
  | { action: 'received' }
  | { action: 'received-snapshot'; favoriteRecovery?: ProviderShareFavoriteRecovery };

export function isProviderShareGuestReadAction(action: unknown): action is ProviderShareGuestReadAction {
  return (PROVIDER_SHARE_GUEST_READ_ACTIONS as readonly unknown[]).includes(action);
}

export function parseProviderShareGuestReadCommand(value: Readonly<Record<string, unknown>>): ProviderShareGuestReadCommand {
  switch (value.action) {
    case 'insights':
      if (typeof value.includeUsage !== 'boolean') throwIpcError('INVALID_PARAMS', 'Invalid insights scope');
      return { action: 'insights', shareId: requiredText(value.shareId, 'shareId', 128), includeUsage: value.includeUsage };
    case 'retry-model-catalog': {
      const agentDeviceId = requiredText(value.agentDeviceId, 'agentDeviceId', 128);
      if (!parseProviderShareAgentDeviceId(agentDeviceId)) throwIpcError('INVALID_PARAMS', 'Invalid shared provider');
      return { action: 'retry-model-catalog', agentDeviceId };
    }
    case 'received':
      return { action: 'received' };
    case 'received-snapshot': {
      if (value.favoriteRecovery === undefined) return { action: 'received-snapshot' };
      const recovery = value.favoriteRecovery as Record<string, unknown> | null;
      if (!recovery || !isDataOwnerPushStamp(recovery.ownerStamp) || !Array.isArray(recovery.regions)
        || recovery.regions.length > 2 || !recovery.regions.every(region => region === 'cn' || region === 'global'))
        throwIpcError('INVALID_PARAMS', 'Invalid favorite recovery');
      const revision = recovery.cleanedLeftMemberRevision;
      if (revision !== undefined && (typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision < 1))
        throwIpcError('INVALID_PARAMS', 'Invalid favorite cleanup receipt');
      return { action: 'received-snapshot', favoriteRecovery: { ownerStamp: recovery.ownerStamp, regions: recovery.regions,
        ...(revision !== undefined ? { cleanedLeftMemberRevision: revision } : {}) } };
    }
    default:
      return throwIpcError('INVALID_PARAMS', 'Unknown command');
  }
}

export function providerShareInsightsFailureCode(error: { code: unknown; message?: string }): IpcErrorCode {
  const code = typeof error.code === 'string' ? error.code : '';
  return code === 'CHANNEL_NOT_ALLOWED' ? 'UNSUPPORTED_CAPABILITY'
    : code === 'BACKPRESSURE' ? 'DEVICE_LINK_BUSY'
    : code === 'DEVICE_UNRESPONSIVE' ? 'DEVICE_LINK_DEVICE_UNRESPONSIVE'
    : code === 'DEVICE_OFFLINE' ? 'DEVICE_LINK_DEVICE_OFFLINE'
    : code === 'INVOKE_TIMEOUT' ? 'DEVICE_LINK_TIMEOUT'
    : ['NOT_CONNECTED', 'LINK_NOT_OPEN', 'PEER_RESET'].includes(code) ? 'DEVICE_LINK_NOT_CONNECTED'
    : isProviderAccessDeniedError(error) || code === 'REMOTE_DISABLED' ? 'PERMISSION_DENIED'
    : 'DEVICE_LINK_UNAVAILABLE';
}

export type ProviderShareGuestInvoke = (peer: string, channel: string, args: unknown[], options?: { preSend?: () => void }) => Promise<InvokeResultPayload>;

export interface ProviderShareGuestReadSources {
  running(): boolean;
  findReceivedShare(shareId: string): ProviderShareReceived | null | undefined;
  accessEpoch(shareId: string): number;
  invoke(): ProviderShareGuestInvoke | null;
  received(): readonly ProviderShareReceived[];
  refresh(reason: 'ui'): unknown;
  snapshot(recovery?: ProviderShareFavoriteRecovery): ProviderShareReceivedSnapshot;
  changeSequence(): number;
  resolveWhenReady(agentDeviceId: string, options: { retryDirectory: true }): Promise<unknown>;
}

export function createProviderShareGuestReads(sources: ProviderShareGuestReadSources) {
  async function insights(command: Extract<ProviderShareGuestReadCommand, { action: 'insights' }>, check: () => void, reshareKey?: string): Promise<ProviderShareInsights> {
    const share = sources.findReceivedShare(command.shareId);
    const revision = sources.accessEpoch(command.shareId);
    if (!share || share.status !== 'active') throwIpcError('PERMISSION_DENIED', 'Provider share is not available');
    const invoke = sources.invoke() ?? throwIpcError('DEVICE_LINK_NOT_CONNECTED', 'Provider share connection is not ready');
    const assertShare = () => {
      check();
      const latest = sources.findReceivedShare(command.shareId);
      if (sources.accessEpoch(command.shareId) !== revision || !latest || latest.memberId !== share.memberId || latest.status !== 'active') {
        throwIpcError('PERMISSION_DENIED', 'Provider share changed');
      }
    };
    const request = { version: 1, includeUsage: command.includeUsage, ...(reshareKey ? { reshareKey } : {}) };
    const response = await invoke(`share:${command.shareId}`, PROVIDER_SHARE_INSIGHTS_CHANNEL, [request],
      { preSend: assertShare }).catch(error => {
      assertShare();
      if (error instanceof DeviceLinkError || (error instanceof Error && 'code' in error && error.code === 'DEVICE_UNRESPONSIVE')) {
        throwIpcError(providerShareInsightsFailureCode(error), 'Provider share insights are not available');
      }
      throw error;
    });
    assertShare();
    if (!response.ok) throwIpcError(providerShareInsightsFailureCode(response.error), 'Provider share insights are not available');
    const result = parseProviderShareInsights(response.result);
    if (!result || (command.includeUsage && result.status.usage === 'not-requested')
      || (!command.includeUsage && (result.usage !== null || !['disabled', 'not-requested'].includes(result.status.usage)))) {
      throwIpcError('UNSUPPORTED_CAPABILITY', 'Provider share insights require an update');
    }
    return result;
  }

  return {
    reshareQuota(shareId: string, key: string, check: () => void) {
      return insights({ action: 'insights', shareId, includeUsage: false }, check, key);
    },
    async execute(command: ProviderShareGuestReadCommand, check: () => void): Promise<unknown> {
      switch (command.action) {
        case 'insights':
          return insights(command, check);
        case 'retry-model-catalog': {
          const previous = sources.changeSequence();
          await sources.resolveWhenReady(command.agentDeviceId, { retryDirectory: true });
          const next = sources.changeSequence();
          return previous === next ? { ok: true } : { ok: true, receivedChangeSequence: next };
        }
        case 'received':
          if (sources.running()) void sources.refresh('ui');
          return sources.received();
        case 'received-snapshot':
          return sources.snapshot(command.favoriteRecovery);
      }
    },
  };
}

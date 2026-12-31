import { isProviderSharePeer } from '@cindy/device-link';
import { isProviderShareAgentDeviceId } from '../../../shared/providerShare.js';
import {
  isNativeHistoryAccountMismatch,
  transferNativeHistory,
  type createNativeHistoryTransfer,
  type NativeHistoryEndpoint,
} from '../nativeHistoryTransfer';
import { isRetryableLinkError, type RemoteAgentInvoke } from './poller';
import { RemoteAgentRunClient } from './runClient';

export interface NativeHistoryRelocationInput {
  sessionId: string;
  kind: 'claude-code' | 'codex' | 'pi';
  nativeId: string;
  workingDir: string;
  providerId?: string | null;
  fromDevice: string | null;
  toDevice: string | null;
  assertCurrent(): void;
  onProgress?: () => void;
}

export interface NativeHistoryRelocationOwner {
  readonly key: string;
  assertCurrent(): void;
}

export interface NativeHistoryRelocationBackup {
  endpoint: NativeHistoryEndpoint;
  validate(): Promise<void>;
}

export interface NativeHistoryRelocatorPorts {
  captureOwner(): NativeHistoryRelocationOwner;
  local: ReturnType<typeof createNativeHistoryTransfer>;
  remote(device: string, preSend: () => void): RemoteAgentInvoke;
  readBackup?(
    input: NativeHistoryRelocationInput & { fromDevice: string },
    assertCurrent: () => void,
  ): Promise<NativeHistoryRelocationBackup | null>;
}

interface ResolvedEndpoint {
  endpoint: NativeHistoryEndpoint;
  supportsClaudeAccountCheck: boolean;
}

export function createNativeHistoryRelocatorCore(ports: NativeHistoryRelocatorPorts) {
  return async (input: NativeHistoryRelocationInput): Promise<string | null> => {
    if ([input.fromDevice, input.toDevice].some(device =>
      isProviderShareAgentDeviceId(device) || isProviderSharePeer(device))) return null;
    const owner = ports.captureOwner();
    const assertOwner = () => owner.assertCurrent();
    const assertCurrent = () => { assertOwner(); input.assertCurrent(); };
    const endpoint = async (device: string | null): Promise<ResolvedEndpoint | null> => {
      if (!device) {
        return {
          endpoint: command => ports.local(
            `${owner.key}:${input.sessionId}`,
            command,
            input.workingDir,
            command.action === 'release' ? assertOwner : assertCurrent,
            undefined,
            assertOwner,
            { taskSessionId: input.sessionId, ...(input.providerId !== undefined ? { providerId: input.providerId } : {}) },
          ),
          supportsClaudeAccountCheck: true,
        };
      }
      const remote = ports.remote(device, assertCurrent);
      const release = ports.remote(device, assertOwner);
      const caps = await RemoteAgentRunClient.caps(remote);
      assertCurrent();
      if (!caps.nativeHistoryTransfer) return null;
      return {
        endpoint: command => (command.action === 'release' ? release : remote)([{ op: 'native-history', sessionId: input.sessionId, command }]),
        supportsClaudeAccountCheck: caps.nativeHistoryClaudeAccountCheck === true,
      };
    };
    const target = await endpoint(input.toDevice);
    if (!target) return null;
    let unavailableSource = false;
    try {
      const source = await endpoint(input.fromDevice).catch(error => {
        unavailableSource = isRetryableLinkError(error);
        throw error;
      });
      if (!source) return null;
      if (
        input.kind === 'claude-code'
        && !source.supportsClaudeAccountCheck
        && !target.supportsClaudeAccountCheck
        && (!input.providerId || input.providerId === 'anthropic' || /^anthropic-sub-[a-f0-9]{8}$/.test(input.providerId))
      ) {
        return null;
      }
      const live: NativeHistoryEndpoint = async command => {
        try { return await source.endpoint(command); }
        catch (error) {
          if (command.action !== 'release') unavailableSource = isRetryableLinkError(error);
          throw error;
        }
      };
      return await transferNativeHistory(
        live,
        target.endpoint,
        input.kind,
        input.nativeId,
        assertCurrent,
        input.onProgress,
        {
          providerId: input.providerId,
          targetSupportsClaudeAccountCheck: target.supportsClaudeAccountCheck,
        },
      );
    } catch (error) {
      assertCurrent();
      if (input.kind === 'claude-code' && isNativeHistoryAccountMismatch(error)) return null;
      if (input.kind !== 'pi' || !input.fromDevice || !unavailableSource || !ports.readBackup) throw error;
      const backup = await ports.readBackup({ ...input, fromDevice: input.fromDevice }, assertCurrent);
      if (!backup) throw error;
      return transferNativeHistory(backup.endpoint, async command => {
        if (command.action === 'restore') await backup.validate();
        const result = await target.endpoint(command);
        if (command.action === 'restore') await backup.validate();
        return result;
      }, input.kind, input.nativeId, assertCurrent, input.onProgress);
    }
  };
}

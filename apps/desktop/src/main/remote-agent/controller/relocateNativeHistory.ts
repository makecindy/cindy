import path from 'node:path';
import { isProviderSharePeer } from '@cindy/device-link';
import { isProviderShareAgentDeviceId } from '../../../shared/providerShare.js';
import { getActiveAppSession } from '../../appSessionState';
import {
  createNativeHistoryTransfer,
  isNativeHistoryAccountMismatch,
  transferNativeHistory,
  type NativeHistoryEndpoint,
} from '../nativeHistoryTransfer';
import { nativeHistoryStorage } from '../nativeHistoryStorage';
import { remoteAgentInvoker, RemoteAgentRunClient } from './runClient';
import type { remoteBackgroundInvoke } from '../../device-link/index';
import { isRetryableLinkError } from './poller';
import { readNativeHistoryBackupEndpoint } from './nativeHistoryBackup';

interface ResolvedEndpoint {
  endpoint: NativeHistoryEndpoint;
  supportsClaudeAccountCheck: boolean;
}

export function createNativeHistoryRelocator(userDataDir: string, invoke: typeof remoteBackgroundInvoke) {
  const local = createNativeHistoryTransfer(path.join(userDataDir, 'native-history-transfers'), nativeHistoryStorage(userDataDir));
  return async (input: {
    sessionId: string; kind: 'claude-code' | 'codex' | 'pi'; nativeId: string; workingDir: string;
    providerId?: string | null;
    fromDevice: string | null; toDevice: string | null; assertCurrent(): void;
    onProgress?: () => void;
  }): Promise<string | null> => {
    if ([input.fromDevice, input.toDevice].some(device =>
      isProviderShareAgentDeviceId(device) || isProviderSharePeer(device))) return null;
    const owner = getActiveAppSession();
    const assertOwner = () => {
      if (getActiveAppSession().generation !== owner.generation) throw new Error('REMOTE_AGENT_ACCOUNT_CHANGED');
    };
    const assertCurrent = () => { assertOwner(); input.assertCurrent(); };
    const endpoint = async (device: string | null): Promise<ResolvedEndpoint | null> => {
      if (!device) {
        return {
          endpoint: command => local(
            `${owner.generation}:${input.sessionId}`,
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
      const guarded = (preSend: () => void) => remoteAgentInvoker(device,
        (id, channel, args) => invoke(id, channel, args, { preSend }));
      const remote = guarded(assertCurrent);
      const release = guarded(assertOwner);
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
      if (input.kind !== 'pi' || !input.fromDevice || !unavailableSource) throw error;
      const backup = await readNativeHistoryBackupEndpoint({ ...input, fromDevice: input.fromDevice }, assertCurrent);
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

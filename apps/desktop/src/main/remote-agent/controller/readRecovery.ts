import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';

import { parseRemoteAgentPollResult, parseRemoteAgentStreamItem, type ProviderShareReceived } from '@cindy/device-link';
import { isProductTurnDoneEvent, type TurnContinuationEventLike } from '@cindy/maker-shared/turn-continuation';
import { LineSplitter } from '../eventLog';
import type { RemoteAgentInvoke } from './poller';

export interface RemoteRunReadCheckpoint {
  runId: string;
  cursor: number;
  nativeId: string;
  deviceId: string;
  target: string;
  shareIdentity?: string;
}

export interface RemoteRunResumePin extends RemoteRunReadCheckpoint {
  sessionId: string;
}

export const remoteRunResume = new AsyncLocalStorage<RemoteRunResumePin | undefined>();

const resumePins = new WeakMap<object, RemoteRunResumePin>();

export function bindRemoteRunResume(options: object, pin: RemoteRunResumePin): void {
  resumePins.set(options, pin);
}

export function readRemoteRunResume(options: object): RemoteRunResumePin | undefined {
  return resumePins.get(options);
}

export function remoteReadShareIdentity(share: ProviderShareReceived): string {
  return createHash('sha256').update(JSON.stringify([
    share.shareId, share.memberId, share.providerId, share.hostDeviceId, share.status,
  ])).digest('hex');
}

export function isRemoteRunReadCheckpoint(value: unknown): value is RemoteRunReadCheckpoint {
  if (!value || typeof value !== 'object') return false;
  const checkpoint = value as Partial<RemoteRunReadCheckpoint>;
  return typeof checkpoint.runId === 'string' && /^[0-9a-f-]{36}$/.test(checkpoint.runId)
    && typeof checkpoint.cursor === 'number' && Number.isSafeInteger(checkpoint.cursor) && checkpoint.cursor >= 0
    && (checkpoint.shareIdentity === undefined || /^[a-f0-9]{64}$/.test(checkpoint.shareIdentity))
    && [checkpoint.deviceId, checkpoint.nativeId, checkpoint.target]
      .every(id => typeof id === 'string' && id.length > 0 && id.length <= 512);
}

export function createRemoteRunReader(checkpoint: RemoteRunReadCheckpoint) {
  let cursor = checkpoint.cursor;
  let failed = false;
  const splitter = new LineSplitter(64 * 1024 * 1024);
  return async (invoke: RemoteAgentInvoke): Promise<'completed' | 'ended' | 'pending' | 'invalid'> => {
    const result = parseRemoteAgentPollResult(await invoke([{
      op: 'poll', runs: [{ runId: checkpoint.runId, cursor }], waitMs: 0,
    }]));
    const run = result.runs.find(item => item.runId === checkpoint.runId);
    if (!run) return 'pending';
    if (run.missing) return 'ended';
    const data = Buffer.from(run.data ?? '', 'base64');
    if ((run.from ?? cursor) !== cursor || cursor + data.length !== run.cursor) return 'invalid';
    cursor = run.cursor;
    for (const line of splitter.push(data)) {
      const item = parseRemoteAgentStreamItem(line);
      if (item?.t === 'event') {
        const event = item.event as TurnContinuationEventLike | undefined;
        if (event?.turnScope === 'background') continue;
        const outcome = event?.data as { isTerminal?: unknown; status?: unknown } | undefined;
        if (event?.type === 'error' && outcome?.isTerminal === true) failed = true;
        if (isProductTurnDoneEvent(event)) {
          return failed || outcome?.status === 'cancelled' || outcome?.status === 'failed' ? 'invalid' : 'completed';
        }
      }
      if (item?.t === 'closed') return item.reason === 'controller-gone' ? 'ended' : 'invalid';
    }
    return run.done ? 'invalid' : 'pending';
  };
}

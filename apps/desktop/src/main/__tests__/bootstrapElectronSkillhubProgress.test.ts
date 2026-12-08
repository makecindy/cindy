import { describe, expect, it, vi } from 'vitest';
import type { InstallResult } from '../skillhub/installService';
import { createNativeInstallProgress } from '../skillhub/nativeInstallProgress';

const done = { phase: 'done', name: 'fixture', version: '1', absolutePath: '/fixture' };
const failed = { phase: 'failed', name: 'fixture', errorCode: 'EXTRACT_FAILED', message: 'Invalid archive' } as const;
const downloading = { phase: 'downloading', name: 'fixture' };
const channel = 'skillhub:install-progress';

function fixture() {
  const owner = { dataOwnerId: 'owner', ownerGeneration: 1 };
  const state = { owner, pending: false, trusted: true, destroyed: false };
  const send = vi.fn();
  const abort = new AbortController();
  const reply = Promise.withResolvers<InstallResult>();
  const proxyInvoke = vi.fn(() => reply.promise);
  const handlers = createNativeInstallProgress({ readOwner: () => state.owner, boundaryPending: () => state.pending });
  return {
    state, send, abort, reply, proxyInvoke,
    start: () => handlers.invoke({ window: { send, isDestroyed: () => state.destroyed },
      owner, document: { id: 'document', signal: abort.signal }, isTrusted: () => state.trusted }, 'fixture', proxyInvoke),
    push: (progress: unknown, document = 'document', stamp = owner) =>
      handlers.forward({ document, progress }, stamp),
  };
}

describe('Desktop SkillHub install terminal progress', () => {
  it('sends done once when the reply wins the race, and drops the late SSE frame', async () => {
    const { send, start, push, reply } = fixture();
    const result = start();
    push(downloading, 'other-document');
    push(downloading, 'document', { dataOwnerId: 'owner', ownerGeneration: 2 });
    push(downloading);
    const value = { success: true, name: done.name, version: done.version, absolutePath: done.absolutePath } satisfies InstallResult;
    reply.resolve(value);
    await expect(result).resolves.toEqual(value);
    push(done);
    expect(send.mock.calls).toEqual([[channel, downloading], [channel, done]]);
  });

  it('sends failed once when the terminal SSE frame arrives first', async () => {
    const { send, start, push, reply } = fixture();
    const result = start();
    push(failed);
    expect(send).not.toHaveBeenCalled();
    const value = { success: false, errorCode: failed.errorCode, message: failed.message } satisfies InstallResult;
    reply.resolve(value);
    await expect(result).resolves.toEqual(value);
    expect(send.mock.calls).toEqual([[channel, failed]]);
  });

  it.each(['navigation', 'destroyed', 'untrusted', 'owner', 'generation', 'boundary'])('does not send into a changed %s', async change => {
    const { state, abort, send, start, reply } = fixture();
    const result = start();
    if (change === 'navigation') abort.abort();
    if (change === 'destroyed') state.destroyed = true;
    if (change === 'untrusted') state.trusted = false;
    if (change === 'owner') state.owner = { ...state.owner, dataOwnerId: 'other-owner' };
    if (change === 'generation') state.owner = { ...state.owner, ownerGeneration: 2 };
    if (change === 'boundary') state.pending = true;
    reply.resolve({ success: true, name: done.name, version: done.version, absolutePath: done.absolutePath });
    await result;
    expect(send).not.toHaveBeenCalled();
  });

  it('does not synthesize a terminal event or replay a lost reply', async () => {
    const { send, start, push, reply, proxyInvoke } = fixture();
    const result = start();
    const unknown = new Error('RESULT_UNKNOWN');
    reply.reject(unknown);
    await expect(result).rejects.toBe(unknown);
    push(done);
    expect(send).not.toHaveBeenCalled();
    expect(proxyInvoke).toHaveBeenCalledTimes(1);
  });
});

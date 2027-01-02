import { describe, expect, it, vi } from 'vitest';
import { HISTORY_VIEW_DELTA_VERSION, MESSAGE_BODY_FORMAT } from '@cindy/device-link';
import { AgentNetSessionLinks } from '../session/sessionLinks.js';
import type { SessionHandle, SessionRequestOptions, SessionResult } from '../session/peer.js';

function createMockSession(
  onInvoke: (channel: string, args: unknown[], options?: SessionRequestOptions) => SessionResult,
): SessionHandle {
  return {
    bufferedAmount: 0,
    closedReason: null,
    open: vi.fn(async (_payload, _timeout, onSettled) => {
      const opened = { protocolVersion: 2, capabilities: ['history-view-delta-v1'] };
      onSettled?.({ opened });
      return opened;
    }),
    accept: vi.fn(),
    reject: vi.fn(),
    close: vi.fn(),
    presence: vi.fn(),
    respond: vi.fn(),
    push: vi.fn(),
    dispose: vi.fn(),
    cancelRequest: vi.fn(),
    request: vi.fn(async (channel: string, args: unknown[], options?: SessionRequestOptions) => {
      const invokeResult = onInvoke(channel, args, options);
      const wireResult: SessionResult = { ok: true, result: invokeResult };
      options?.onSettled?.(wireResult);
      return wireResult;
    }),
  };
}

describe('AgentNetSessionLinks background cache retention', () => {
  it('retains historyViewDelta bases and messageReuse bodies across stop({ retainResultCache: true }) and clears on full stop()', async () => {
    const versionA = 'a'.repeat(64);
    const seenHistoryArgs: unknown[] = [];
    const seenMessageArgs: unknown[] = [];
    let session: SessionHandle = createMockSession((channel, args) => {
      if (channel === 'local-db:messages:view') {
        seenHistoryArgs.push(args[1]);
        return {
          ok: true,
          result: {
            version: 1,
            items: [{ type: 'messages', key: 'm1', messages: [{ id: 'm1', content: 'hello' }] }],
            hasMore: false,
            nextCursor: null,
            historyDelta: { version: HISTORY_VIEW_DELTA_VERSION, token: 'tok-1' },
          },
        };
      }
      if (channel === 'local-db:messages:list') {
        seenMessageArgs.push(args[1]);
        return {
          ok: true,
          result: {
            format: MESSAGE_BODY_FORMAT,
            value: [{ id: 'm1', role: 'assistant', content: 'cached body', remoteBodyVersion: versionA }],
          },
        };
      }
      return { ok: true, result: null };
    });

    const links = new AgentNetSessionLinks({
      session: () => session,
      connectionEpoch: () => 1,
      selfDeviceId: () => 'mobile-1',
      log: { debug() {}, info() {}, warn() {}, error() {} },
    });

    await links.openLink('desktop', {});
    await links.invoke('desktop', { channel: 'local-db:messages:view', args: ['s1', { lazyDetails: true }] });
    await links.invoke('desktop', { channel: 'local-db:messages:list', args: ['s1', {}] });

    links.stop({ retainResultCache: true });
    links.start();
    await links.openLink('desktop', {});
    await links.invoke('desktop', { channel: 'local-db:messages:view', args: ['s1', { lazyDetails: true }] });
    await links.invoke('desktop', { channel: 'local-db:messages:list', args: ['s1', {}] });

    expect((seenHistoryArgs[1] as { historyDelta?: { base?: string } }).historyDelta?.base).toBe('tok-1');
    expect((seenMessageArgs[1] as { messageBodies?: { known?: [string, string][] } }).messageBodies?.known).toEqual([
      ['m1', versionA],
    ]);

    links.stop();
    links.start();
    await links.openLink('desktop', {});
    await links.invoke('desktop', { channel: 'local-db:messages:view', args: ['s1', { lazyDetails: true }] });
    await links.invoke('desktop', { channel: 'local-db:messages:list', args: ['s1', {}] });

    expect((seenHistoryArgs[2] as { historyDelta?: { base?: string } }).historyDelta?.base).toBeUndefined();
    expect((seenMessageArgs[2] as { messageBodies?: { known?: [string, string][] } }).messageBodies?.known).toEqual([]);
  });

  it('forwards Orca member writes when peer capabilities omit orca-member-write-v1', async () => {
    const seen: Array<{ channel: string; args: unknown[] }> = [];
    const session = createMockSession((channel, args) => {
      seen.push({ channel, args });
      return { ok: true, result: { ok: true, channel } };
    });
    const links = new AgentNetSessionLinks({
      session: () => session,
      connectionEpoch: () => 1,
      selfDeviceId: () => 'controller-1',
      log: { debug() {}, info() {}, warn() {}, error() {} },
    });

    await links.openLink('legacy-desktop', {});
    const memberWrites = [
      { channel: 'maker:worker:switch-focus', args: [{ leadSessionId: 'lead-1', workerIdOrLabel: 'w-2' }] },
      { channel: 'maker:worker:update', args: [{ leadSessionId: 'lead-1', workerId: 'w-2', label: 'review' }] },
      { channel: 'maker:mark-orca-role', args: ['s-2', 'worker'] },
    ];
    for (const payload of memberWrites) {
      expect(await links.invoke('legacy-desktop', payload)).toMatchObject({
        ok: true,
        result: { ok: true, channel: payload.channel },
      });
    }
    expect(seen).toEqual(memberWrites);
    expect(await links.invoke('legacy-desktop', { channel: 'git-context:github-read', args: [] })).toMatchObject({
      ok: false,
      error: { message: expect.stringContaining('GITHUB_READ_UNSUPPORTED') },
    });
  });

  it('re-arms direct null-RTT stall watch when an invoke retries after SESSION_REPLACED onto a direct path', async () => {
    vi.useFakeTimers();
    try {
      let currentPath: 'relay' | 'direct' = 'relay';
      let resolveRetry!: (result: SessionResult) => void;
      const onDirectStall = vi.fn();

      const session2 = createMockSession(() => ({ ok: true, result: null }));
      session2.request = vi.fn(
        () => new Promise<SessionResult>((resolve) => {
          resolveRetry = resolve;
        }),
      );

      let currentSession: SessionHandle;
      const session1 = createMockSession(() => ({ ok: true, result: null }));
      session1.request = vi.fn(async () => {
        currentSession = session2;
        currentPath = 'direct';
        return { ok: false as const, error: { code: 'SESSION_REPLACED', message: 'replaced' } };
      });
      currentSession = session1;

      const links = new AgentNetSessionLinks({
        session: () => currentSession,
        connectionEpoch: () => 1,
        selfDeviceId: () => 'mobile-1',
        path: () => currentPath,
        rttMs: () => null,
        onDirectStall,
        log: { debug() {}, info() {}, warn() {}, error() {} },
      });

      await links.openLink('desktop', {});
      const pending = links.invoke('desktop', { channel: 'local-db:sessions:list', args: [] }, 10_000);
      await vi.advanceTimersByTimeAsync(10);
      expect(session2.request).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(3_100);
      expect(onDirectStall).toHaveBeenCalledWith('desktop');

      resolveRetry({ ok: true, result: { ok: true, result: [] } });
      await expect(pending).resolves.toMatchObject({ ok: true, result: [] });
      links.stop();
    } finally {
      vi.useRealTimers();
    }
  });
});

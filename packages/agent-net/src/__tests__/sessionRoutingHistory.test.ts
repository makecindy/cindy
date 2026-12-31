import { DeviceLinkError, DeviceLinkUnsentInvokeError, sharedTaskHostPeer, type DeviceLinkClient } from '@cindy/device-link';
import { expect, it, vi } from 'vitest';
import type { AgentNetSessionLinks } from '../session/sessionLinks.js';
import { routeSessionPeers } from '../session/sessionRouting.js';

const peer = 'desktop';
const latest = { channel: 'local-db:messages:view', args: ['current', { limit: 50 }] };

function setup() {
  const targetProgress = new Set<(device: string) => void>();
  const target = {
    onPeerSendProgress: (fn: (device: string) => void) => { targetProgress.add(fn); return () => targetProgress.delete(fn); },
    getConnectionEpoch: vi.fn(() => 1), onPresenceChanged: vi.fn(), isLinkReady: vi.fn(() => true), needsLinkRecovery: vi.fn(() => false),
    isOutboundExplicitlyClosed: vi.fn(() => false), getPeerLinkGeneration: vi.fn(() => 1),
    getReliableAckWaitMs: vi.fn(() => 2100), getReliableSendQueueDepth: vi.fn(() => 17), hasPendingRequestsTo: vi.fn(() => true),
    invoke: vi.fn<DeviceLinkClient['invoke']>().mockResolvedValue({ ok: true, result: 'original' }),
  };
  const progress = new Set<(device: string) => void>();
  const links = {
    onPeerSendProgress: (fn: (device: string) => void) => { progress.add(fn); return () => progress.delete(fn); },
    peerRttMs: vi.fn(() => 0), ownsOutbound: () => false, knowsOutbound: vi.fn(() => false), available: () => true, sessionStreamId: vi.fn(() => 'fresh'),
    isOutboundExplicitlyClosed: vi.fn(() => false),
    invoke: vi.fn<AgentNetSessionLinks['invoke']>().mockImplementation(async (_dst, _request, _timeout, options) => {
      options?.preSend?.();
      options?.beforeDispatch?.();
      return { ok: true, result: 'fresh' };
    }),
  };
  const routes = {
    canRecoverPendingOpen: vi.fn(() => true), isHandoffBlocked: vi.fn(() => false),
    historyFocusToken: vi.fn<() => object | undefined>().mockReturnValue({}),
    isFocusedHistory: vi.fn((_dst: string, id: string) => id === 'current'),
  };
  const router = routeSessionPeers(target as unknown as DeviceLinkClient, links as unknown as AgentNetSessionLinks, undefined, routes);
  return { router, target, links, routes, progress, targetProgress };
}

it.each([false, true])('sends only the new foreground latest read past a busy route (recovering=%s)', async recovering => {
  const { router, target, links, routes } = setup();
  target.needsLinkRecovery.mockReturnValue(recovering);
  target.isLinkReady.mockReturnValue(!recovering);
  if (recovering) target.getReliableSendQueueDepth.mockReturnValue(0);
  await expect(router.invoke(peer, latest, 5000)).resolves.toMatchObject({ result: 'fresh' });
  expect(routes.isFocusedHistory).toHaveBeenCalledWith(peer, 'current');
  expect(links.invoke).toHaveBeenCalledOnce();
  expect(target.invoke).not.toHaveBeenCalled();
  await router.invoke(peer, { channel: 'local-db:messages:insert', args: ['current'] });
  expect(target.invoke).toHaveBeenCalledOnce();
  expect(links.invoke).toHaveBeenCalledOnce();
});

it('keeps pagination, background, shared, blocked, closed, healthy and non-focused reads on their original route', async () => {
  const { router, target, links, routes } = setup();
  await router.invoke(peer, { ...latest, args: ['other'] });
  await router.invoke(peer, { ...latest, args: ['current', { before: 'cursor' }] });
  await router.invoke(peer, latest, undefined, { background: true });
  await router.invoke(peer, latest, undefined, { preSendAsync: async () => {} });
  await router.invoke(sharedTaskHostPeer('task-1', 'desktop'), latest);
  routes.isHandoffBlocked.mockReturnValue(true);
  await router.invoke(peer, latest);
  routes.isHandoffBlocked.mockReturnValue(false);
  routes.canRecoverPendingOpen.mockReturnValue(false);
  await router.invoke(peer, latest);
  routes.canRecoverPendingOpen.mockReturnValue(true);
  target.isOutboundExplicitlyClosed.mockReturnValue(true);
  await router.invoke(peer, latest);
  target.isOutboundExplicitlyClosed.mockReturnValue(false);
  target.hasPendingRequestsTo.mockReturnValue(false);
  await router.invoke(peer, latest);
  target.hasPendingRequestsTo.mockReturnValue(true);
  target.getReliableSendQueueDepth.mockReturnValue(1);
  await router.invoke(peer, latest);
  target.getReliableSendQueueDepth.mockReturnValue(0);
  await router.invoke(peer, latest);
  expect(target.invoke).toHaveBeenCalledTimes(11);
  expect(links.invoke).not.toHaveBeenCalled();
});

it.each(['focus', 'stream', 'generation', 'closed'])('rejects changes to %s before dispatch without resending', async change => {
  const { router, target, links, routes } = setup();
  await expect(router.invoke(peer, latest, 5000, { preSend: () => {
    if (change === 'focus') routes.isFocusedHistory.mockReturnValue(false);
    if (change === 'stream') links.sessionStreamId.mockReturnValue('other');
    if (change === 'generation') target.getPeerLinkGeneration.mockReturnValue(2);
    if (change === 'closed') links.isOutboundExplicitlyClosed.mockReturnValue(true);
  } })).rejects.toMatchObject({ code: 'LINK_NOT_OPEN' });
  expect(target.invoke).not.toHaveBeenCalled();
});

it('does not replay a timed out history read, but lets the next read avoid the stalled return path', async () => {
  const { router, target, links } = setup();
  target.getReliableSendQueueDepth.mockReturnValue(0);
  target.invoke.mockRejectedValueOnce(new DeviceLinkError('INVOKE_TIMEOUT', 'timeout'));
  await expect(router.invoke(peer, latest)).rejects.toMatchObject({ code: 'INVOKE_TIMEOUT' });
  expect(links.invoke).not.toHaveBeenCalled();
  await expect(router.invoke(peer, latest)).resolves.toMatchObject({ result: 'fresh' });
  expect(target.invoke).toHaveBeenCalledOnce();
});

it('rechecks focus on a transport retry even if only the pre-send hook runs', async () => {
  const { router, target, links, routes } = setup();
  const beforeDispatch = vi.fn();
  links.invoke.mockImplementationOnce(async (_dst, _request, _timeout, options) => {
    options?.preSend?.();
    options?.beforeDispatch?.();
    routes.isFocusedHistory.mockReturnValue(false);
    options?.preSend?.();
    return { ok: true, result: 'outdated' };
  });
  await expect(router.invoke(peer, latest, 5000, { beforeDispatch })).rejects.toMatchObject({ code: 'LINK_NOT_OPEN' });
  expect(beforeDispatch).toHaveBeenCalledOnce();
  expect(target.invoke).not.toHaveBeenCalled();
});

it.each([2, 17])('keeps a healthy original link while acknowledgements advance (depth %i)', async depth => {
  const { router, target, links } = setup();
  target.getReliableSendQueueDepth.mockReturnValue(depth);
  target.getReliableAckWaitMs.mockReturnValue(20);
  await expect(router.invoke(peer, latest, 5000)).resolves.toMatchObject({ result: 'original' });
  expect(links.invoke).not.toHaveBeenCalled();
});

it('avoids a session that timed out on later opens until the stream changes', async () => {
  const { router, target, links, routes } = setup();
  links.invoke.mockRejectedValueOnce(new DeviceLinkError('INVOKE_TIMEOUT', 'silent'));
  await expect(router.invoke(peer, latest, 5000)).resolves.toMatchObject({ result: 'original' });
  routes.historyFocusToken.mockReturnValue({});
  await expect(router.invoke(peer, latest, 5000)).resolves.toMatchObject({ result: 'original' });
  links.sessionStreamId.mockReturnValue('replacement');
  await expect(router.invoke(peer, latest, 5000)).resolves.toMatchObject({ result: 'fresh' });
  expect(links.invoke).toHaveBeenCalledTimes(2);
  expect(target.invoke).toHaveBeenCalledTimes(2);
});

it.each(['session', 'original'])('commits only the first history response (%s) across repeated ready events', async winner => {
  const { router, target, links, progress } = setup();
  const stream = links.sessionStreamId.mockReturnValue('');
  let oldReply!: () => void;
  let newReply!: () => void;
  const written = vi.fn();
  target.invoke.mockImplementationOnce(async (_peer, _payload, _timeout, options) => {
    options?.onRequestWritten?.();
    await new Promise<void>(resolve => { oldReply = resolve; });
    return { ok: true, result: 'original' };
  });
  links.invoke.mockImplementationOnce(async (_peer, _payload, _timeout, options) => {
    options?.preSend?.();
    options?.beforeDispatch?.();
    options?.onRequestWritten?.();
    await new Promise<void>(resolve => { newReply = resolve; });
    return { ok: true, result: 'session' };
  });
  const result = router.invoke(peer, latest, 5000, { onRequestWritten: written });
  stream.mockReturnValue('new');
  for (let i = 0; i < 3; i++) for (const notify of progress) notify(peer);
  expect(links.invoke).toHaveBeenCalledOnce();
  expect(links.invoke.mock.calls[0]![3]).toMatchObject({ singleHistoryRead: true, noResultCache: true });
  expect(written).toHaveBeenCalledOnce();
  if (winner === 'session') newReply(); else oldReply();
  await expect(result).resolves.toMatchObject({ result: winner });
  if (winner === 'session') oldReply(); else newReply();
  await expect(result).resolves.toMatchObject({ result: winner });
  expect(target.invoke).toHaveBeenCalledOnce();
  expect(progress.size).toBe(0);
});

it.each(['focus', 'closed', 'generation', 'reopened', 'cancel', 'background', 'other', 'write', 'older'])('does not replay across %s', async reason => {
  const { router, target, links, routes, progress } = setup();
  links.sessionStreamId.mockReturnValue('');
  const abort = new AbortController();
  let finish!: () => void;
  target.invoke.mockImplementationOnce(async (_peer, _payload, _timeout, options) => {
    options?.onRequestWritten?.();
    await new Promise<void>(resolve => { finish = resolve; });
    return { ok: true, result: 'original' };
  });
  const payload = reason === 'write' ? { channel: 'maker:send', args: ['current'] }
    : reason === 'older' ? { ...latest, args: ['current', { before: 'previous' }] } : latest;
  const result = router.invoke(peer, payload, 5000, { background: reason === 'background', cancelWhileQueued: abort.signal });
  links.sessionStreamId.mockReturnValue('new');
  if (reason === 'focus') routes.isFocusedHistory.mockReturnValue(false);
  if (reason === 'closed') target.isOutboundExplicitlyClosed.mockReturnValue(true);
  if (reason === 'generation') target.getPeerLinkGeneration.mockReturnValue(2);
  if (reason === 'reopened') routes.historyFocusToken.mockReturnValue({});
  if (reason === 'cancel') abort.abort();
  for (const notify of progress) notify(reason === 'other' ? 'elsewhere' : peer);
  expect(links.invoke).not.toHaveBeenCalled();
  finish();
  if (reason === 'cancel') await expect(result).rejects.toMatchObject({ name: 'AbortError' });
  else await result;
  expect(progress.size).toBe(0);
});

it('waits for missing acknowledgements before starting a second read, and keeps the original on failure', async () => {
  vi.useFakeTimers();
  try {
    const { router, target, links } = setup();
    let finish!: () => void;
    target.getReliableAckWaitMs.mockReturnValue(0);
    target.invoke.mockImplementationOnce(async (_peer, _payload, _timeout, options) => {
      options?.onRequestWritten?.();
      await new Promise<void>(resolve => { finish = resolve; });
      return { ok: true, result: 'original' };
    });
    links.invoke.mockRejectedValueOnce(new DeviceLinkError('INVOKE_TIMEOUT', 'silent'));
    const result = router.invoke(peer, latest, 5000);
    await vi.advanceTimersByTimeAsync(999);
    expect(links.invoke).not.toHaveBeenCalled();
    target.getReliableAckWaitMs.mockReturnValue(1000);
    await vi.advanceTimersByTimeAsync(1);
    expect(links.invoke).toHaveBeenCalledOnce();
    finish();
    await expect(result).resolves.toMatchObject({ result: 'original' });
    await expect(router.invoke(peer, latest, 5000)).resolves.toMatchObject({ result: 'original' });
  } finally { vi.useRealTimers(); }
});

it('limits a silent supplemental read to the remaining original budget', async () => {
  vi.useFakeTimers();
  try {
    const { router, target, links, progress } = setup();
    links.sessionStreamId.mockReturnValue('');
    target.invoke.mockImplementationOnce(async (_peer, _payload, _timeout, options) => {
      options?.onRequestWritten?.();
      return new Promise(() => {});
    });
    links.invoke.mockImplementationOnce((_peer, _payload, _timeout, options) => {
      options?.beforeDispatch?.();
      options?.onRequestWritten?.();
      return new Promise(() => {});
    });
    const result = router.invoke(peer, latest, 5000);
    const rejected = expect(result).rejects.toMatchObject({ code: 'INVOKE_TIMEOUT' });
    await vi.advanceTimersByTimeAsync(4200);
    links.sessionStreamId.mockReturnValue('late');
    for (const notify of progress) notify(peer);
    expect(links.invoke.mock.calls[0]?.[2]).toBe(800);
    await vi.advanceTimersByTimeAsync(800);
    await rejected;
    expect(progress.size).toBe(0);
    await expect(router.invoke(peer, latest, 5000)).resolves.toMatchObject({ result: 'original' });
  } finally { vi.useRealTimers(); }
});

it('stops a pending history read when the session reports revoked access', async () => {
  const { router, target, links, progress } = setup();
  links.sessionStreamId.mockReturnValue('');
  target.invoke.mockImplementationOnce(async (_peer, _payload, _timeout, options) => {
    options?.onRequestWritten?.();
    return new Promise(() => {});
  });
  links.invoke.mockRejectedValueOnce(new DeviceLinkError('ACCESS_REVOKED', 'revoked'));
  const result = router.invoke(peer, latest, 5000);
  links.sessionStreamId.mockReturnValue('ready');
  for (const notify of progress) notify(peer);
  await expect(result).rejects.toMatchObject({ code: 'ACCESS_REVOKED' });
  expect(progress.size).toBe(0);
});

it.each(['before', 'after', 'unsent'] as const)('returns a failed session read when control has moved to the session (%s)', async mode => {
  vi.useFakeTimers();
  try {
    const { router, target, links, progress, targetProgress } = setup();
    const lost = new DeviceLinkError('PEER_RESET', 'session disconnected');
    let rejectRead!: (error: Error) => void;
    let rejectLink!: (error: Error) => void;
    links.invoke.mockImplementationOnce(() => new Promise((_resolve, reject) => { rejectRead = reject; }));
    target.isLinkReady.mockReturnValue(mode === 'unsent');
    target.invoke.mockImplementationOnce(() => new Promise((_resolve, reject) => { rejectLink = reject; }));
    const page = router.invoke(peer, latest, 30_000).catch(error => error);
    await vi.advanceTimersByTimeAsync(1100);
    if (mode === 'before') links.knowsOutbound.mockReturnValue(true);
    rejectRead(lost);
    await vi.advanceTimersByTimeAsync(1);
    if (mode !== 'before') {
      expect(await Promise.race([page, Promise.resolve('pending')])).toBe('pending');
      links.knowsOutbound.mockReturnValue(true);
      for (const notify of [...progress]) notify(peer);
    }
    if (mode === 'unsent') {
      target.isLinkReady.mockReturnValue(false);
      rejectLink(new DeviceLinkError('LINK_NOT_OPEN', 'not written'));
    }
    await vi.advanceTimersByTimeAsync(1);
    expect(await Promise.race([page, Promise.resolve('pending')])).toBe(lost);
    expect(target.invoke).toHaveBeenCalledTimes(mode === 'unsent' ? 1 : 0);
    expect(progress.size).toBe(0);
    expect(targetProgress.size).toBe(1);
  } finally { vi.useRealTimers(); }
});

it.each(['controller', 'offline', 'deadline', 'abort'] as const)('does not exhaust page retries while both paths are offline (%s)', async mode => {
  vi.useFakeTimers();
  try {
    const { target, links, router, progress } = setup();
    const abort = new AbortController();
    const lost = new DeviceLinkError('PEER_RESET', 'session lost');
    let disconnect!: () => void;
    links.invoke.mockImplementationOnce(() => new Promise((_resolve, reject) => { disconnect = () => reject(lost); }));
    target.invoke.mockRejectedValueOnce(new DeviceLinkError('DEVICE_OFFLINE', 'waiting for peer'));
    const page = router.invoke(peer, latest, mode === 'deadline' ? 500 : 30_000, { cancelWhileQueued: abort.signal }).catch(error => error);
    links.knowsOutbound.mockReturnValue(mode === 'controller');
    links.sessionStreamId.mockReturnValue('');
    disconnect();
    await vi.advanceTimersByTimeAsync(499);
    expect(await Promise.race([page, Promise.resolve('pending')])).toBe('pending');
    if (mode === 'controller') {
      links.sessionStreamId.mockReturnValue('online');
      for (const notify of [...progress]) notify(peer);
    }
    if (mode === 'abort') abort.abort();
    await vi.advanceTimersByTimeAsync(mode === 'offline' ? 1001 : 1);
    const settled = await Promise.race([page, Promise.resolve('pending')]);
    if (mode === 'abort') expect(settled).toMatchObject({ name: 'AbortError' });
    else expect(settled).toBe(lost);
    expect(links.invoke).toHaveBeenCalledOnce();
    expect(target.invoke).toHaveBeenCalledTimes(mode === 'controller' ? 0 : 1);
    expect(progress.size).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  } finally { vi.useRealTimers(); }
});

it.each(['ready', 'lost', 'late'] as const)('bounds the wait for an original link after session replacement (%s)', async mode => {
  vi.useFakeTimers();
  try {
    const { router, target, links, progress } = setup();
    target.isLinkReady.mockReturnValue(false);
    target.needsLinkRecovery.mockReturnValue(true);
    const lost = new DeviceLinkError('PEER_RESET', 'session disconnected');
    links.invoke.mockRejectedValueOnce(lost);
    const page = router.invoke(peer, latest, 30_000).catch(error => error);
    await vi.advanceTimersByTimeAsync(100);
    links.sessionStreamId.mockReturnValue('');
    for (const notify of [...progress]) notify(peer);
    await vi.advanceTimersByTimeAsync(mode === 'late' ? 2000 : 400);
    expect(await Promise.race([page, Promise.resolve('pending')])).toBe('pending');
    links.sessionStreamId.mockReturnValue('replacement');
    for (const notify of [...progress]) notify(peer);
    if (mode !== 'late') {
      await vi.advanceTimersByTimeAsync(999);
      expect(await Promise.race([page, Promise.resolve('pending')])).toBe('pending');
      if (mode === 'ready') {
        target.isLinkReady.mockReturnValue(true);
        target.needsLinkRecovery.mockReturnValue(false);
      }
    }
    await vi.advanceTimersByTimeAsync(1);
    const result = await Promise.race([page, Promise.resolve('pending')]);
    if (mode === 'ready') expect(result).toMatchObject({ result: 'original' });
    else expect(result).toBe(lost);
    expect(target.invoke).toHaveBeenCalledTimes(mode === 'ready' ? 1 : 0);
    expect(links.invoke).toHaveBeenCalledOnce();
    expect(router.canReadFocusedHistory?.(peer, 'current')).toBe(mode !== 'ready');
    expect(progress.size).toBe(0);
  } finally { vi.useRealTimers(); }
});

it.each(['finished', 'stalled', 'deadline'] as const)('uses only the current result progress to postpone a duplicate page (%s)', async mode => {
  vi.useFakeTimers();
  try {
    const { router, target, links, progress } = setup();
    let finish!: () => void;
    links.invoke.mockImplementationOnce(async () => {
      await new Promise<void>(resolve => { finish = resolve; });
      return { ok: true, result: 'complete' };
    });
    const page = router.invoke(peer, latest, 3000).catch(error => error);
    for (let i = 0; i < 3; i++) {
      await vi.advanceTimersByTimeAsync(750);
      links.invoke.mock.calls[0]?.[3]?.onResultProgress?.();
      expect(target.invoke).not.toHaveBeenCalled();
      if (mode === 'stalled' && i === 1) break;
    }
    if (mode === 'finished') finish();
    if (mode === 'stalled') {
      await vi.advanceTimersByTimeAsync(999);
      for (const notify of [...progress]) notify(peer);
      expect(target.invoke).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(target.invoke.mock.calls[0]?.[2]).toBe(500);
    }
    await vi.advanceTimersByTimeAsync(3000);
    expect(await page).toMatchObject(mode === 'deadline' ? { code: 'INVOKE_TIMEOUT' } : { result: mode === 'finished' ? 'complete' : 'original' });
    expect(target.invoke).toHaveBeenCalledTimes(mode === 'stalled' ? 1 : 0);
    expect(progress.size).toBe(0);
  } finally { vi.useRealTimers(); }
});

it.each(['silent', 'retryable', 'rejected'] as const)('uses the recovered link once when the session is %s', async mode => {
  vi.useFakeTimers();
  try {
    const { router, target, links, targetProgress } = setup();
    target.isLinkReady.mockReturnValue(false);
    target.needsLinkRecovery.mockReturnValue(true);
    const written = vi.fn();
    links.invoke.mockImplementationOnce(async (_peer, _payload, _timeout, options) => {
      options?.onRequestWritten?.();
      if (mode === 'retryable') return { ok: false, error: { code: 'LINK_NOT_OPEN', message: 'retry' } };
      if (mode === 'rejected') throw new DeviceLinkError('NOT_CONNECTED', 'offline');
      return new Promise(() => {});
    });
    target.invoke.mockImplementationOnce(async (_peer, _payload, _timeout, options) => {
      options?.preSend?.();
      options?.beforeDispatch?.();
      options?.onRequestWritten?.();
      return { ok: true, result: 'recovered' };
    });
    const result = router.invoke(peer, latest, 5000, { onRequestWritten: written });
    const expected = expect(result).resolves.toMatchObject({ result: 'recovered' });
    const delay = mode === 'silent' ? 1500 : 50;
    await vi.advanceTimersByTimeAsync(delay);
    expect(target.invoke).not.toHaveBeenCalled();
    target.needsLinkRecovery.mockReturnValue(false);
    target.isLinkReady.mockReturnValue(true);
    for (const notify of [...targetProgress]) { notify('other'); notify(peer); notify(peer); }
    await vi.advanceTimersByTimeAsync(5000);
    await expected;
    expect(links.invoke).toHaveBeenCalledOnce();
    expect(target.invoke).toHaveBeenCalledOnce();
    expect(target.invoke.mock.calls[0]?.[2]).toBe(5000 - delay);
    expect(target.invoke.mock.calls[0]?.[3]).toMatchObject({ noResultCache: true, singleHistoryRead: true });
    expect(written).toHaveBeenCalledOnce();
    expect(targetProgress.size).toBe(1);
  } finally { vi.useRealTimers(); }
});

it.each(['original', 'session'] as const)('uses four peer round trips before a %s fallback, once per focus', async via => {
  vi.useFakeTimers();
  try {
    const { router, target, links } = setup();
    links.peerRttMs.mockReturnValue(1200);
    target.getReliableAckWaitMs.mockReturnValue(via === 'original' ? 5000 : 1200);
    const [first, fallback] = via === 'original' ? [links.invoke, target.invoke] : [target.invoke, links.invoke];
    first.mockImplementationOnce(() => new Promise(() => {}));
    const result = router.invoke(peer, latest, 6000);
    expect(first).toHaveBeenCalledOnce();
    target.getReliableAckWaitMs.mockReturnValue(5000);
    await vi.advanceTimersByTimeAsync(4799);
    expect(fallback).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await expect(result).resolves.toMatchObject({ ok: true });
    expect(fallback).toHaveBeenCalledOnce();
    target.getReliableAckWaitMs.mockReturnValue(0);
    target.invoke.mockImplementationOnce(async () => {
      await new Promise(resolve => setTimeout(resolve, 5100));
      return { ok: true, result: 'revalidated' };
    });
    const next = router.invoke(peer, latest, 6000);
    target.getReliableAckWaitMs.mockReturnValue(5000);
    await vi.advanceTimersByTimeAsync(5200);
    await expect(next).resolves.toMatchObject({ result: 'revalidated' });
    expect(links.invoke).toHaveBeenCalledOnce();
  } finally { vi.useRealTimers(); }
});

it.each(['cancel', 'close', 'refocus', 'connection', 'revoked', 'deadline'])('stops the link fallback on %s', async mode => {
  vi.useFakeTimers();
  try {
    const { router, target, links, routes } = setup();
    const abort = new AbortController();
    links.invoke.mockImplementationOnce(async () => {
      if (mode === 'revoked') throw new DeviceLinkError('ACCESS_REVOKED', 'revoked');
      return new Promise(() => {});
    });
    const result = router.invoke(peer, latest, mode === 'deadline' ? 800 : 5000, { cancelWhileQueued: abort.signal });
    const rejected = expect(result).rejects.toBeDefined();
    if (mode === 'cancel') abort.abort();
    if (mode === 'close') target.isOutboundExplicitlyClosed.mockReturnValue(true);
    if (mode === 'refocus') routes.historyFocusToken.mockReturnValue({});
    if (mode === 'connection') target.getConnectionEpoch.mockReturnValue(2);
    await vi.advanceTimersByTimeAsync(5000);
    await rejected;
    expect(target.invoke).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  } finally { vi.useRealTimers(); }
});

it('keeps a valid session response if the queued fallback loses its link before sending', async () => {
  vi.useFakeTimers();
  try {
    const { router, target, links } = setup();
    let answer!: () => void;
    links.invoke.mockImplementationOnce(async () => {
      await new Promise<void>(resolve => { answer = resolve; });
      return { ok: true, result: 'session' };
    });
    target.invoke.mockImplementationOnce(async (_peer, _payload, _timeout, options) => {
      target.getPeerLinkGeneration.mockReturnValue(2);
      options?.preSend?.();
      return { ok: true, result: 'wrong link' };
    });
    const result = expect(router.invoke(peer, latest, 5000)).resolves.toMatchObject({ result: 'session' });
    await vi.advanceTimersByTimeAsync(1100);
    expect(target.invoke).toHaveBeenCalledOnce();
    answer();
    await result;
  } finally { vi.useRealTimers(); }
});

it('keeps the session read when a retryable result arrives on the original link first', async () => {
  const { router, target, links, progress } = setup();
  links.sessionStreamId.mockReturnValue('');
  let fail!: () => void;
  let answer!: () => void;
  target.invoke.mockImplementationOnce(async (_peer, _payload, _timeout, options) => {
    options?.onRequestWritten?.();
    await new Promise<void>(resolve => { fail = resolve; });
    return { ok: false, error: { code: 'LINK_NOT_OPEN', message: 'offline' } };
  });
  links.invoke.mockImplementationOnce(async () => {
    await new Promise<void>(resolve => { answer = resolve; });
    return { ok: true, result: 'session' };
  });
  const result = router.invoke(peer, latest, 5000);
  links.sessionStreamId.mockReturnValue('fresh');
  for (const notify of progress) notify(peer);
  fail();
  await Promise.resolve();
  await Promise.resolve();
  answer();
  await expect(result).resolves.toMatchObject({ result: 'session' });
  expect(target.invoke).toHaveBeenCalledOnce();
  expect(links.invoke).toHaveBeenCalledOnce();
});

it('does not treat a local authorization guard as a retryable remote failure', async () => {
  const { router, target } = setup();
  const guard = vi.fn(() => { throw new DeviceLinkError('LINK_NOT_OPEN', 'superseded'); });
  await expect(router.invoke(peer, latest, 5000, { preSend: guard })).rejects.toMatchObject({ code: 'LINK_NOT_OPEN' });
  expect(guard).toHaveBeenCalledOnce();
  expect(target.invoke).not.toHaveBeenCalled();
});

it.each(['reopen', 'replaced', 'lost', 'transport', 'closed', 'refocus', 'revoked'] as const)(
  'checks the validity of the written link response independently of the session (%s)', async change => {
    vi.useFakeTimers();
    try {
      const { router, target, links, routes, targetProgress } = setup();
      let resolveLink!: () => void;
      let failSession!: (error: Error) => void;
      const write = vi.fn();
      links.invoke.mockImplementationOnce(async (_peer, _payload, _timeout, opts) => {
        opts?.onRequestWritten?.();
        return new Promise((_resolve, reject) => { failSession = reject; });
      });
      target.invoke.mockImplementationOnce(async (_peer, _payload, _timeout, opts) => {
        opts?.preSend?.();
        opts?.onRequestWritten?.();
        await new Promise<void>(resolve => { resolveLink = resolve; });
        return { ok: true, result: 'known page' };
      });
      const outcome = router.invoke(peer, latest, 5000, { onRequestWritten: write }).catch(e => e);
      await vi.advanceTimersByTimeAsync(1100);
      if (change === 'reopen') target.getPeerLinkGeneration.mockReturnValue(2);
      if (change === 'replaced' || change === 'lost' || change === 'transport') {
        if (change === 'transport') target.getConnectionEpoch.mockReturnValue(2);
        if (change === 'lost') links.knowsOutbound.mockReturnValue(true);
        links.sessionStreamId.mockReturnValue(change === 'replaced' ? 'next' : '');
        failSession(new DeviceLinkError('PEER_RESET', 'session lost'));
      }
      if (change === 'closed') target.isOutboundExplicitlyClosed.mockReturnValue(true);
      if (change === 'refocus') routes.historyFocusToken.mockReturnValue({});
      if (change === 'revoked') failSession(new DeviceLinkError('ACCESS_REVOKED', 'access revoked'));
      await vi.advanceTimersByTimeAsync(10);
      resolveLink();
      await vi.advanceTimersByTimeAsync(1);
      const expected = change === 'revoked' ? { code: 'ACCESS_REVOKED' }
        : change === 'transport' ? { code: 'PEER_RESET' }
        : change === 'closed' || change === 'refocus' ? { code: 'LINK_NOT_OPEN' }
        : { result: 'known page' };
      const result = await Promise.race([outcome, Promise.resolve('still waiting')]);
      expect(result).toMatchObject(expected);
      expect(write).toHaveBeenCalledOnce();
      expect(target.invoke).toHaveBeenCalledOnce();
      expect(targetProgress.size).toBe(1);
      expect(vi.getTimerCount()).toBe(0);
    } finally { vi.useRealTimers(); }
  },
);

it('admits a fallback again after a pre-write outage but never repeats a written page', async () => {
  vi.useFakeTimers();
  try {
    const { router, target, links, targetProgress } = setup();
    links.invoke.mockImplementationOnce(() => new Promise(() => {}));
    const write = vi.fn();
    target.invoke.mockImplementationOnce(async (_dst, _payload, _timeout, opts) => {
      target.isLinkReady.mockReturnValue(false);
      opts?.beforeDispatch?.();
      throw new Error('unexpected dispatch');
    }).mockImplementationOnce(async (_dst, _payload, _timeout, opts) => {
      opts?.beforeDispatch?.();
      opts?.onRequestWritten?.();
      return { ok: true, result: 'recovered' };
    });
    const outcome = router.invoke(peer, latest, 5000, { onRequestWritten: write }).catch(e => e);
    await vi.advanceTimersByTimeAsync(1100);
    expect(write).not.toHaveBeenCalled();
    target.getPeerLinkGeneration.mockReturnValue(2);
    target.isLinkReady.mockReturnValue(true);
    for (const callback of [...targetProgress]) { callback(peer); callback(peer); }
    await vi.advanceTimersByTimeAsync(3900);
    expect(await outcome).toMatchObject({ result: 'recovered' });
    expect(target.invoke).toHaveBeenCalledTimes(2);
    expect(target.invoke.mock.calls[1]?.[2]).toBe(3900);
    expect(write).toHaveBeenCalledOnce();
    expect(targetProgress.size).toBe(1);
  } finally { vi.useRealTimers(); }
});

it('keeps a written session supplement when only the original link reopens', async () => {
  vi.useFakeTimers();
  try {
    const { router, target, links } = setup();
    target.getReliableAckWaitMs.mockReturnValue(0);
    target.invoke.mockImplementationOnce(() => new Promise(() => {}));
    let answer!: () => void;
    links.invoke.mockImplementationOnce(async (_dst, _payload, _timeout, opts) => {
      opts?.onRequestWritten?.();
      await new Promise<void>(resolve => { answer = resolve; });
      return { ok: true, result: 'valid page' };
    });
    const outcome = router.invoke(peer, latest, 5000).catch(e => e);
    target.getReliableAckWaitMs.mockReturnValue(1100);
    await vi.advanceTimersByTimeAsync(1100);
    target.getPeerLinkGeneration.mockReturnValue(2);
    answer();
    await vi.advanceTimersByTimeAsync(4000);
    expect(await outcome).toMatchObject({ result: 'valid page' });
  } finally { vi.useRealTimers(); }
});

it.each(['progress', 'unacked', 'reconnected', 'stale'] as const)('checks for a stalled original when the first session arrives late (%s)', async mode => {
  vi.useFakeTimers();
  try {
    const { router, target, links, progress } = setup();
    target.getReliableAckWaitMs.mockReturnValue(0);
    target.getReliableSendQueueDepth.mockReturnValue(1);
    links.sessionStreamId.mockReturnValue('');
    let reply!: () => void;
    target.invoke.mockImplementationOnce(async (_dst, _payload, _timeout, options) => {
      options?.onRequestWritten?.();
      await new Promise<void>(resolve => { reply = resolve; });
      return { ok: true, result: 'streaming page' };
    });
    const result = router.invoke(peer, latest, 5000);
    await vi.advanceTimersByTimeAsync(300);
    if (mode === 'reconnected') target.getConnectionEpoch.mockReturnValue(2);
    if (mode === 'stale') target.getPeerLinkGeneration.mockReturnValue(2);
    links.sessionStreamId.mockReturnValue('first');
    for (const notify of progress) notify(peer);
    expect(links.invoke).toHaveBeenCalledTimes(mode === 'reconnected' ? 1 : 0);
    if (mode === 'unacked') target.getReliableAckWaitMs.mockReturnValue(1050);
    await vi.advanceTimersByTimeAsync(1800);
    reply();
    const shouldRescue = mode === 'reconnected' || mode === 'unacked';
    await expect(result).resolves.toMatchObject({ result: shouldRescue ? 'fresh' : 'streaming page' });
    expect(links.invoke).toHaveBeenCalledTimes(shouldRescue ? 1 : 0);
    expect(progress.size).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  } finally { vi.useRealTimers(); }
});

it('does not route a second latest read to a pending silent session during the same recovery', async () => {
  vi.useFakeTimers();
  try {
    const { router, target, links, targetProgress } = setup();
    target.needsLinkRecovery.mockReturnValue(true);
    target.isLinkReady.mockReturnValue(false);
    links.invoke.mockImplementationOnce(() => new Promise(() => {}));
    expect(router.canReadFocusedHistory?.(peer, 'current')).toBe(true);
    const pending = router.invoke(peer, latest, 5000);
    expect(router.canReadFocusedHistory?.(peer, 'current')).toBe(false);
    await vi.advanceTimersByTimeAsync(1500);
    target.isLinkReady.mockReturnValue(true);
    target.needsLinkRecovery.mockReturnValue(false);
    for (const notify of targetProgress) notify(peer);
    await expect(pending).resolves.toMatchObject({ result: 'original' });
    await expect(router.invoke(peer, latest, 5000)).resolves.toMatchObject({ result: 'original' });
    expect(links.invoke).toHaveBeenCalledOnce();
    expect(target.invoke).toHaveBeenCalledTimes(2);
  } finally { vi.useRealTimers(); }
});

it.each(['silent', 'lost', 'healthy', 'deadline', 'cancel', 'revoked'] as const)(
  'keeps the original deadline and link backup after yielding an unwritten history read (%s)', async mode => {
    vi.useFakeTimers();
    try {
      const { target, links, router, targetProgress, progress } = setup();
      target.getReliableAckWaitMs.mockReturnValue(20);
      const abort = new AbortController();
      const written = vi.fn();
      const budget = mode === 'deadline' ? 1200 : 5000;
      target.invoke.mockImplementationOnce(async (_peer, _payload, _timeout, options) => {
        await new Promise(resolve => setTimeout(resolve, 400));
        if (options?.canRerouteBeforeWrite?.()) throw new DeviceLinkUnsentInvokeError();
        throw new Error('unexpected original dispatch');
      }).mockImplementationOnce(async (_peer, _payload, _timeout, options) => {
        options?.preSend?.();
        options?.beforeDispatch?.();
        options?.onRequestWritten?.();
        return { ok: true, result: 'backup' };
      });
      links.invoke.mockImplementationOnce(async (_peer, _payload, _timeout, options) => {
        options?.beforeDispatch?.();
        options?.onRequestWritten?.();
        if (mode === 'lost') throw new DeviceLinkError('PEER_RESET', 'session closed');
        if (mode === 'revoked') throw new DeviceLinkError('ACCESS_REVOKED', 'revoked');
        if (mode === 'healthy') return { ok: true, result: 'fast' };
        return new Promise(() => {});
      });
      const outcome = router.invoke(peer, latest, budget, { cancelWhileQueued: abort.signal, onRequestWritten: written }).catch(e => e);
      await vi.advanceTimersByTimeAsync(550);
      if (mode === 'cancel') abort.abort();
      await vi.advanceTimersByTimeAsync(budget - 550);
      const expected = mode === 'deadline' ? { code: 'INVOKE_TIMEOUT' } : mode === 'revoked' ? { code: 'ACCESS_REVOKED' }
        : mode === 'cancel' ? { name: 'AbortError' } : { result: mode === 'healthy' ? 'fast' : 'backup' };
      expect(await Promise.race([outcome, Promise.resolve('pending')])).toMatchObject(expected);
      expect(links.invoke).toHaveBeenCalledOnce();
      expect(links.invoke.mock.calls[0]?.[2]).toBe(budget - 400);
      expect(written).toHaveBeenCalledOnce();
      expect(target.invoke).toHaveBeenCalledTimes(mode === 'silent' || mode === 'lost' ? 2 : 1);
      if (mode === 'silent') expect(target.invoke.mock.calls[1]?.[2]).toBe(3600);
      expect(targetProgress.size).toBe(1);
      expect(progress.size).toBe(0);
      expect(vi.getTimerCount()).toBe(0);
    } finally { vi.useRealTimers(); }
  },
);

it.each(['cancel', 'session', 'refused', 'written'] as const)('charges the link backup only if it was written before %s', async mode => {
  vi.useFakeTimers();
  try {
    const { router, target, links } = setup();
    const abort = new AbortController();
    let answer!: () => void;
    let dispatch!: () => void;
    links.invoke.mockImplementationOnce(async () => {
      await new Promise<void>(resolve => { answer = resolve; });
      return { ok: true, result: 'session' };
    });
    target.invoke.mockImplementationOnce(async (_dst, _payload, _timeout, options) => {
      if (mode === 'refused') throw new DeviceLinkUnsentInvokeError();
      if (mode !== 'written') await new Promise<void>(resolve => { dispatch = resolve; });
      options?.preSend?.();
      options?.onRequestWritten?.();
      return new Promise(() => {});
    });
    const outcome = router.invoke(peer, latest, 5000, { cancelWhileQueued: abort.signal }).catch(e => e);
    await vi.advanceTimersByTimeAsync(1100);
    expect(target.invoke).toHaveBeenCalledOnce();
    if (mode === 'cancel') abort.abort(); else answer();
    expect(await outcome).toMatchObject(mode === 'cancel' ? { name: 'AbortError' } : { result: 'session' });
    dispatch?.();
    await vi.advanceTimersByTimeAsync(1);
    expect(router.canReadFocusedHistory?.(peer, 'current')).toBe(mode !== 'written');
    expect(vi.getTimerCount()).toBe(0);
  } finally { vi.useRealTimers(); }
});

it.each(['page', 'stalled', 'reset'] as const)('gives an in-progress page time to finish when the session changes (%s)', async mode => {
  vi.useFakeTimers();
  try {
    const { target, links, progress, router } = setup();
    target.getReliableAckWaitMs.mockReturnValue(0);
    let respond!: () => void;
    target.invoke.mockImplementationOnce(async (_dst, _payload, _timeout, options) => {
      options?.onRequestWritten?.();
      await new Promise<void>(resolve => { respond = resolve; });
      return { ok: true, result: 'original' };
    });
    const result = router.invoke(peer, latest, 5000);
    await vi.advanceTimersByTimeAsync(1200);
    links.sessionStreamId.mockReturnValue('new');
    if (mode === 'reset') target.getConnectionEpoch.mockReturnValue(2);
    for (const notify of progress) notify(peer);
    expect(links.invoke).toHaveBeenCalledTimes(mode === 'reset' ? 1 : 0);
    await vi.advanceTimersByTimeAsync(1400);
    if (mode !== 'reset') expect(links.invoke).not.toHaveBeenCalled();
    if (mode === 'page') respond();
    await vi.advanceTimersByTimeAsync(100);
    await expect(result).resolves.toMatchObject({ result: mode === 'page' ? 'original' : 'fresh' });
    if (mode === 'stalled') expect(links.invoke.mock.calls[0]?.[2]).toBe(2300);
    expect(links.invoke).toHaveBeenCalledTimes(mode === 'page' ? 0 : 1);
    expect(vi.getTimerCount()).toBe(0);
  } finally { vi.useRealTimers(); }
});

it.each(['replace', 'later', 'cancel', 'winner', 'dispatched', 'refocus'] as const)(
  'protects the single session supplement while waiting for admission (%s)', async mode => {
    vi.useFakeTimers();
    try {
      const { target, links, progress, routes, router } = setup();
      const abort = new AbortController();
      const written = vi.fn();
      let finish!: () => void;
      let interrupt!: () => void;
      target.getReliableAckWaitMs.mockReturnValue(0);
      target.invoke.mockImplementationOnce(async (_dst, _payload, _timeout, options) => {
        options?.onRequestWritten?.();
        await new Promise<void>(resolve => { finish = resolve; });
        return { ok: true, result: 'original' };
      });
      links.invoke.mockImplementationOnce(async (_dst, _payload, _timeout, options) => {
        options?.preSend?.();
        if (mode === 'dispatched') options?.beforeDispatch?.();
        return new Promise((_resolve, reject) => {
          interrupt = () => reject(new DeviceLinkError('PEER_RESET', 'changed while waiting'));
          options?.cancelWhileQueued?.addEventListener('abort', () => reject(options.cancelWhileQueued?.reason), { once: true });
        });
      });
      const outcome = router.invoke(peer, latest, 5000, { cancelWhileQueued: abort.signal, onRequestWritten: written }).catch(e => e);
      target.getReliableAckWaitMs.mockReturnValue(1100);
      await vi.advanceTimersByTimeAsync(1100);
      expect(links.invoke).toHaveBeenCalledOnce();
      const notify = () => { for (const cb of [...progress]) cb(peer); };
      if (mode === 'cancel') abort.abort();
      else if (mode === 'winner') finish();
      else {
        if (mode === 'refocus') routes.historyFocusToken.mockReturnValue({});
        links.sessionStreamId.mockReturnValue(mode === 'later' ? '' : 'next');
        notify();
        if (mode !== 'replace') interrupt();
        await vi.advanceTimersByTimeAsync(300);
        if (mode === 'later') { links.sessionStreamId.mockReturnValue('next'); notify(); }
        if (mode === 'dispatched' || mode === 'refocus') finish();
      }
      await vi.advanceTimersByTimeAsync(10);
      const rescued = mode === 'replace' || mode === 'later';
      expect(await Promise.race([outcome, Promise.resolve('pending')])).toMatchObject(
        mode === 'cancel' ? { name: 'AbortError' } : { result: rescued ? 'fresh' : 'original' });
      expect(links.invoke).toHaveBeenCalledTimes(rescued ? 2 : 1);
      expect(written).toHaveBeenCalledOnce();
      if (mode !== 'refocus') expect(router.canReadFocusedHistory?.(peer, 'current')).toBe(mode === 'cancel' || mode === 'winner');
      expect(progress.size).toBe(0);
      expect(vi.getTimerCount()).toBe(0);
    } finally { vi.useRealTimers(); }
  },
);

it.each(['stream', 'reopened', 'permission'] as const)('preserves an independent page while the primary session is queued (%s)', async mode => {
  vi.useFakeTimers();
  try {
    const { target, links, router } = setup();
    let allowSession!: () => void;
    let allowBackup!: () => void;
    let permitted = true;
    const beforeDispatch = () => { if (!permitted) throw new DeviceLinkError('ACCESS_REVOKED', 'revoked'); };
    links.invoke.mockImplementationOnce(async (_dst, _payload, _timeout, options) => {
      await new Promise<void>(resolve => { allowSession = resolve; });
      options?.beforeDispatch?.();
      return { ok: true, result: 'stale' };
    });
    target.invoke.mockImplementationOnce(async (_dst, _payload, _timeout, options) => {
      options?.beforeDispatch?.();
      options?.onRequestWritten?.();
      await new Promise<void>(resolve => { allowBackup = resolve; });
      return { ok: true, result: 'valid independent page' };
    });
    const outcome = router.invoke(peer, latest, 5000, { beforeDispatch }).catch(e => e);
    await vi.advanceTimersByTimeAsync(1100);
    if (mode === 'permission') permitted = false;
    if (mode === 'stream') links.sessionStreamId.mockReturnValue('new');
    if (mode === 'reopened') target.getPeerLinkGeneration.mockReturnValue(2);
    allowSession();
    await vi.advanceTimersByTimeAsync(10);
    allowBackup();
    await vi.advanceTimersByTimeAsync(1);
    expect(await outcome).toMatchObject(mode === 'permission' ? { code: 'ACCESS_REVOKED' } : { result: 'valid independent page' });
    expect(target.invoke).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  } finally { vi.useRealTimers(); }
});

it.each(['late accept', 'silent', 'closed', 'permission', 'lost', 'short deadline', 'resume', 'resume closed', 'resume lost', 'slow accept', 'slow silent', 'moderate'] as const)(
  'gives a pending mobile link acceptance a bounded chance before handing off (%s)', async mode => {
    vi.useFakeTimers();
    try {
      const { target, links, routes, router, progress, targetProgress } = setup();
      let available = false;
      const listeners = new Set<() => void>();
      Object.assign(routes, { onForeground: (check: () => void) => { listeners.add(check); return () => listeners.delete(check); } });
      const accepted = { appVersion: 'original', allowlistHash: 'test' };
      const onSession = vi.fn(async () => ({ ...accepted, appVersion: 'session' }));
      Object.assign(links, {
        available: () => available, involves: () => false, noteDeviceLinkLink: vi.fn(), openLink: onSession,
      });
      target.isLinkReady.mockReturnValue(false);
      target.needsLinkRecovery.mockReturnValue(true);
      target.getReliableSendQueueDepth.mockReturnValue(1);
      let answer!: () => void;
      const handoff = vi.fn();
      const open = vi.fn<DeviceLinkClient['openLink']>(async (_dst, _payload, timeout, options) => {
        const start = performance.now();
        let cleanup: (() => void) | undefined;
        try {
          return await new Promise<typeof accepted>(resolve => {
            answer = () => resolve(accepted);
            cleanup = options?.watchRecovery?.(resume => {
              if (handoff.mock.calls.length) return;
              handoff();
              resolve(resume((timeout ?? 5000) - (performance.now() - start)));
            });
          });
        } finally { cleanup?.(); }
      });
      Object.assign(target, { connectionFor: () => target, openLink: open });
      if (mode.startsWith('slow')) links.peerRttMs.mockReturnValue(1000);
      if (mode === 'moderate') links.peerRttMs.mockReturnValue(90);
      const outcome = router.openLink(peer, {}, mode === 'short deadline' ? 400 : 5000);
      target.hasPendingRequestsTo.mockReturnValue(false);
      target.getReliableSendQueueDepth.mockReturnValue(0);
      available = true;
      const signal = () => { for (const cb of [...progress]) cb(peer); };
      signal();
      await vi.advanceTimersByTimeAsync(80);
      signal();
      expect(handoff).not.toHaveBeenCalled();
      if (mode === 'late accept') answer();
      if (mode === 'closed') target.isOutboundExplicitlyClosed.mockReturnValue(true);
      if (mode === 'permission' || mode.startsWith('resume')) routes.canRecoverPendingOpen.mockReturnValue(false);
      if (mode === 'lost') available = false;
      await vi.advanceTimersByTimeAsync(180);
      if (mode.startsWith('resume')) {
        await vi.advanceTimersByTimeAsync(500);
        expect(handoff).not.toHaveBeenCalled();
        routes.canRecoverPendingOpen.mockReturnValue(true);
        if (mode === 'resume closed') target.isOutboundExplicitlyClosed.mockReturnValue(true);
        if (mode === 'resume lost') available = false;
        for (const notify of listeners) notify();
        expect(handoff).toHaveBeenCalledTimes(mode === 'resume' ? 1 : 0);
      }
      if (mode.startsWith('slow') || mode === 'moderate') {
        await vi.advanceTimersByTimeAsync(mode === 'moderate' ? 99 : 239);
        expect(handoff).not.toHaveBeenCalled();
        if (mode !== 'slow accept') await vi.advanceTimersByTimeAsync(1);
      }
      const switches = mode === 'silent' || mode === 'short deadline' || mode === 'resume' || mode === 'slow silent' || mode === 'moderate';
      if (!switches) answer();
      await expect(outcome).resolves.toMatchObject({ appVersion: switches ? 'session' : 'original' });
      expect(handoff).toHaveBeenCalledTimes(switches ? 1 : 0);
      expect(onSession).toHaveBeenCalledTimes(switches ? 1 : 0);
      expect(listeners.size).toBe(0);
      expect(open).toHaveBeenCalledOnce();
      expect(progress.size).toBe(0);
      expect(vi.getTimerCount()).toBe(0);
      expect(targetProgress.size).toBe(1);
    } finally { vi.useRealTimers(); }
  },
);

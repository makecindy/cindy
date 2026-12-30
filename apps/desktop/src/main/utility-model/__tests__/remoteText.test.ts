import { afterEach, expect, it, vi } from 'vitest';
import { probeRemoteText, requestRemoteText } from '../remoteText';

const { invoke, owner } = vi.hoisted(() => ({ invoke: vi.fn(), owner: vi.fn(() => 'a') }));
const log = vi.hoisted(() => ({ warn: vi.fn(), info: vi.fn() }));
vi.mock('../../logger.js', () => ({ createLogger: () => log }));
const link = vi.hoisted(() => ({ epoch: 0, direct: vi.fn() }));
vi.mock('../../device-link/index.js', () => ({
  remoteBackgroundInvoke: invoke,
  remoteInvoke: (...args: unknown[]) => { link.direct(...args); return invoke(...args); },
  captureRemoteControlTargetAccess: () => {
    const epoch = link.epoch;
    return () => { if (epoch !== link.epoch) throw new Error('closed'); };
  },
}));
vi.mock('../../appSessionState.js', () => ({ activeOwnerScopeKey: owner, isAppSessionBoundaryPending: () => false }));

const caps = { version: 1, maxRuns: 16, uploadChunkBytes: 1024, maxPayloadBytes: 8192 };
const options = { agentDeviceId: 'other', providerId: 'local', model: 'sample', agentKind: 'pi', maxTokens: 256 } as const;
const ok = (result: unknown) => ({ ok: true, result });
const requests = () => invoke.mock.calls.map(call => call[2][0]);

afterEach(() => {
  vi.useRealTimers();
  invoke.mockReset();
  link.direct.mockClear();
  log.warn.mockClear();
  log.info.mockClear();
  owner.mockReturnValue('a');
});

it('does not send prompt to old peers or shared routes', async () => {
  invoke.mockResolvedValue(ok(caps));
  await expect(requestRemoteText('hello', options)).rejects.toThrow('REMOTE_TEXT_UNSUPPORTED');
  await expect(probeRemoteText('share:other')).rejects.toThrow('REMOTE_TEXT_UNSUPPORTED');
  expect(requests()).toEqual([{ op: 'caps' }]);
});

it('bounds offline and stalled probes', async () => {
  invoke.mockRejectedValueOnce(new Error('offline'));
  await expect(probeRemoteText('other')).rejects.toThrow('REMOTE_TEXT_UNAVAILABLE');
  vi.useFakeTimers();
  invoke.mockReturnValue(new Promise(() => {}));
  const check = expect(probeRemoteText('other', { timeoutMs: 50 })).rejects.toThrow('REMOTE_TEXT_TIMEOUT');
  await vi.advanceTimersByTimeAsync(50);
  await check;
  expect(log.warn).not.toHaveBeenCalled();
});

it('forwards only generation inputs and streams accumulated text before release', async () => {
  const onText = vi.fn();
  invoke.mockResolvedValueOnce(ok({ ...caps, text: true })).mockResolvedValueOnce(ok({ accepted: true }))
    .mockResolvedValueOnce(ok({ text: '好', done: false })).mockResolvedValueOnce(ok({ text: '呀', done: true }))
    .mockResolvedValueOnce(ok({ released: true }));
  const input = { ...options, onText, extra: 'private' };
  await expect(requestRemoteText('hello', input)).resolves.toBe('好呀');
  expect(onText.mock.calls).toEqual([['好'], ['好呀']]);
  const id = requests()[1].requestId;
  expect(link.direct).toHaveBeenCalledOnce();
  expect(link.direct.mock.calls[0][2][0].action).toBe('release');
  const { preSend } = link.direct.mock.calls[0][3];
  expect(preSend).not.toThrow();
  link.epoch++;
  expect(preSend).toThrow('closed');
  expect(requests()).toEqual([
    { op: 'caps' },
    { op: 'text', action: 'start', requestId: id, prompt: 'hello', providerId: 'local', model: 'sample', agentKind: 'pi', maxTokens: 256 },
    { op: 'text', action: 'read', requestId: id, offset: 0 },
    { op: 'text', action: 'read', requestId: id, offset: 1 },
    { op: 'text', action: 'release', requestId: id },
  ]);
});

it('releases a request even when the read never settles', async () => {
  const abort = new AbortController();
  invoke.mockResolvedValueOnce(ok({ ...caps, text: true })).mockResolvedValueOnce(ok({ accepted: true }))
    .mockImplementationOnce(() => {
      abort.abort();
      return new Promise(() => {});
    }).mockResolvedValueOnce(ok({ released: true }));
  await expect(requestRemoteText('hello', { ...options, signal: abort.signal })).rejects.toMatchObject({ name: 'AbortError' });
  expect(requests().at(-1)).toMatchObject({ action: 'release', requestId: requests()[1].requestId });
});

it('does not send after an owner change during route validation', async () => {
  invoke.mockResolvedValue(ok({ ...caps, text: true }));
  await expect(requestRemoteText('hello', {
    ...options, beforeDispatch: async () => { owner.mockReturnValue('b'); return true; },
  })).rejects.toThrow('REMOTE_TEXT_UNAVAILABLE');
  expect(requests()).toEqual([{ op: 'caps' }]);
});

it.each([
  ['start', Object.assign(new Error('private detail'), { code: 'ACCESS_REVOKED' }), 'ACCESS_REVOKED'],
  ['read', new Error('[DEVICE_LINK_CONTROL_DISABLED] private detail'), 'DEVICE_LINK_CONTROL_DISABLED'],
  ['read', Object.assign(new Error('private detail'), { code: 'untrusted value' }), 'REMOTE_TEXT_UNAVAILABLE'],
] as const)('sanitizes and throttles %s failures until recovery (case %#)', async (stage, error, code) => {
  let revoked = true;
  invoke.mockImplementation(async (_device, _channel, [request]) => {
    if (request.op === 'caps') return ok({ ...caps, text: true });
    if (request.action === stage && revoked) throw error;
    if (request.action === 'start') return ok({ accepted: true });
    if (request.action === 'read') return ok({ text: 'answer', done: true });
    return ok({ released: true });
  });
  for (let i = 0; i < 2; i++) {
    await expect(requestRemoteText('private prompt', options)).rejects.toThrow(/^REMOTE_TEXT_UNAVAILABLE$/);
  }
  expect(log.warn).toHaveBeenCalledExactlyOnceWith('remote text invocation failed', { stage, code });
  revoked = false;
  expect(await requestRemoteText('hello', options)).toBe('answer');
  expect(log.info).toHaveBeenCalledWith('remote text invocation recovered', { stage });
  revoked = true;
  await expect(requestRemoteText('hello', options)).rejects.toThrow('REMOTE_TEXT_UNAVAILABLE');
  expect(log.warn).toHaveBeenCalledTimes(2);
  revoked = false;
  await requestRemoteText('hello', options);
});

it('keeps cancellation and its best-effort release quiet', async () => {
  const abort = new AbortController();
  invoke.mockResolvedValueOnce(ok({ ...caps, text: true }))
    .mockImplementationOnce(async () => {
      abort.abort();
      throw new Error('late failure');
    }).mockRejectedValueOnce(new Error('release failed'));
  await expect(requestRemoteText('hello', { ...options, signal: abort.signal })).rejects.toMatchObject({ name: 'AbortError' });
  expect(requests().at(-1)).toMatchObject({ action: 'release' });
  expect(log.warn).not.toHaveBeenCalled();
});

it('never reopens a link closed while reading remote text', async () => {
  const openRemoteLink = vi.fn();
  const abort = new AbortController();
  invoke.mockResolvedValueOnce(ok({ ...caps, text: true }))
    .mockResolvedValueOnce(ok({ accepted: true }))
    .mockImplementationOnce(() => {
      link.epoch++;
      abort.abort();
      return new Promise(() => {});
    }).mockImplementationOnce(async () => { openRemoteLink(); return ok({ released: true }); });
  await expect(requestRemoteText('hello', { ...options, signal: abort.signal })).rejects.toMatchObject({ name: 'AbortError' });
  expect(openRemoteLink).not.toHaveBeenCalled();
  expect(link.direct).not.toHaveBeenCalled();
  expect(requests()).toHaveLength(3);
});

it('does not reconnect when the link closes between text polls', async () => {
  const openRemoteLink = vi.fn();
  invoke.mockResolvedValueOnce(ok({ ...caps, text: true }))
    .mockResolvedValueOnce(ok({ accepted: true }))
    .mockImplementationOnce(() => {
      setImmediate(() => { link.epoch++; });
      return ok({ text: '', done: false });
    }).mockImplementationOnce(() => { openRemoteLink(); return ok({ text: 'late', done: true }); });
  await expect(requestRemoteText('hello', options)).rejects.toThrow('closed');
  expect(openRemoteLink).not.toHaveBeenCalled();
  expect(link.direct, 'leave the job to expire on the host instead of sending release').not.toHaveBeenCalled();
  expect(requests().map(request => request.action)).toEqual([undefined, 'start', 'read']);
});

it.each(['preSend', 'reply'])('stops a stale read at %s without releasing on another link', async stage => {
  const onText = vi.fn();
  const sent = vi.fn();
  invoke.mockResolvedValueOnce(ok({ ...caps, text: true }))
    .mockResolvedValueOnce(ok({ accepted: true }))
    .mockImplementationOnce((_device, _channel, _args, { preSend }) => {
      if (stage === 'preSend') link.epoch++;
      preSend();
      sent();
      if (stage === 'reply') link.epoch++;
      return ok({ text: 'late', done: true });
    });
  await expect(requestRemoteText('hello', { ...options, onText })).rejects.toThrow('closed');
  expect(sent).toHaveBeenCalledTimes(stage === 'reply' ? 1 : 0);
  expect(onText).not.toHaveBeenCalled();
  expect(link.direct).not.toHaveBeenCalled();
});

it('does not reopen or send start when the link closes during beforeDispatch', async () => {
  const openRemoteLink = vi.fn();
  const receiveStart = vi.fn();
  const beforeDispatch = vi.fn(() => new Promise<boolean>(resolve => {
    setImmediate(() => { link.epoch++; resolve(true); });
  }));
  invoke.mockImplementation(async (_device, _channel, [request], { preSend }) => {
    if (request.op === 'caps') return ok({ ...caps, text: true });
    preSend();
    if (request.action === 'start') {
      openRemoteLink();
      receiveStart(request);
      return ok({ accepted: true });
    }
    return ok({ text: 'late', done: true });
  });
  await expect(requestRemoteText('hello', { ...options, beforeDispatch })).rejects.toThrow('closed');
  expect(beforeDispatch).toHaveBeenCalledOnce();
  expect(openRemoteLink).not.toHaveBeenCalled();
  expect(receiveStart).not.toHaveBeenCalled();
  expect(requests()).toEqual([{ op: 'caps' }]);
});

it.each(['caps', 'start', 'release'])('guards %s while queued and after a close', async stage => {
  const sent = vi.fn();
  invoke.mockImplementation(async (_device, _channel, [request], { preSend }) => {
    const action = request.action ?? request.op;
    if (action === stage) {
      link.epoch++;
      preSend();
      sent();
    }
    if (action === 'caps') return ok({ ...caps, text: true });
    if (action === 'start') return ok({ accepted: true });
    return ok({ text: 'answer', done: true });
  });
  const result = requestRemoteText('hello', options);
  if (stage === 'release') await expect(result).resolves.toBe('answer');
  else await expect(result).rejects.toThrow('closed');
  expect(sent).not.toHaveBeenCalled();
  expect(requests().at(-1)).toMatchObject(stage === 'caps' ? { op: 'caps' } : { action: stage });
});

it.each(['caps', 'start'])('rejects a late %s reply without continuing on another link', async stage => {
  const beforeDispatch = vi.fn(async () => true);
  invoke.mockImplementation(async (_device, _channel, [request]) => {
    if ((request.action ?? request.op) === stage) link.epoch++;
    if (request.op === 'caps') return ok({ ...caps, text: true });
    if (request.action === 'start') return ok({ accepted: true });
    return ok({ text: 'late', done: true });
  });
  await expect(requestRemoteText('hello', { ...options, beforeDispatch })).rejects.toThrow('closed');
  expect(beforeDispatch).toHaveBeenCalledTimes(stage === 'caps' ? 0 : 1);
  expect(requests()).toHaveLength(stage === 'caps' ? 1 : 2);
  expect(link.direct).not.toHaveBeenCalled();
});

it('ignores a closed link during release after the final response', async () => {
  invoke.mockResolvedValueOnce(ok({ ...caps, text: true }))
    .mockResolvedValueOnce(ok({ accepted: true }))
    .mockResolvedValueOnce(ok({ text: 'answer', done: true }))
    .mockImplementationOnce(async () => { link.epoch++; return ok({ released: true }); });
  await expect(requestRemoteText('hello', options)).resolves.toBe('answer');
  expect(link.direct).toHaveBeenCalledOnce();
  expect(requests()).toHaveLength(4);
});

it('rejects a standalone probe completed after a close', async () => {
  invoke.mockImplementationOnce(async () => { link.epoch++; return ok({ ...caps, text: true }); });
  await expect(probeRemoteText('other')).rejects.toThrow('closed');
  expect(requests()).toEqual([{ op: 'caps' }]);
});

it('keeps the delivered result without reopening for cleanup when onText closes the link', async () => {
  invoke.mockResolvedValueOnce(ok({ ...caps, text: true }))
    .mockResolvedValueOnce(ok({ accepted: true }))
    .mockResolvedValueOnce(ok({ text: 'answer', done: true }));
  const onText = vi.fn(() => { link.epoch++; });
  await expect(requestRemoteText('hello', { ...options, onText })).resolves.toBe('answer');
  expect(onText).toHaveBeenCalledExactlyOnceWith('answer');
  expect(requests().map(request => request.action)).toEqual([undefined, 'start', 'read']);
  expect(link.direct).not.toHaveBeenCalled();
});

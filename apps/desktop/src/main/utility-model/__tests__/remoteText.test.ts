import { afterEach, expect, it, vi } from 'vitest';
import { probeRemoteText, requestRemoteText } from '../remoteText';

const { invoke, owner } = vi.hoisted(() => ({ invoke: vi.fn(), owner: vi.fn(() => 'a') }));
vi.mock('../../device-link/index.js', () => ({ remoteBackgroundInvoke: invoke }));
vi.mock('../../appSessionState.js', () => ({ activeOwnerScopeKey: owner, isAppSessionBoundaryPending: () => false }));

const caps = { version: 1, maxRuns: 16, uploadChunkBytes: 1024, maxPayloadBytes: 8192 };
const options = { agentDeviceId: 'other', providerId: 'local', model: 'sample', agentKind: 'pi', maxTokens: 256 } as const;
const ok = (result: unknown) => ({ ok: true, result });
const requests = () => invoke.mock.calls.map(call => call[2][0]);

afterEach(() => {
  vi.useRealTimers();
  invoke.mockReset();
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

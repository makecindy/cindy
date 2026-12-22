import { beforeEach, expect, it, vi } from 'vitest';
import { invokeModel } from '../model.js';

const { request, auth } = vi.hoisted(() => ({ request: vi.fn(), auth: { ownerGeneration: 1 } }));
vi.mock('../../authManager.js', () => ({ getAuthState: () => auth }));
vi.mock('../../utility-model/oneShotCandidates.js', () => ({ requestExplicitUtilityText: request }));

const route = { providerId: 'local-one', agentKind: 'pi', model: 'vision' } as const;
const frame = Buffer.from('89504e470d0a1a0a', 'hex');
beforeEach(() => {
  auth.ownerGeneration = 1;
  request.mockReset();
});

it('binds each call to its own provider without sharing images between the two roles', async () => {
  const other = { providerId: 'two', agentKind: 'codex', model: 'plan' } as const;
  request.mockImplementation(async (text, options) => {
    const expected = text === 'see' ? route : other;
    expect(await options.beforeDispatch(expected)).toBe(true);
    expect(await options.beforeDispatch(text === 'see' ? other : route)).toBe(false);
    return { ok: true, ...expected, text };
  });
  const { signal } = new AbortController();
  await expect(Promise.all([
    invokeModel(route, 'see', frame, signal),
    invokeModel(other, 'plan', undefined, signal),
  ])).resolves.toEqual(['see', 'plan']);
  expect(request.mock.calls[0][1].inlineImage).toEqual({ mediaType: 'image/png', data: frame.toString('base64') });
  expect(request.mock.calls[1][1].inlineImage).toBeUndefined();
});

it('blocks invalid frames and remote routes before dispatch', async () => {
  const { signal } = new AbortController();
  await expect(invokeModel(route, 'see', Buffer.alloc(2), signal)).rejects.toThrow('INVALID_SCREENSHOT');
  await expect(invokeModel({ ...route, agentDeviceId: 'other' }, 'see', frame, signal)).rejects.toThrow('INVALID_MODEL_ROUTE');
  expect(request).not.toHaveBeenCalled();
});

it('rejects stale responses after account changes and cancellation', async () => {
  const controller = new AbortController();
  request.mockImplementationOnce(async (_, options) => {
    auth.ownerGeneration++;
    expect(await options.beforeDispatch(route)).toBe(false);
    return { ok: true, ...route, text: 'stale' };
  });
  await expect(invokeModel(route, 'a', frame, controller.signal)).rejects.toThrow('ACCOUNT_CHANGED');
  request.mockImplementationOnce(async (_, options) => {
    controller.abort();
    expect(options.signal.aborted).toBe(true);
    return { ok: true, ...route, text: 'stale' };
  });
  await expect(invokeModel(route, 'a', frame, controller.signal)).rejects.toMatchObject({ name: 'AbortError' });
});

import { beforeEach, expect, it, vi } from 'vitest';
import type { PluginUiInterest, PluginUiControlState, PluginUiTarget } from '../../shared/pluginUi';

type Sdk = {
  ping(): Promise<unknown>;
  ui: {
    hasConsumers(id: string, target?: PluginUiTarget): boolean;
    updateContribution(id: string, build: () => PluginUiControlState, target?: PluginUiTarget): Promise<{ observed: boolean }>;
  };
};
const boundary = vi.hoisted(() => ({
  sdk: null as Sdk | null,
  receive: null as ((event: unknown, input: unknown) => void) | null,
  invoke: vi.fn(),
}));
vi.mock('electron', () => ({
  contextBridge: {
    exposeInMainWorld: (_name: string, sdk: Sdk) => { boundary.sdk = sdk; },
    executeInMainWorld: <T, A extends unknown[]>({ func, args }: { func: (...args: A) => T; args: A }) => func(...args),
  },
  ipcRenderer: { invoke: boundary.invoke, on: (_name: string, receive: typeof boundary.receive) => { boundary.receive = receive; } },
}));
import '../ghostPreload';

const demand = (consumers: PluginUiInterest[]) => boundary.receive?.({}, { type: 'ui-consumers', consumers });
const interest = { instanceId: 'plugin', id: 'progress', sessionId: 'task-a' };
beforeEach(() => { demand([]); boundary.invoke.mockReset().mockResolvedValue({ ok: true, observed: [true] }); });

it('does not construct or transmit an update without a consumer', async () => {
  const build = vi.fn(() => ({ title: 'Unused' }));
  expect(boundary.sdk!.ui.hasConsumers('progress')).toBe(false);
  await boundary.sdk!.ui.updateContribution('progress', build);
  expect(build).not.toHaveBeenCalled();
  expect(boundary.invoke).not.toHaveBeenCalled();
});

it('coalesces a burst before constructing and sending the latest demanded state', async () => {
  demand([interest]);
  const build = vi.fn(() => ({ title: 'Latest' }));
  const results = await Promise.all(Array.from({ length: 100 }, () => boundary.sdk!.ui.updateContribution('progress', build, { sessionId: 'task-a' })));
  expect(results.every(result => result.observed)).toBe(true);
  expect(build).toHaveBeenCalledTimes(1);
  expect(boundary.invoke).toHaveBeenCalledExactlyOnceWith('ghost-pipe:send', {
    type: 'ui-state-update', updates: [{ id: 'progress', target: { sessionId: 'task-a' }, state: { title: 'Latest' } }],
  });
  demand([]);
  await boundary.sdk!.ui.updateContribution('progress', build);
  expect(build).toHaveBeenCalledTimes(1);
});

it('splits cross-window demand into bounded packets and maps each reply to its target', async () => {
  const consumers = Array.from({ length: 513 }, (_, index) => ({ ...interest, sessionId: `task-${index}` }));
  demand(consumers);
  boundary.invoke.mockImplementation(async (_channel, payload) => {
    if (payload.updates.length > 512) throw new Error('MCP_APP_INVALID_REQUEST');
    return { ok: true, observed: payload.updates.map((update: { state: PluginUiControlState }) => Number(update.state.value) % 2 === 0) };
  });
  const results = await Promise.all(consumers.map((target, index) =>
    boundary.sdk!.ui.updateContribution('progress', () => ({ value: String(index) }), target)));
  expect(boundary.invoke.mock.calls.map(([, payload]) => payload.updates.length)).toEqual([512, 1]);
  expect(results.map(result => result.observed)).toEqual(consumers.map((_, index) => index % 2 === 0));
});

it('settles every packet after a send failure and accepts the next update', async () => {
  const consumers = Array.from({ length: 513 }, (_, index) => ({ ...interest, sessionId: `task-${index}` }));
  demand(consumers);
  boundary.invoke.mockResolvedValueOnce({ ok: true, observed: Array(512).fill(true) })
    .mockRejectedValueOnce(new Error('PIPE_CLOSED'));
  const results = await Promise.allSettled(consumers.map(target =>
    boundary.sdk!.ui.updateContribution('progress', () => ({ title: 'Updated' }), target)));
  expect(results.slice(0, 512).every(result => result.status === 'fulfilled' && result.value.observed)).toBe(true);
  expect(results[512]).toMatchObject({ status: 'rejected', reason: new Error('PIPE_CLOSED') });
  await expect(boundary.sdk!.ui.updateContribution('progress', () => ({ title: 'Next' }), consumers[0]))
    .resolves.toEqual({ ok: true, observed: true });
  expect(boundary.invoke).toHaveBeenCalledTimes(3);
});

it('keeps only the latest pending state while a send is in flight', async () => {
  demand([interest]);
  let finish!: (result: unknown) => void;
  boundary.invoke.mockImplementationOnce(() => new Promise(done => { finish = done; }));
  const first = boundary.sdk!.ui.updateContribution('progress', () => ({ title: 'First' }));
  await Promise.resolve();
  const superseded = vi.fn(() => ({ title: 'Superseded' }));
  const pending = boundary.sdk!.ui.updateContribution('progress', superseded);
  const latest = boundary.sdk!.ui.updateContribution('progress', () => ({ title: 'Last' }));
  expect(pending).toBe(latest);
  expect(boundary.invoke).toHaveBeenCalledTimes(1);
  finish({ ok: true, observed: [true] });
  await Promise.all([first, pending, latest]);
  expect(superseded).not.toHaveBeenCalled();
  expect(boundary.invoke).toHaveBeenCalledTimes(2);
  expect(boundary.invoke.mock.calls[1][1].updates[0].state).toEqual({ title: 'Last' });
});

it('does not let an old ping response overwrite a newer consumer removal', async () => {
  let resolve!: (result: unknown) => void;
  boundary.invoke.mockImplementationOnce(() => new Promise(done => { resolve = done; }));
  const ping = boundary.sdk!.ping();
  demand([]);
  resolve({ ok: true, id: 'plugin', nativeUiConsumers: [interest] });
  await ping;
  expect(boundary.sdk!.ui.hasConsumers('progress')).toBe(false);
});

it('keeps remote consumers separate and drops queued work when a link is replaced', async () => {
  const a = { ...interest, deviceId: 'a', subscriptionId: '1' };
  demand([a]);
  const ui = boundary.sdk!.ui;
  expect(ui.hasConsumers('progress', interest)).toBe(false);
  expect(ui.hasConsumers('progress', { ...interest, deviceId: 'b' })).toBe(false);
  const saved = { sessionId: a.sessionId, deviceId: a.deviceId };
  const pending = ui.updateContribution('progress', () => ({ title: 'Old' }), a);
  demand([]);
  demand([{ ...a, subscriptionId: '2' }]);
  expect(await pending).toMatchObject({ observed: false });
  expect(boundary.invoke).not.toHaveBeenCalled();
  const late = vi.fn(() => ({ title: 'Late' }));
  expect(await ui.updateContribution('progress', late, saved)).toMatchObject({ observed: false });
  expect(await ui.updateContribution('progress', late, a)).toMatchObject({ observed: false });
  expect(late).not.toHaveBeenCalled();
  expect(boundary.invoke).not.toHaveBeenCalled();
  expect(await ui.updateContribution('progress', () => ({ title: 'New' }), { ...a, subscriptionId: '2' })).toMatchObject({ observed: true });
  expect(JSON.stringify(boundary.invoke.mock.calls)).toContain('"subscriptionId":"2"');
});

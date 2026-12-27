import { expect, it, vi } from 'vitest';
import { createRuntimePluginControl } from '../runtimeControl.js';
import type { RuntimePluginSettings } from '../../../shared/pluginRuntime.js';

function modelRequests(waitMs: number, agentKind: 'pi' | 'codex' | 'cc' = 'pi') {
  let clock = 0;
  const settings: RuntimePluginSettings = {
    'will-model-request': [{ pluginId: 'fold', onFailure: 'skip-optimization' }],
  };
  const timeouts: number[] = [];
  const control = createRuntimePluginControl({
    readSettings: () => settings,
    captureOwner: () => () => true,
    now: () => clock,
    screen: async (_point, _data, _target, timeoutMs) => {
      timeouts.push(timeoutMs!);
      clock += Math.min(waitMs, timeoutMs!);
      return { action: 'allow' };
    },
  });
  control.beginTurn('task');
  const request = (independentTurnBudget = false) => control.run('will-model-request', 'task',
    async () => ({ sessionId: 'task', route: { agentKind, providerId: 'p', model: 'm' },
      phase: 'payload' as const, request: {} }),
    async () => undefined,
    undefined, undefined, control.requestBudget(), { independentTurnBudget });
  return { request, settings, timeouts, advance: (ms: number) => { clock += ms; } };
}

it.each(['pi', 'codex', 'cc'] as const)('keeps payload optimization available through a long %s turn', async agent => {
  const { request, timeouts, advance } = modelRequests(280, agent);
  for (let i = 0; i < 37; i++) {
    await request();
    advance(6_000);
  }
  expect(timeouts).toEqual(Array(37).fill(1_000));
});

it('limits bursts, skips tiny deadlines and restores only idle credit up to the turn cap', async () => {
  const { request, timeouts, advance } = modelRequests(1_000);
  for (let i = 0; i < 5; i++) await request();
  await expect(request()).rejects.toMatchObject({ action: 'skip-optimization' });
  advance(10_000);
  await expect(request()).rejects.toMatchObject({ action: 'skip-optimization' });
  expect(timeouts).toHaveLength(5);
  advance(10_000);
  await request();
  await expect(request()).rejects.toMatchObject({ action: 'skip-optimization' });
  advance(600_000);
  for (let i = 0; i < 5; i++) await request();
  await expect(request()).rejects.toMatchObject({ action: 'skip-optimization' });
  expect(timeouts).toEqual(Array(11).fill(1_000));
});

it('preserves cumulative limits for mixed policies and isolates descendant requests', async () => {
  const { request, settings, timeouts, advance } = modelRequests(500);
  settings['will-model-request']!.unshift({ pluginId: 'required', onFailure: 'block' });
  for (let i = 0; i < 5; i++) await request();
  advance(600_000);
  await expect(request()).rejects.toMatchObject({ action: 'block', pluginId: 'required' });
  await request(true);
  expect(timeouts).toEqual(Array(6).fill([1_000, 500]).flat());
});

it('isolates Codex descendant request waits from the parent turn budget', async () => {
  let now = 0;
  const settings: RuntimePluginSettings = {
    'will-model-request': [{ pluginId: 'fold', onFailure: 'block' }],
  };
  const screen = vi.fn(async (_point: unknown, _data: unknown, _target: unknown, _timeout?: number) => {
    now += 900;
    return { action: 'allow' as const };
  });
  const control = createRuntimePluginControl({
    readSettings: () => settings,
    captureOwner: () => () => true,
    screen,
    now: () => now,
  });
  control.beginTurn('task');
  const run = (independentTurnBudget: boolean) => control.run('will-model-request', 'task',
    async () => ({ sessionId: 'task', route: { agentKind: 'codex' as const, providerId: 'p', model: 'm' },
      phase: 'payload' as const, request: {} }),
    async () => undefined,
    undefined, undefined, control.requestBudget(), { independentTurnBudget });
  await run(false);
  for (let i = 0; i < 7; i++) await run(true);
  await run(false);
  expect(screen).toHaveBeenCalledTimes(9);
  expect(screen.mock.calls.map(call => call[3])).toEqual(Array(9).fill(1000));
});

it('shares one capped payload allowance across optimizers even after a route consumed its request budget', async () => {
  let clock = 0;
  const settings: RuntimePluginSettings = {
    'will-model-request': ['a', 'b'].map(pluginId => ({ pluginId, onFailure: 'skip-optimization' })),
  };
  const waits: number[] = [];
  const control = createRuntimePluginControl({
    readSettings: () => settings,
    captureOwner: () => () => true,
    now: () => clock,
    screen: async (_point, _data, _target, timeoutMs) => {
      waits.push(timeoutMs!);
      clock += Math.min(2_500, timeoutMs!);
      return { action: 'allow' };
    },
  });
  const request = (payloadChars: number) => {
    const budget = control.requestBudget();
    const finish = budget.start();
    clock += 1_000;
    finish();
    return control.run('will-model-request', 'task',
      async () => ({ sessionId: 'task', route: { agentKind: 'pi' as const, providerId: 'p', model: 'm' },
        phase: 'payload' as const, request: {} }),
      async () => undefined, undefined, undefined, budget, { payloadChars });
  };
  await request(8_000_000);
  await request(8_000_000);
  await expect(request(100)).rejects.toMatchObject({ action: 'skip-optimization' });
  expect(waits).toEqual([4_000, 1_500, 4_000, 1_500]);
});

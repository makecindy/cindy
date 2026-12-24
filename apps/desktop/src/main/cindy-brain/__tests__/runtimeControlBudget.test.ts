import { expect, it, vi } from 'vitest';
import { createRuntimePluginControl, RuntimePluginControlError, type CompanionPayloadTarget } from '../runtimeControl.js';
import { createCompanionPiModelRequestControlResolver } from '../../maker-ipc/runtimePlugins.js';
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

it('shares one independent 5s turn budget across payloads in a companion Pi send', async () => {
  let now = 0;
  let taskSettings: RuntimePluginSettings | undefined;
  const makeTarget = (pluginId: string, grant: string): CompanionPayloadTarget => ({
    pluginId,
    onFailure: 'allow',
    payloadScope: { grant, isConversationCurrent: async () => true, isGrantCurrent: () => true },
  });
  let companionTargets: CompanionPayloadTarget[] = [makeTarget('context-guard', 'g1')];
  const stepByPlugin = new Map([['context-guard', 900], ['second-guard', 200]]);
  const screen = vi.fn(async (_point: unknown, _data: unknown, target: { pluginId: string }, timeoutMs?: number) => {
    const step = stepByPlugin.get(target.pluginId) ?? 900;
    now += Math.min(step, timeoutMs ?? step);
    return { action: 'allow' as const };
  });
  const control = createRuntimePluginControl({
    readSettings: () => taskSettings,
    readTaskSettings: () => taskSettings,
    captureOwner: () => () => true,
    screen,
    now: () => now,
  });
  const resolve = createCompanionPiModelRequestControlResolver({
    control: () => control,
    readTaskSettings: () => taskSettings,
    hasCompanionPayloadPlugins: () => true,
    readCompanionPayloadTargets: async () => companionTargets,
    changed: () => {},
  });

  const existingTurn = control.beginTurn('bot-main');
  const firstHandler = await resolve('bot-main');
  expect(firstHandler).toBeTypeOf('function');
  const request = { model: 'm1', messages: [] };
  for (let i = 0; i < 6; i++) {
    await expect(firstHandler!({ phase: 'payload', providerId: 'p', model: 'm1', request })).resolves.toEqual({ request });
  }
  expect(screen.mock.calls.map(call => call[3])).toEqual([1000, 1000, 1000, 1000, 1000, 500]);

  await expect(firstHandler!({ phase: 'payload', providerId: 'p', model: 'm1', request })).resolves.toEqual({ request });
  expect(screen).toHaveBeenCalledTimes(6);
  expect(existingTurn.remaining()).toBe(5_000);

  const secondHandler = await resolve('bot-main');
  await expect(secondHandler!({ phase: 'payload', providerId: 'p', model: 'm1', request })).resolves.toEqual({ request });
  expect(screen).toHaveBeenCalledTimes(7);
  expect(screen.mock.calls[6]?.[3]).toBe(1000);
  expect(existingTurn.remaining()).toBe(5_000);

  companionTargets = [makeTarget('context-guard', 'g1'), makeTarget('second-guard', 'g2')];
  stepByPlugin.set('context-guard', 600);
  const thirdHandler = await resolve('bot-main');
  const beforeThird = screen.mock.calls.length;
  await expect(thirdHandler!({ phase: 'payload', providerId: 'p', model: 'm1', request })).resolves.toEqual({ request });
  expect(screen.mock.calls.slice(beforeThird).map(call => [call[2].pluginId, call[3]])).toEqual([
    ['context-guard', 1000],
    ['second-guard', 400],
  ]);

  taskSettings = { 'will-model-request': [{ pluginId: 'context-guard', onFailure: 'block' }] };
  await expect(firstHandler!({ phase: 'payload', providerId: 'p', model: 'm1', request })).rejects.toMatchObject({
    name: RuntimePluginControlError.name,
    action: 'block',
    pluginId: 'context-guard',
    failure: true,
  });
  expect(existingTurn.remaining()).toBe(5_000);
});

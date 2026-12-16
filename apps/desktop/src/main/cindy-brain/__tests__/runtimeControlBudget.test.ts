import { expect, it, vi } from 'vitest';
import { createRuntimePluginControl } from '../runtimeControl.js';
import type { RuntimePluginSettings } from '../../../shared/pluginRuntime.js';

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

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createScheduledBoundModel, type ScheduledBoundModelPorts } from './scheduledBoundModelCore.js';

const saved = (agentKind: string, extra = {}) => JSON.stringify({ scopeId: 'first', agentKind, agentDeviceId: null,
  model: 'own', providerId: agentKind === 'acp' ? 'acp-plugin:fixture:engine' : 'own-provider', effort: null, fastMode: false, ...extra });

for (const [name, current, baseline, refused] of [
  ['its own engine is a plugin', 'acp', null, true],
  ['its own engine is built in', 'claude-code', null, false],
  ['an earlier automation left it on a plugin engine', 'acp', saved('claude-code'), false],
  ['an earlier automation moved it off its plugin engine', 'codex', saved('acp'), true],
  ['its plugin engine is waiting on a new profile', 'acp', saved('claude-code', { pendingBotProfileVersion: 2 }), true],
] as const) {
  test(`a companion takes a model from an automation only when its own engine is built in: ${name}`, async () => {
    const steps: string[] = [];
    const task = { agentKind: current, model: 'now', providerId: 'now-provider', effort: null, fastMode: false,
      agentDeviceId: null, status: 'active', source: 'bot', scheduledModelBaseline: baseline };
    const bound = createScheduledBoundModel({
      createId: () => 'next', ownerEpoch: () => 'owner',
      readTask: async () => task,
      store: { read: async () => ({ profile: task, baseline, profileRevision: null, pendingModelChoice: null }),
        write: async () => { steps.push('save'); return true; }, clearNoop: async () => false },
      accounts: { resolveRestoreProfile: (value: unknown) => value, restore: async () => {} },
      isTurnRunning: () => false, hasUserPick: () => false, hasPendingRoute: () => false,
      resolveSelection: async (route: object) => ({ ...task, ...route }),
      switchHarness: async (_id: string, route: { agentKind: string }) => { steps.push(`switch:${route.agentKind}`); return { engineReady: true }; },
      applyModel: async () => { steps.push('apply'); },
      recoverDisabledBaseline: async () => false,
      refusal: (reason: string) => reason,
    } as unknown as ScheduledBoundModelPorts);
    const used = bound.use('companion', { agentKind: 'pi', model: 'chosen', providerId: 'chosen-provider', effort: null, fastMode: false }, { check() {} });
    if (refused) {
      await assert.rejects(used, { message: 'scheduleBoundModelPluginCompanion' });
      assert.deepEqual(steps, []);
    } else {
      await used;
      assert.ok(steps.includes('switch:pi'));
    }
  });
}

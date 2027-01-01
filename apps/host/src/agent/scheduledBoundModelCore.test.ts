import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ScheduledModelSelectionBusyError } from '../../../desktop/src/main/maker-ipc/scheduledModelSelection.js';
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
      accounts: { recordBeforeMove: async () => {}, resolveRestoreProfile: (value: unknown) => value, restore: async () => {} },
      isTurnRunning: () => false, hasOpenTurn: () => false, hasUserPick: () => false, hasPendingRoute: () => false,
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

test('an automation leaves the model alone while the task already has a reply open, even before the Agent reports it', async () => {
  let open = true;
  const steps: string[] = [];
  const task = { agentKind: 'claude-code', model: 'own', providerId: 'own-provider', effort: null, fastMode: false,
    agentDeviceId: null, status: 'active', scheduledModelBaseline: null };
  const bound = createScheduledBoundModel({
    createId: () => 'next', ownerEpoch: () => 'owner', readTask: async () => task,
    store: { read: async () => ({ profile: task, baseline: null, profileRevision: null, pendingModelChoice: null }),
      write: async () => { steps.push('save'); return true; }, clearNoop: async () => false },
    accounts: { recordBeforeMove: async () => {}, resolveRestoreProfile: (value: unknown) => value, restore: async () => {} },
    isTurnRunning: () => false, hasOpenTurn: () => open, hasUserPick: () => false, hasPendingRoute: () => false,
    resolveSelection: async (route: object) => ({ ...task, ...route }),
    switchHarness: async () => { steps.push('switch'); return { engineReady: true }; },
    applyModel: async () => { steps.push('apply'); },
    recoverDisabledBaseline: async () => false, refusal: (reason: string) => reason,
  } as unknown as ScheduledBoundModelPorts);
  const use = () => bound.use('task', { agentKind: 'codex', model: 'chosen', providerId: 'chosen-provider', effort: null, fastMode: false }, { check() {} });
  await assert.rejects(use(), ScheduledModelSelectionBusyError);
  assert.deepEqual(steps, []);
  open = false;
  await use();
  assert.deepEqual(steps, ['save', 'switch', 'apply']);
});

test('an automation without a model waits for an open reply before the task returns to its own model', async () => {
  let open = true;
  let baseline: string | null = JSON.stringify({ agentKind: 'claude-code', model: 'own', providerId: 'own-provider',
    agentDeviceId: null, effort: null, fastMode: false, permissionMode: 'ask', scopeId: 'scope' });
  let reads = 0;
  const bound = createScheduledBoundModel({
    createId: () => 'next', ownerEpoch: () => 'owner',
    store: { read: async () => { reads++; return baseline ? { profile: {}, baseline, profileRevision: null, pendingModelChoice: null } : null; } },
    isTurnRunning: () => false, hasOpenTurn: () => open, hasUserPick: () => false, hasPendingRoute: () => false,
  } as unknown as ScheduledBoundModelPorts);
  const restore = () => bound.restoreBeforeFire('task', { scheduled: true }, () => {});
  await assert.rejects(restore(), ScheduledModelSelectionBusyError);
  assert.equal(reads, 1, 'nothing beyond the saved model is read');
  baseline = null;
  await restore();
  open = false;
  await restore();
  assert.equal(reads, 3);
});

test('scheduled restore runs binding recovery and reconciliation before applying', async () => {
  const steps: string[] = [];
  const savedBaseline = JSON.stringify({ scopeId: 'first', agentKind: 'codex', providerId: 'own-provider',
    model: 'saved-model', agentDeviceId: null, effort: null, fastMode: false, permissionMode: 'ask' });
  const task = { agentKind: 'codex', model: 'current-model', providerId: 'own-provider', effort: null, fastMode: false,
    agentDeviceId: null, status: 'active', source: 'bot', scheduledModelBaseline: savedBaseline };
  const bound = createScheduledBoundModel({
    createId: () => 'next', ownerEpoch: () => 'owner',
    readTask: async () => task,
    store: {
      read: async () => ({ profile: { ...task, model: 'current-model', effort: '' }, baseline: savedBaseline,
        profileRevision: null, pendingModelChoice: null }),
      write: async () => { steps.push('write'); return true; },
      clearNoop: async () => false,
    },
    accounts: { recordBeforeMove: async () => {}, resolveRestoreProfile: (value: unknown) => value, restore: async () => {} },
    isTurnRunning: () => false, hasOpenTurn: () => false, hasUserPick: () => false, hasPendingRoute: () => false,
    resolveSelection: async (route: object) => ({ ...task, ...route }),
    switchHarness: async () => ({ engineReady: true }),
    applyModel: async () => { steps.push('apply'); },
    recoverDisabledBaseline: async () => false,
    recoverCommittedBinding: async () => { steps.push('recover'); return false; },
    reconcileBinding: async () => { steps.push('reconcile'); return true; },
    refusal: (reason: string) => reason,
  } as unknown as ScheduledBoundModelPorts);
  await bound.restoreBeforeSend('task', { scheduled: true }, () => {});
  assert.deepEqual(steps.slice(0, 3), ['recover', 'reconcile', 'apply']);
});

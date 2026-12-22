import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';
import type { ProviderView } from '@cindy/model-providers';
import {
  clearModelVisibilityMirror,
  setModelVisibilityMirror,
} from '../../../../desktop/src/main/maker-host/model-visibility-mirror.js';
import { createModelGroupResolver } from '../../../../desktop/src/main/model-groups/resolver.js';
import type { BotModelRoute } from '../../../../desktop/src/shared/botModelChain.js';
import type { ModelGroupsConfig } from '../../../../desktop/src/shared/modelGroups.js';
import { wireGroupChat, type GroupChatServices } from './group-chat.js';

const SOURCE = 'src:auto:demo|gpt';
const CUSTOM = 'custom';
const FULL = ['low', 'medium', 'high', 'max'];
const LIMITED = ['low', 'medium', 'high'];

type PickOptions = Parameters<GroupChatServices['hostModelGroups']['pickModelGroupRoute']>[1];

before(() => { setModelVisibilityMirror({}); });
after(() => { clearModelVisibilityMirror(); });

function fixture(options: { preferredEfforts?: string[]; routeEffort?: string; unavailable?: boolean } = {}) {
  const view = (id: string, efforts: string[]) => ({
    id, name: id, source: 'user', connected: !options.unavailable, agents: ['codex'], routing: { codex: { enabled: true } },
    models: { codex: [{ id: 'gpt', name: 'Demo', mode: 'chat', efforts, defaultEffort: 'medium' }] },
  }) as unknown as ProviderView;
  const views = [view('preferred', options.preferredEfforts ?? FULL), view('other', FULL)];
  const candidates = ['preferred', 'other'].map(providerId => ({ agentKind: 'codex' as const, providerId, model: 'gpt' }));
  const config: ModelGroupsConfig = { routes: [
    { id: SOURCE, name: 'Demo', strategy: 'order', candidates,
      ...(options.routeEffort ? { effort: options.routeEffort } : {}),
      parent: { id: 'auto:demo', name: 'Demo provider', model: 'gpt' } },
    { id: CUSTOM, name: 'Custom', strategy: 'order', effort: 'medium', candidates },
  ] };
  const resolver = createModelGroupResolver({
    config: () => config, views: async () => views, agents: () => ['codex'], harnessInstalled: async () => true,
    quotaWindows: async () => new Map(), scope: () => 'owner', now: () => 1_800_000_000_000,
  });
  const picks: PickOptions[] = [];
  const isHostCompanionModelVisible = () => true;
  const services = {
    taskWriteAdmission: {}, companionProfilePorts: {}, isHostCompanionModelVisible,
    agentGraph: null,
    hostModelGroups: {
      async pickModelGroupRoute(id: string, pick: PickOptions) {
        picks.push(pick);
        const result = await resolver.resolve(
          { selection: { type: 'route', id }, dryRun: pick.dryRun, ...(pick.context ? { context: pick.context } : {}) },
          { readOnlyLocal: pick.readOnlyLocal, acceptLocalModel: pick.acceptLocalModel },
        );
        return result.outcome === 'routed' ? { route: result.route, result, commit() {} } : null;
      },
    },
  } as unknown as GroupChatServices;
  const { resolveTaskModel } = wireGroupChat(services).companionProfile;
  const baseOptions = { dryRun: true, readOnlyLocal: true, acceptLocalModel: isHostCompanionModelVisible };
  return { resolveTaskModel, picks, baseOptions };
}

const saved = (modelGroup: string, effort: string): BotModelRoute =>
  ({ harness: 'codex', model: 'gpt', providerId: 'other', effort, fastMode: false, modelGroup });
const picked = (modelGroup: string, effort: string): BotModelRoute =>
  ({ harness: 'codex', model: 'gpt', providerId: 'preferred', effort, fastMode: false, modelGroup });

test('a Host invitation starts on the saved effort without changing the picked source', async () => {
  const host = fixture();
  assert.deepEqual(await host.resolveTaskModel(saved(SOURCE, 'max')), picked(SOURCE, 'max'));
  assert.deepEqual(host.picks, [{ ...host.baseOptions, context: { effort: 'max' } }]);
});

test('a Host invitation without a saved effort keeps the source default', async () => {
  const host = fixture();
  assert.deepEqual(await host.resolveTaskModel(saved(SOURCE, '')), picked(SOURCE, ''));
  assert.deepEqual(host.picks, [host.baseOptions]);
});

test('a Host invitation leaves custom routes on their own effort', async () => {
  const host = fixture();
  assert.deepEqual(await host.resolveTaskModel(saved(CUSTOM, 'max')), picked(CUSTOM, 'medium'));
  assert.deepEqual(host.picks, [host.baseOptions]);
});

test('a Host invitation keeps the provider route effort ahead of the saved one', async () => {
  const host = fixture({ routeEffort: 'high' });
  assert.deepEqual(await host.resolveTaskModel(saved(SOURCE, 'max')), picked(SOURCE, 'high'));
});

test('a Host invitation keeps the preferred source when it does not support the saved effort', async () => {
  const host = fixture({ preferredEfforts: LIMITED });
  assert.deepEqual(await host.resolveTaskModel(saved(SOURCE, 'max')), picked(SOURCE, ''));
});

test('a Host invitation ignores an unknown saved effort', async () => {
  const host = fixture();
  assert.deepEqual(await host.resolveTaskModel(saved(SOURCE, 'invalid-effort')), picked(SOURCE, ''));
});

test('a Host invitation still rejects a source route with no available source', async () => {
  const host = fixture({ unavailable: true });
  assert.equal(await host.resolveTaskModel(saved(SOURCE, 'max')), null);
});

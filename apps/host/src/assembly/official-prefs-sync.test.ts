import '../boot-settings.ts';
import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import type { HookControlManager } from '../../../desktop/src/main/hook-control/manager.ts';
import { commitHostSharedProjectPrefs } from '../../../desktop/src/main/hook-control/sharedProjectPrefs.ts';
import type { SlackHookStore } from '../../../desktop/src/main/hook-control/store.ts';
import type { HookPrefsPatch, HookWorkspacePrefs } from '../../../desktop/src/shared/hookControlIpc.ts';
import { createOfficialPrefsSync } from '../official-prefs-sync.ts';
import {
  createHookStorageFixture, makePref, readPrefs, until, writePair, type PrefRow,
} from '../test-support/hook-shared-prefs-fixture.ts';

type Lane = 'slack' | 'x';
type Sent = { channel: Lane; teamId: string | null; workspace: string; model: string | null };

const team = (teamId: string, displaced = false) => ({ teamId, teamName: teamId, slackUserId: 'U1', slackUserName: 'one', displaced });

async function openSync(t: TestContext, seeded: PrefRow[]) {
  const f = await createHookStorageFixture(t);
  writePair(f, { version: 1, migrated: { slack: true, x: true }, sharedAdopted: { telegram: true, slack: true, x: true, feishu: true, discord: true }, entries: seeded }, { entries: [] });
  const live = { slack: true, x: true };
  const sent: Sent[] = [];
  const remote: Record<Lane, HookWorkspacePrefs[]> = { slack: [], x: [] };
  const write = async (channel: Lane, workspace: string, patch: HookPrefsPatch, teamId: string | null) => {
    sent.push({ channel, teamId, workspace, model: patch.model ?? null });
    const rest = remote[channel].filter(row => row.workspace !== workspace || (row.teamId ?? null) !== teamId);
    remote[channel] = [...rest, { effort: null, agentKind: null, permissionMode: null, model: null, ...patch, workspace, teamId }];
  };
  const manager = {
    snapshot: () => ({
      status: live.slack ? 'connected' : 'connecting', serverMultiTeam: true, binding: null,
      bindings: [team('T1'), team('T2'), team('T3', true)],
      telegram: { binding: null }, feishu: { binding: null, multiBindAvailable: false },
      x: { binding: { state: 'confirmed', bindingId: 'x-b1', scopeId: null } },
    }),
    providerBindingIsCurrent: (provider: string) => provider === 'x' && live.x,
    getWorkspacePrefs: async () => ({ bound: true, prefs: remote.slack }),
    setWorkspacePrefs: (workspace: string, patch: HookPrefsPatch, teamId: string | null = null) => write('slack', workspace, patch, teamId),
    getProviderWorkspacePrefs: async () => ({ bound: true, prefs: remote.x }),
    setProviderWorkspacePrefs: (_: string, workspace: string, patch: HookPrefsPatch) => write('x', workspace, patch, null),
  } as unknown as HookControlManager;
  let warnings = 0;
  const sync = createOfficialPrefsSync({
    store: () => ({ get: () => ({ workspaces: { alpha: '/fixture/alpha' } }) }) as unknown as SlackHookStore,
    manager: () => manager, isListening: () => true,
    assertAdmitted: f.assertNotHeld, assertCurrent: f.assertNotHeld, warn: () => { warnings += 1; },
  });
  f.t.after(async () => { sync.stop(); await Promise.all(sync.pending()); });
  const saved = () => readPrefs(f).entries.filter(row => row.workspace === 'alpha')
    .map(row => `${row.channel}:${row.teamId ?? '-'}:${row.model}`).sort();
  const delivered = () => sent.map(row => `${row.channel}:${row.teamId ?? '-'}:${row.model}`).sort();
  return { f, live, remote, sent, sync, saved, delivered, warnings: () => warnings };
}

const editShared = (model: string) => commitHostSharedProjectPrefs({ workspace: 'alpha', patch: { model } });

test('a project model chosen in Settings reaches every connected Slack team and X, and never a team that moved to another device', async t => {
  const h = await openSync(t, []);
  await editShared('new-model');
  await h.sync.syncShared();
  await until(() => h.sent.length >= 3);
  assert.deepEqual(h.delivered(), ['slack:T1:new-model', 'slack:T2:new-model', 'x:-:new-model']);
  assert.deepEqual(h.saved(), ['shared:-:new-model', 'slack:T1:new-model', 'slack:T2:new-model', 'x:-:new-model']);
  assert.equal(h.warnings(), 0);
});

test('a project model changed from one Slack team becomes the shared choice and reaches the other team and X', async t => {
  const row = (channel: string, teamId: string | null) => makePref(channel, 'alpha', 'old-model', { teamId, dirty: false });
  const h = await openSync(t, [row('shared', null), row('slack', 'T1'), row('slack', 'T2'), row('x', null)]);
  const remoteRow = (teamId: string | null, model: string): HookWorkspacePrefs =>
    ({ workspace: 'alpha', model, effort: null, agentKind: null, permissionMode: null, teamId });
  h.remote.slack = [remoteRow('T1', 'from-slack'), remoteRow('T2', 'old-model')];
  h.remote.x = [remoteRow(null, 'old-model')];
  h.sync.received('slack', h.remote.slack);
  await until(() => h.sent.length >= 2);
  assert.deepEqual(h.delivered(), ['slack:T2:from-slack', 'x:-:from-slack']);
  assert.deepEqual(h.saved(), ['shared:-:from-slack', 'slack:T1:from-slack', 'slack:T2:from-slack', 'x:-:from-slack']);
  assert.equal(h.warnings(), 0);
});

test('a preference pushed for a team that moved to another device changes nothing here, while a connected team in the same push still counts', async t => {
  const row = (channel: string, teamId: string | null) => makePref(channel, 'alpha', 'old-model', { teamId, dirty: false });
  const h = await openSync(t, [row('shared', null), row('slack', 'T1'), row('slack', 'T2'), row('slack', 'T3'), row('x', null)]);
  const pushed = (teamId: string, model: string): HookWorkspacePrefs =>
    ({ workspace: 'alpha', model, effort: null, agentKind: null, permissionMode: null, teamId });
  const before = h.saved();
  h.sync.received('slack', [pushed('T1', 'old-model'), pushed('T2', 'old-model'), pushed('T3', 'elsewhere')]);
  await Promise.all(h.sync.pending());
  assert.deepEqual(h.saved(), before);
  assert.deepEqual(h.sent, []);

  h.remote.slack = [pushed('T1', 'from-slack'), pushed('T2', 'old-model'), pushed('T3', 'elsewhere')];
  h.sync.received('slack', h.remote.slack);
  await until(() => h.sent.length >= 2);
  assert.deepEqual(h.delivered(), ['slack:T2:from-slack', 'x:-:from-slack']);
  assert.deepEqual(h.saved(), ['shared:-:from-slack', 'slack:T1:from-slack', 'slack:T2:from-slack', 'slack:T3:old-model', 'x:-:from-slack']);
  assert.equal(h.warnings(), 0);
});

test('a Slack connection that is still reconnecting is left alone while X is updated, and catches up once it is back', async t => {
  const h = await openSync(t, []);
  h.live.slack = false;
  await editShared('new-model');
  await h.sync.syncShared();
  await until(() => h.sent.length >= 1);
  assert.deepEqual(h.delivered(), ['x:-:new-model']);
  h.live.slack = true;
  h.sync.ready('slack');
  await until(() => h.sent.length >= 3);
  assert.deepEqual(h.delivered(), ['slack:T1:new-model', 'slack:T2:new-model', 'x:-:new-model']);
});

test('nothing is written or sent for Slack or X while this Host does not hold the profile', async t => {
  const h = await openSync(t, []);
  await editShared('new-model');
  const before = h.saved();
  h.f.hold(true);
  await assert.rejects(h.sync.syncShared());
  h.sync.received('slack', [{ workspace: 'alpha', model: 'late', effort: null, agentKind: null, permissionMode: null, teamId: 'T1' }]);
  h.sync.received('x', [{ workspace: 'alpha', model: 'late', effort: null, agentKind: null, permissionMode: null }]);
  await Promise.all(h.sync.pending());
  assert.deepEqual(h.saved(), before);
  assert.deepEqual(h.sent, []);
});

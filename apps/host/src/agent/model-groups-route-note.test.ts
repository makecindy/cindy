import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';

import type { ProviderView } from '@cindy/model-providers';

import { configureHostOwner } from './claude-auth.mjs';
import { createHostModelGroups } from './model-groups.ts';
import { activeOwnerScopeKey } from '../../../desktop/src/main/appSessionState.ts';
import { runModelGroupBeforeSend } from '../../../desktop/src/main/model-groups/applyTurnRouting.ts';
import { clearRouteSourceFailure, recordRouteSourceFailure } from '../../../desktop/src/main/model-groups/sourceCooldown.ts';
import { configureUserDataDir } from '../../../desktop/src/main/userDataPath.ts';

const ROUTE = 'note-route';
const PROVIDERS = [
  { id: 'internal-provider-first', name: 'Alpha 1', model: 'vendor/first', modelName: 'Neon 4.1' },
  { id: 'internal-provider-second', name: 'Beta 2', model: 'vendor/second', modelName: 'Astra 6.3' },
];
const candidates = PROVIDERS.map(p => ({ agentKind: 'codex' as const, providerId: p.id, model: p.model }));

function fixture(t: TestContext, locale: string) {
  const original = Intl.DateTimeFormat.prototype.resolvedOptions;
  t.mock.method(Intl.DateTimeFormat.prototype, 'resolvedOptions', function (this: Intl.DateTimeFormat) {
    return { ...original.call(this), locale };
  });
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-route-note-'));
  configureUserDataDir(profile);
  configureHostOwner({ userDataDir: profile, ownerId: `owner-route-note-${locale}` });
  t.mock.method(Date, 'now', () => 1_800_000_000_000);
  const written: Array<{ sessionId: string; body: Record<string, unknown> }> = [];
  const views = PROVIDERS.map(p => ({
    id: p.id, name: p.name, source: 'builtin', connected: true, agents: ['codex'], auth: { method: 'none' },
    routing: { codex: { upstream: 'https://example.invalid', authStrategy: 'none' } },
    models: { codex: [{ id: p.model, name: p.modelName, mode: 'chat', contextWindow: 128_000, defaultEffort: null, efforts: [] }] },
  })) as unknown as ProviderView[];
  const groups = createHostModelGroups({
    listProviderViews: async () => views,
    listLocalAgents: () => ['codex'],
    runningSessions: () => [],
    readPricing: async () => ({ gateway: null, reference: null }),
    createDbMessage: async (sessionId, body) => { written.push({ sessionId, body }); },
    hasLiveSession: () => false,
    rebuildForAccountChange: async () => undefined,
    isProfileHeld: () => false,
    profileHoldGeneration: () => 0,
  });
  groups.handlers.set({ routes: [{ id: ROUTE, name: 'Daily 2', strategy: 'order', autoSwitch: true, candidates }] });
  const cool = () => recordRouteSourceFailure(activeOwnerScopeKey(), candidates[0]!, 'connection');
  t.after(() => {
    clearRouteSourceFailure(activeOwnerScopeKey(), candidates[0]!);
    groups.dispose();
    configureHostOwner({ userDataDir: profile, ownerId: null });
    fs.rmSync(profile, { recursive: true, force: true });
  });
  const start = async (sessionId: string) => {
    const prepared = await groups.sessionStart.prepare(ROUTE, { keptModelName: 'Kept 1' });
    assert.ok(prepared);
    groups.sessionStart.attach(sessionId, prepared.token);
    groups.sessionStart.dispatched(sessionId, 'first-message');
    await new Promise<void>(resolve => setImmediate(resolve));
    return written.filter(entry => entry.sessionId === sessionId);
  };
  const beforeSend = async (sessionId: string) => {
    const notes: unknown[] = [];
    await runModelGroupBeforeSend({
      hasPendingCredentialSwitch: () => false,
      readSession: async () => ({ source: 'desktop', agentKind: 'codex', providerId: candidates[0]!.providerId, model: candidates[0]!.model }),
      evaluateTurnRouting: groups.evaluateTurnRouting,
      applySameEngineRoute: async () => ({ persistedRoute: true }),
      performCrossSwitch: async () => assert.fail('same engine'),
      writeSwitchNote: async (_id, note) => { notes.push(note); },
      describeCause: (cause, detail) => groups.describeTurnSwitchCause(cause, detail),
      commitRoutePick: groups.commitTurnRoutePick,
    }, sessionId);
    return notes;
  };
  return { cool, start, beforeSend };
}

const startNote = (modelName: string, reason: string) => ({
  role: 'assistant', content: '',
  agentMeta: { pluginModelRoute: { pluginName: 'Daily 2', outcome: 'routed', modelName, reason, source: 'model-group' } },
});

const CASES = [
  {
    locale: 'en-US',
    key: 'en',
    first: 'The first available source',
    cooled: 'Connection failure · Provider · Temporarily skipped after a recent failure; shared across sessions. At selection, about 120 seconds remained before retry.',
    skipped: (cooled: string) => `Neon 4.1: ${cooled}`,
    separator: '; ',
  },
  {
    locale: 'zh-CN',
    key: 'zh',
    first: '排在最前面的可用来源',
    cooled: '连接失败 · 供应商范围 · 近期失败后暂时跳过，冷却在任务间共享；选择时距可重试约 120 秒。',
    skipped: (cooled: string) => `Neon 4.1：${cooled}`,
    separator: '；',
  },
] as const;

for (const { locale, key, first, cooled, skipped, separator } of CASES) {
  test(`${key}: start note without values, then a cooldown before-send note`, async t => {
    const f = fixture(t, locale);
    const [healthy] = await f.start(`${key}-healthy`);
    const { clientId, ...body } = healthy!.body;
    assert.match(String(clientId), new RegExp(`^model-group-route:${key}-healthy:`));
    assert.deepEqual(body, startNote('Neon 4.1 · Alpha 1 · Codex', first));
    f.cool();
    assert.deepEqual(await f.beforeSend(`${key}-healthy`), [{
      pluginName: 'Daily 2', outcome: 'routed', modelName: 'Astra 6.3 · Beta 2', reason: `Neon 4.1 → ${cooled}`, source: 'model-group',
    }]);
  });

  test(`${key}: start note that skips a cooling source is written in full`, async t => {
    const f = fixture(t, locale);
    f.cool();
    const written = await f.start(`${key}-cooling`);
    assert.equal(written.length, 1);
    const { clientId, ...body } = written[0]!.body;
    assert.match(String(clientId), new RegExp(`^model-group-route:${key}-cooling:`));
    assert.deepEqual(body, startNote('Astra 6.3 · Beta 2 · Codex', `${skipped(cooled)}${separator}${first}`));
  });
}

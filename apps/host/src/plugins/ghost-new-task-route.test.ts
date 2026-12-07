// Integration. Run the shared new-task decision and production gateway in plain
// Node. Latches separate admission, actual delivery and the plugin verdict.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import type { ProviderView } from '@cindy/model-providers';
import { writeTestCindyPackage } from '../../../desktop/src/main/cindy-brain/__tests__/cindyPackageFixture.ts';
import { createGhostKvStore } from '../../../desktop/src/main/cindy-brain/ghostKvStore.ts';
import { createGhostNewTaskRouter } from '../../../desktop/src/main/cindy-brain/ghostNewTaskRouteCore.ts';
import { publishedRouteModelsForGhost } from '../../../desktop/src/main/cindy-brain/ghostRuntimeQueriesCore.ts';
import { handleGhostModelsRequest } from '../../../desktop/src/main/cindy-brain/runtime/ghostModelsEndpoint.ts';
import { GhostSubscriptionGateway } from '../../../desktop/src/main/cindy-brain/subscriptionGateway.ts';
import type { GhostControlPointResult, InstalledGhost } from '../../../desktop/src/shared/ghost.ts';
import { installedGhostStoragePart } from '../../../desktop/src/shared/pluginIdentity.ts';
import { createHostGhostManager } from '../plugins-installed.ts';
import { holdError } from '../agent/profile-hold.ts';

const base = { agentKind: 'codex', providerId: 'provider', model: 'model' } as const;
const chosen = { ...base, effort: 'high' };
const input = { modelId: 'auto', text: 'fixture', attachmentCount: 0, route: base };
const models = [{ id: 'auto', name: 'Auto', target: { type: 'route' } }];
const views = [{
  id: 'provider', source: 'user', connected: true, agents: ['codex'], routing: { codex: { enabled: true } },
  models: { codex: [{ id: 'model', name: 'Fixture model', mode: 'chat', efforts: ['high'] }] },
}] as unknown as ProviderView[];
const plugin = {
  dir: '/fixture', enabled: true, approval: { state: 'approved', revision: 'revision-one' },
  manifest: { id: 'fixture', name: 'Fixture', version: '1.0.0',
    subscribe: { hooks: ['will-start-task'] }, models: { types: ['route'] } },
  approvedControlPoints: ['will-start-task'],
} as InstalledGhost;

function setup(readPlugin = () => plugin, readModels: (id: string) => Record<string, unknown> = () => ({ models }),
  cold = false, harnessInstalled = async () => true) {
  const waking = Promise.withResolvers<void>();
  const ready = Promise.withResolvers<void>();
  const delivered = Promise.withResolvers<string>();
  const answer = new AbortController();
  let owner = 'owner:1';
  let writable = true;
  let authorized = true;
  let writes = 0;
  let sends = 0;
  const gateway = new GhostSubscriptionGateway({
    listGhosts: () => [readPlugin()], isRunning: () => !cold, now: () => Date.now(),
    async wake() { waking.resolve(); await ready.promise; },
    sendToGhost(_id, envelope) {
      assert.equal(envelope.name, 'will-start-task');
      sends++;
      delivered.resolve(envelope.hookId!);
    },
  });
  const id = installedGhostStoragePart(readPlugin());
  const router = createGhostNewTaskRouter({
    ownerScope: () => owner, findPlugin: key => key === id ? readPlugin() : null,
    readPublishedModels: ghost => publishedRouteModelsForGhost(ghost, readModels),
    screen: (data, target) => gateway.screenControlPoint('will-start-task', data, target) as Promise<GhostControlPointResult>,
    localViews: async () => views,
    localAgents: () => ['codex'],
    remoteViews: async () => { throw new Error('unexpected remote lookup'); },
    harnessInstalled,
    recordUsage: () => { writes++; },
    warn() {},
  });
  const request = { signal: answer.signal, isAuthorized: () => authorized,
    assertWritable() { if (!writable) throw holdError('Fixture profile hold'); },
  };
  return {
    assertCounts(expected: { sends: number; writes: number }) {
      assert.deepEqual({ sends, writes }, expected);
    },
    route: () => router(id, input, request),
    screen: () => gateway.screenControlPoint('will-start-task', input, {
      pluginId: id, onFailure: 'block', newTaskScope: {
        signal: request.signal, resolutionCurrent: request.isAuthorized,
        dispatchCurrent() { request.assertWritable(); return true; },
      },
    }),
    waking: waking.promise, ready: ready.resolve, delivered: delivered.promise,
    verdict(hookId: string) { gateway.handleVerdict(id, { type: 'event-verdict', hookId, action: 'route', route: chosen, reason: 'fixture' }); },
    hold: () => { writable = false; },
    changeOwner: () => { owner = 'owner:2'; },
    revoke: () => { authorized = false; },
    close: () => answer.abort(),
  };
}

test('Host waits for wake, then checks hold in the actual dispatch segment', { timeout: 10_000 }, async () => {
  const f = setup(undefined, undefined, true);
  const result = assert.rejects(f.route(), { code: 'PRECONDITION_FAILED' });
  await f.waking;
  f.hold();
  f.ready();
  // In a mutation the stale delivery must be answered so the failure is immediate.
  await Promise.race([result, f.delivered.then(hook => f.verdict(hook))]);
  await result;
  f.assertCounts({ sends: 0, writes: 0 });
});

test('hold after dispatch preserves a route without a usage write', { timeout: 10_000 }, async () => {
  const f = setup();
  const result = f.route();
  const hook = await f.delivered;
  f.hold();
  f.verdict(hook);
  assert.equal((await result).outcome, 'routed');
  f.assertCounts({ sends: 1, writes: 0 });
});

test('cold gateway reports hold without a synthetic plugin verdict', { timeout: 10_000 }, async () => {
  const f = setup(undefined, undefined, true);
  const result = assert.rejects(f.screen(), { code: 'PRECONDITION_FAILED' });
  await f.waking;
  f.hold();
  f.ready();
  await result;
  f.assertCounts({ sends: 0, writes: 0 });
});

for (const waitAt of ['local projection', 'remote dispatch'] as const) {
  test('revoked request cannot dispatch a remote catalog read after ' + waitAt, { timeout: 10_000 }, async () => {
    const entered = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const pause = async () => { entered.resolve(); await resume.promise; };
    let authorized = true;
    let portCalls = 0;
    let reads = 0;
    let harness = 0;
    let writes = 0;
    const route = createGhostNewTaskRouter({
      ownerScope: () => 'fixture-owner', findPlugin: () => plugin, readPublishedModels: () => models,
      screen: async () => ({ action: 'route', ghostId: 'fixture', ghostName: 'Fixture',
        route: { ...chosen, agentDeviceId: 'desk' }, reason: '' }),
      localViews: async () => { if (waitAt === 'local projection') await pause(); return views; },
      localAgents: () => ['codex'],
      remoteViews: async (_deviceId, scope) => {
        portCalls++;
        if (waitAt === 'remote dispatch') await pause();
        if (scope?.isCurrent() === false) return [];
        reads++;
        return views;
      },
      harnessInstalled: async () => { harness++; return true; },
      recordUsage: () => { writes++; },
      warn() {},
    });
    const result = route('fixture', input,
      { signal: new AbortController().signal, isAuthorized: () => authorized, assertWritable() {} });
    await entered.promise;
    authorized = false;
    resume.resolve();
    assert.equal((await result).outcome, 'kept');
    assert.deepEqual({ portCalls, reads, harness, writes }, {
      portCalls: waitAt === 'remote dispatch' ? 1 : 0, reads: 0, harness: 0, writes: 0,
    });
  });
}

for (const boundary of ['revision', 'authorization', 'owner generation', 'closed document'] as const) {
  test('Host ignores a verdict after ' + boundary + ' changes', { timeout: 10_000 }, async () => {
    let current = plugin;
    const f = setup(() => current);
    const result = f.route();
    const hook = await f.delivered;
    if (boundary === 'revision') current = { ...plugin, approval: { state: 'approved', revision: 'revision-two' } };
    if (boundary === 'authorization') f.revoke();
    if (boundary === 'owner generation') f.changeOwner();
    if (boundary === 'closed document') f.close();
    f.verdict(hook);
    assert.equal((await result).outcome, 'kept');
    f.assertCounts({ sends: 1, writes: 0 });
  });
}

test('Host rechecks installation evidence after the Harness lookup', { timeout: 10_000 }, async () => {
  const entered = Promise.withResolvers<void>();
  const ready = Promise.withResolvers<boolean>();
  let current = plugin;
  const f = setup(() => current, undefined, false, () => { entered.resolve(); return ready.promise; });
  const result = f.route();
  f.verdict(await f.delivered);
  await entered.promise;
  current = { ...plugin, approval: { state: 'approved', revision: 'revision-two' } };
  ready.resolve(true);
  assert.equal((await result).outcome, 'kept');
  f.assertCounts({ sends: 1, writes: 0 });
});

async function installAndPublish(t: TestContext) {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-ghost-route-'));
  t.after(() => fs.rmSync(profile, { recursive: true, force: true }));
  const manager = () => createHostGhostManager({ userDataDir: profile, ownerId: 'fixture-owner' });
  const installer = manager();
  const archive = await writeTestCindyPackage(path.join(profile, 'fixture.cindy'), {
    ...plugin.manifest, schemaVersion: 3, minCindyVersion: '0.1.122-beta', kind: 'chip', entry: 'main.js',
  });
  const installed = await installer.install(archive, { namespace: null, approvedControlPoints: ['will-start-task'] });
  installer.disposeNotificationIndex();
  assert.ok('ghost' in installed, JSON.stringify(installed));
  const id = installedGhostStoragePart(installed.ghost);
  const store = createGhostKvStore({ getRootDir: () => path.join(profile, 'ghost-published-models'), log: { warn() {} } });
  const published = await handleGhostModelsRequest({ ghostId: id, method: 'PUT', isCurrent: () => true,
    readBodyText: async () => JSON.stringify({ models }), needs: () => installed.ghost.manifest.models, store, onChanged() {} });
  assert.equal(published.status, 200);
  return { manager, store, approval: installed.ghost.approval, profile };
}

test('approved persisted route model keeps provider, Harness and effort without reapproval', { timeout: 10_000 }, async t => {
  const { manager, store, approval, profile } = await installAndPublish(t);
  const cold = manager();
  try {
    const fingerprint = () => Object.fromEntries(fs.readdirSync(profile, { recursive: true, withFileTypes: true })
      .filter(entry => entry.isFile()).map(entry => {
        const file = path.join(entry.parentPath, entry.name);
        return [path.relative(profile, file), fs.readFileSync(file)];
      }));
    const before = fingerprint();
    const readPlugin = () => {
      const [installed] = cold.listReadOnly();
      assert.equal(installed!.enabled, true);
      assert.deepEqual(installed!.approval, approval);
      return installed!;
    };
    const f = setup(readPlugin, store.read);
    const result = f.route();
    f.verdict(await f.delivered);
    assert.deepEqual(await result, { outcome: 'routed', pluginName: 'Fixture', modelName: 'Fixture model', route: chosen, reason: 'fixture' });
    f.assertCounts({ sends: 1, writes: 1 });
    assert.deepEqual(fingerprint(), before);
  } finally { cold.disposeNotificationIndex(); }
});

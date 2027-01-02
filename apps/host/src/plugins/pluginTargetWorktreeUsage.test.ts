import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { readWorktreesForRead } from '../../../desktop/src/main/worktree/worktreeStore.js';
import { physicalWorktreeKey, worktreeResourceId } from '../../../desktop/src/main/worktree/resourceLock.js';
import type { PrepareHandoffWorktreeResult } from '../../../desktop/src/main/maker-ipc/handoffWorktree.js';
import { createHostPluginTargetWorktrees } from './pluginTargetWorktreeCore.js';
import { writePluginTaskConfig } from '../../../desktop/src/main/cindy-brain/pluginTaskPrefsStore.js';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { commitVolatileAppSession } from '../../../desktop/src/main/appSessionState.js';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import * as schema from '../../../desktop/src/main/localDb/schema.js';
import { createPluginTargetStore } from '../../../desktop/src/main/maker-ipc/pluginTargetStore.js';
import type { PluginTargetReceipt } from '../../../desktop/src/main/cindy-brain/pluginTargetSlot.js';
import { GHOST_INSTALL_MANIFEST_MAX_BYTES } from '../../../desktop/src/shared/ghost.js';
import { installedGhostStoragePart } from '../../../desktop/src/shared/pluginIdentity.js';
import { lifoCleanup } from '../test-support/cleanup.mjs';
import { bindPluginInvocations, type HostPluginInvocationServices } from '../assembly/plugin-invocations.js';
import { createHostPluginInvocationUsage } from './pluginInvocationUsageCore.js';
import { createHostPluginInvocationLedger } from './pluginInvocationLedgerCore.js';
import { createHostAnalyticsConsent, createHostPluginUsageReporting } from './pluginUsageReportingCore.js';
import { createAnalyticsPreferenceStore } from '../../../desktop/src/main/analyticsPreferenceStoreCore.js';
import { PluginMarketApi } from '../../../desktop/src/main/plugin-market/api.js';
import type { PluginMarketInstallationRecord } from '../../../desktop/src/main/plugin-market/ledger.js';
import { readInstalledGhostManifestSnapshot } from '../../../desktop/src/main/installedGhostManifest.js';
import type {
  PluginUsageEntryKind, PluginUsageIdentity, PluginUsageOutcome,
} from '../../../desktop/src/shared/pluginUsage.js';
import { PLUGIN_USAGE_BUCKET_MS, type PluginUsageSource } from '@cindy/plugin-protocol';
import { normalizeWorkingDirForStorage } from '../../../desktop/src/shared/workingDir.js';
import {
  HOLD_MESSAGE, silentLog, assertSlowFsObserved, createMigratedDb, createQueryRuntimeFixture, waitUntil,
  boundTargetQueue, SIGNED_OUT, servePluginEndpoint, useEnv,
} from '../test-support/plugin-target-queue-fixture.js';

const WORKTREE_RECLAIM_WAIT_MS = 60_000;

const USAGE_SERVER = 'https://plugins.test';
const USAGE_GRANTED = { privacyConsentAccepted: true, analyticsEnabled: true };
const USAGE_BUCKET_WINDOW_MS = 11 * 60_000;
type UsageRequest = {
  path: string; method: string; token?: string; aborted?: boolean;
  body?: { format: string; buckets: Array<Record<string, unknown>> };
};
type UsageFetchOptions = {
  method?: string; token?: string; signal?: AbortSignal; beforeHop?(baseUrl: string): void; bodyFactory?(): unknown;
};

function usageIdentity(ghostId: string, organizationId: string | null, serverRoot = USAGE_SERVER): PluginUsageIdentity {
  return {
    ghostId, displayName: ghostId, revision: 'rev-1', sourceKind: 'server', stableKey: `stable-${ghostId}`,
    pluginId: `plugin-${ghostId}`, organizationId, sourceKey: null, serverRoot, verifiedServerRoot: serverRoot,
    reportingScope: organizationId ? 'organization' : 'public', version: '1.0.0', releaseId: `release-${ghostId}`,
  };
}

function usageMarket(root: () => string, hooks: { before?(): unknown; held?(): Promise<void> | undefined } = {}, calls = false) {
  const requests: UsageRequest[] = [];
  const fetcher = async (apiPath: string, options: UsageFetchOptions) => {
    await hooks.before?.();
    options.beforeHop?.(root());
    const request: UsageRequest = {
      path: apiPath, method: options.method ?? 'GET', token: options.token, body: options.bodyFactory?.() as UsageRequest['body'],
    };
    requests.push(request);
    const held = request.method === 'POST' ? hooks.held?.() : undefined;
    if (held) {
      await new Promise<void>((resolve, reject) => {
        options.signal?.addEventListener('abort', () => { request.aborted = true; reject(options.signal!.reason); }, { once: true });
        void held.then(resolve);
      });
    }
    if (apiPath === '/api/plugins/usage/capabilities') return { schemaVersion: 1, bucketFormat: 'usage-buckets-v2',
      ...(calls ? { callBucketFormat: 'usage-buckets-v3' } : {}), failedCountSchemaVersion: 1 };
    const buckets = request.body!.buckets;
    return { format: request.body!.format, accepted: buckets.map(({ eventId, count }) => ({ eventId, count })), duplicate: [], rejected: [] };
  };
  return { requests, api: new PluginMarketApi(fetcher as never, () => '1.0.0', root) };
}

async function usageReportingRig(t: TestContext, now: number | null = Date.parse('2026-12-24T00:00:00.000Z'), v3 = false) {
  const cleanup = lifoCleanup(t);
  const profile = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-usage-report-')));
  cleanup.after(() => fs.rm(profile, { recursive: true, force: true }));
  const db = await createMigratedDb(path.join(profile, 'usage.sqlite'));
  cleanup.after(() => db.close());
  const client = createDbClientForHandle({ db, drizzle: drizzle(db, { schema }) });
  const settingsFile = path.join(profile, 'analytics-settings.json');
  const settings = (value: object | string) => fs.writeFile(settingsFile, typeof value === 'string' ? value : JSON.stringify(value));
  const state = {
    owner: 'owner-a', userId: 'owner-a' as string | null, authenticated: true, realm: 'global' as string | null,
    org: 'org-a' as string | null, token: 'token-a' as string | null, root: `${USAGE_SERVER}/`,
    writable: true, key: 'binding-1', build: true, identityReads: 0, targetChecks: 0, currentTarget: true,
  };
  const identities = new Map<string, PluginUsageIdentity>([
    ['ghost-personal', { ...usageIdentity('ghost-personal', null), reportingScope: 'personal' }],
    ['ghost-unverified', { ...usageIdentity('ghost-unverified', null), verifiedServerRoot: undefined }],
    ['ghost-a', usageIdentity('ghost-a', null)], ['ghost-org', usageIdentity('ghost-org', 'org-a')],
    ['ghost-elsewhere', usageIdentity('ghost-elsewhere', null, 'https://plugins-elsewhere.test')],
  ]);
  let gate: PromiseWithResolvers<void> | null = null;
  let intercept: (() => unknown) | null = null;
  const { api, requests } = usageMarket(() => state.root, { before: () => intercept?.(), held: () => gate?.promise }, v3);
  const consent = createHostAnalyticsConsent(profile, () => state.build);
  const sessionListeners = new Set<() => void>();
  const usage = createHostPluginInvocationUsage({
    binding: () => ({ key: state.key, client }),
    writable: () => state.writable,
    identity: ghost => {
      state.identityReads++;
      return identities.get((ghost as unknown as { id: string }).id) ?? null;
    },
    stillTarget: () => { state.targetChecks++; return state.currentTarget; },
    sessionInvalidated(listener) {
      sessionListeners.add(listener);
      return () => { sessionListeners.delete(listener); };
    },
    deviceName: 'Test',
    warn() {},
    reporting: () => createHostPluginUsageReporting(state.owner, {
      api, serverRoot: () => state.root, consent,
      account: () => ({
        authenticated: state.authenticated, userId: state.userId, realm: state.realm, organizationId: state.org, token: state.token,
      }),
    }),
  });
  cleanup.after(() => usage.close());
  let clock = 1_000;
  t.mock.method(performance, 'now', () => clock);
  t.mock.timers.enable(now === null ? { apis: ['setTimeout'] } : { apis: ['setTimeout', 'Date'], now });
  const settle = async (rounds = 40) => { for (let i = 0; i < rounds; i++) await new Promise(resolve => setImmediate(resolve)); };
  let calls = 0;
  const call = async (ghostId = 'ghost-a', kind: 'tool' | 'execution' = 'tool', outcome: PluginUsageOutcome | null = 'succeeded', callId = `usage-call-${++calls}`) => {
    const observer = usage.observe(ghostId, { revision: 'rev-1', ghost: { id: ghostId } as never }, { operation: 'echo', origin: 'user' });
    if (!observer) return null;
    observer.accepted(callId, kind, Date.now());
    await settle();
    if (outcome) {
      observer.settled(callId, outcome);
      await settle();
    }
    return callId;
  };
  const subject = (ghostId: string) => String(db.prepare('SELECT id FROM plugin_usage_subjects WHERE ghost_id = ?').pluck().get(ghostId));
  return {
    state, requests, settingsFile, profile, usage, settle, call, settings,
    recorded: (ghostId: string, kind: PluginUsageEntryKind, source: PluginUsageSource) =>
      usage.reportRecorded(ghostId, identities.get(ghostId)!, subject(ghostId), kind, source),
    posts: () => requests.filter(request => request.method === 'POST'),
    sent: () => requests.filter(request => request.method === 'POST').flatMap(request =>
      request.body!.buckets.map(({ kind, source, count, failedCount }) => ({ path: request.path, kind, source, count, failedCount }))),
    events: () => Number(db.prepare('SELECT COUNT(*) FROM plugin_usage_events').pluck().get()),
    async step(ms: number) {
      clock += ms;
      t.mock.timers.tick(ms);
      await settle(6);
    },
    async advance(ms = USAGE_BUCKET_WINDOW_MS) {
      for (let passed = 0; passed < ms; passed += 1_000) await this.step(1_000);
    },
    hold() { gate = Promise.withResolvers<void>(); },
    release() { const held = gate; gate = null; held?.resolve(); },
    intercept(next: (() => unknown) | null) { intercept = next; },
    sessionBoundary() { for (const listener of [...sessionListeners]) listener(); },
    sessionListeners: () => sessionListeners.size,
  };
}

for (const v3 of [false, true]) {
  test(`usage reporting: Host sends the expected tool attribution on ${v3 ? 'V3' : 'V2'}`, async t => {
    const r = await usageReportingRig(t, undefined, v3);
    await r.settings(USAGE_GRANTED);
    for (let i = 0; i < 1000; i++) await r.call('ghost-a', 'tool', i === 0 ? 'failed' : 'succeeded');
    await r.call('ghost-a', 'execution', 'succeeded');
    r.recorded('ghost-a', 'main-view', 'user');
    await r.usage.flushOnExit();
    const posts = r.posts();
    assert.equal(posts.length, 1);
    assert.equal(posts[0].body!.format, v3 ? 'usage-buckets-v3' : 'usage-buckets-v2');
    assert.deepEqual(r.sent().map(row => [row.kind, row.source, row.count, row.failedCount]).sort(), [
      ['execution', 'user', 1, undefined],
      ['main-view', 'user', 1, undefined],
      ['tool', v3 ? 'user' : 'unspecified', 1000, 1],
    ]);
  });
}

for (const v3 of [false, true]) {
  test(`usage reporting: linked inputs reuse only the synchronous target check on ${v3 ? 'V3' : 'V2'}`, async t => {
    const r = await usageReportingRig(t, undefined, v3);
    await r.settings(USAGE_GRANTED);
    const ghost = { id: 'ghost-a', manifest: { id: 'ghost-a' }, dir: '/plugins/ghost-a', namespace: null } as never;
    const pluginId = installedGhostStoragePart(ghost);
    const target = { revision: 'rev-1', ghost };
    let targetReads = 0;
    const ledger = createHostPluginInvocationLedger({
      stamp: () => [r.state.key],
      target: () => { targetReads++; return r.state.currentTarget ? target : null; },
      observe: r.usage.observe,
    });
    t.after(() => ledger.dispose());
    const root = ledger.prepareTool(ghost, 'root', 'echo')!;
    root.accepted(Date.now());
    await r.settle();
    root.settled('succeeded');
    await r.settle();
    targetReads = r.state.targetChecks = 0;
    for (let i = 0; i < 1000; i++) {
      const operationId = 'child-' + i;
      const parent = ledger.prepareInvocation(pluginId, operationId, 'root', 'tasks.send');
      ledger.acceptInvocation(pluginId, parent, operationId);
      ledger.acceptInvocation(pluginId, parent, operationId);
    }
    assert.equal(targetReads, 2000);
    assert.equal(r.state.targetChecks, 0);
    const deferred = r.usage.observe(pluginId, target, { parentId: 'root' })!;
    r.state.currentTarget = false;
    deferred.accepted('invalidated', 'execution', Date.now());
    assert.equal(r.state.targetChecks, 1);
    r.state.currentTarget = true;
    await r.usage.flushOnExit();
    const rows = r.sent();
    assert.equal(rows.find(row => row.kind === 'tool')?.count, 1);
    assert.equal(rows.find(row => row.kind === 'execution')?.count, v3 ? 1000 : undefined);
  });
}

test('usage reporting: disabled analytics skips extra target checks for linked inputs', async t => {
  const r = await usageReportingRig(t, undefined, true);
  await r.settings({ ...USAGE_GRANTED, analyticsEnabled: false });
  await r.call('ghost-a', 'tool', 'succeeded');
  const target = { revision: 'rev-1', ghost: { id: 'ghost-a' } as never };
  r.state.targetChecks = 0;
  for (let i = 0; i < 1000; i++) {
    r.usage.observe('ghost-a', target, { parentId: 'parent' })!.accepted('child-' + i, 'execution', Date.now());
  }
  await r.settle();
  assert.equal(r.state.targetChecks, 0);
  assert.equal(r.posts().length, 0);
  assert.equal(r.events(), 1);
});

test('usage reporting: one Host queue reports each dispatch once and isolates extra calls from legacy signals', async t => {
  const r = await usageReportingRig(t, undefined, true);
  await r.settings(USAGE_GRANTED);
  await r.call('ghost-a', 'tool', 'failed');
  const target = { revision: 'rev-1', ghost: { id: 'ghost-a' } as never };
  const child = r.usage.observe('ghost-a', target, { parentId: 'parent' })!;
  child.accepted('child', 'execution', Date.now());
  r.recorded('ghost-a', 'main-view', 'user');
  r.recorded('ghost-a', 'control-point', 'user');
  r.usage.reportFunctional('ghost-a', target, 'control-point', 'user');
  r.usage.reportFunctional('ghost-a', target, 'interaction', 'automatic');
  await r.settle();
  await r.usage.flushOnExit();
  const posts = r.posts();
  assert.equal(posts.length, 1);
  assert.equal(posts[0].body!.format, 'usage-buckets-v3');
  const rows = posts[0].body!.buckets;
  assert.deepEqual(rows.map(row => [row.kind, row.projection ?? 'shared', row.count, row.failedCount]).sort(), [
    ['control-point', 'legacy', 1, undefined], ['control-point', 'market', 1, undefined],
    ['execution', 'market', 1, undefined], ['interaction', 'shared', 1, undefined],
    ['main-view', 'shared', 1, undefined], ['tool', 'shared', 1, 1],
  ]);
  assert.equal(JSON.stringify(rows).includes('child'), false);
});

test('usage reporting: Host reuses unchanged consent and one approved installation for repeated dispatches', async t => {
  const r = await usageReportingRig(t, undefined, true);
  await r.settings(USAGE_GRANTED);
  const granted = JSON.stringify(USAGE_GRANTED);
  const parse = JSON.parse;
  let reads = 0;
  t.mock.method(JSON, 'parse', ((text: string, ...rest: []) => {
    if (text === granted) reads++;
    return parse(text, ...rest);
  }) as typeof JSON.parse);
  const target = { revision: 'rev-1', ghost: { id: 'ghost-a' } as never };
  const observer = r.usage.observe('ghost-a', target, { marketOnly: true, purpose: 'unclassified' })!;
  observer.accepted('private-id', 'tool', Date.now());
  observer.settled('private-id', 'failed');
  observer.settled('private-id', 'succeeded');
  observer.settled('unaccepted-id', 'failed');
  await r.settle();
  for (let i = 0; i < 1_000; i++) r.usage.reportFunctional('ghost-a', target, 'interaction', 'user');
  r.usage.reportFunctional('ghost-a', target, 'engine-turn', 'automatic');
  await r.usage.flushOnExit();
  assert.equal(r.posts().length, 1);
  const rows = r.posts()[0].body!.buckets;
  assert.deepEqual(rows.map(({ eventId, bucketStart, ...row }) => row), [
    { kind: 'tool', releaseId: 'release-ghost-a', count: 1, failedCount: 1, purpose: 'unclassified', source: 'unspecified', projection: 'market' },
    { kind: 'interaction', releaseId: 'release-ghost-a', count: 1000, purpose: 'functional', source: 'user' },
    { kind: 'engine-turn', releaseId: 'release-ghost-a', count: 1, purpose: 'functional', source: 'automatic', projection: 'market' },
  ]);
  assert.equal(r.state.identityReads, 1);
  assert.equal(reads, 1);
});

test('usage reporting: Host only sends V3 actions from a current, verified installation after renewed consent', async t => {
  const r = await usageReportingRig(t, undefined, true);
  const dispatch = (id: string, revision = 'rev-1') =>
    r.usage.reportFunctional(id, { revision, ghost: { id } as never }, 'interaction', 'user');
  await r.settings(USAGE_GRANTED);
  dispatch('ghost-a');
  await r.settle();
  await r.settings({ ...USAGE_GRANTED, analyticsEnabled: false });
  dispatch('ghost-a');
  await r.settings(USAGE_GRANTED);
  dispatch('ghost-personal');
  dispatch('ghost-unverified');
  dispatch('ghost-a', 'rev-2');
  dispatch('ghost-a');
  await r.settle();
  await r.usage.flushOnExit();
  assert.equal(r.posts().length, 1);
  assert.deepEqual(r.posts()[0].body!.buckets.map(row => [row.releaseId, row.count]), [['release-ghost-a', 1]]);
});

const byUsageKind = (a: { path: string; kind: unknown }, b: { path: string; kind: unknown }) =>
  `${a.path} ${String(a.kind)}`.localeCompare(`${b.path} ${String(b.kind)}`);

test('usage reporting: without analytics consent Host collects and sends no plugin usage, and unreadable or unpublished consent counts as none', async t => {
  const r = await usageReportingRig(t, null);
  const store = createAnalyticsPreferenceStore(() => r.settingsFile, silentLog as never);
  const everyKind = async () => {
    await r.call('ghost-a', 'tool', 'failed');
    await r.call('ghost-a', 'execution', null);
    r.recorded('ghost-a', 'main-view', 'user');
    r.recorded('ghost-a', 'control-point', 'user');
  };
  await everyKind();
  const refusals: Array<[string, () => Promise<unknown>]> = [
    ['no settings file', () => fs.rm(r.settingsFile, { force: true })],
    ['consent not accepted', () => r.settings({ privacyConsentAccepted: false, analyticsEnabled: true })],
    ['analytics turned off', () => r.settings({ privacyConsentAccepted: true, analyticsEnabled: false })],
    ['truncated file', () => r.settings('{"privacyConsentAccepted":true,"analyticsEnabled":true')],
    ['non-object file', () => r.settings('[true]')],
    ['oversized file', () => r.settings(JSON.stringify(USAGE_GRANTED) + ' '.repeat(70_000))],
    ['symlinked file', async () => {
      const real = path.join(r.profile, 'linked-settings.json');
      await fs.writeFile(real, JSON.stringify(USAGE_GRANTED));
      await fs.rm(r.settingsFile, { force: true });
      await fs.symlink(real, r.settingsFile);
    }],
    ['not a reporting build', async () => {
      await fs.rm(r.settingsFile, { force: true });
      await r.settings(USAGE_GRANTED);
      r.state.build = false;
    }],
  ];
  for (const [label, arrange] of refusals) {
    await arrange();
    await everyKind();
    await r.advance();
    r.state.build = true;
    assert.deepEqual(r.requests, [], label);
  }

  await fs.rm(r.settingsFile, { force: true });
  await r.settings({ privacyConsentAccepted: false, analyticsEnabled: true });
  const pending = (patch: Record<string, boolean>) => {
    const reached = Promise.withResolvers<void>();
    const publish = Promise.withResolvers<void>();
    const committed = store.commitAtomic({ set: patch }, {
      async beforePublish() { reached.resolve(); await publish.promise; },
    });
    return {
      reached: reached.promise,
      async finish() {
        publish.resolve();
        let done = false;
        void committed.finally(() => { done = true; }).catch(() => undefined);
        while (!done) await r.step(40);
        await committed;
      },
    };
  };
  const granting = pending({ privacyConsentAccepted: true });
  await granting.reached;
  await everyKind();
  await granting.finish();
  await r.advance();
  assert.deepEqual(r.requests, [], 'usage taken while a consent grant has not published is never collected, not even once it publishes');

  await everyKind();
  const revoking = pending({ analyticsEnabled: false });
  await revoking.reached;
  await everyKind();
  await revoking.finish();
  await everyKind();
  await r.advance();
  assert.deepEqual(r.requests, [], 'once the revocation publishes, nothing collected before it is sent and nothing after it is collected');

  await fs.rm(r.settingsFile, { force: true });
  await r.settings(USAGE_GRANTED);
  await r.call('ghost-a', 'tool', 'succeeded');
  await r.advance();
  assert.deepEqual(r.sent(), [{ path: '/api/plugins/plugin-ghost-a/usage-buckets', kind: 'tool', source: 'unspecified', count: 1, failedCount: 0 }]);
  assert.equal(r.events(), 2 * (1 + refusals.length + 4) + 1, 'the local usage table still keeps every call, as on desktop');

  const before = r.requests.length;
  r.intercept(() => r.settings({ privacyConsentAccepted: true, analyticsEnabled: false }));
  await r.call('ghost-a', 'tool', 'succeeded');
  await r.advance();
  r.intercept(null);
  await r.settings(USAGE_GRANTED);
  await r.advance();
  assert.equal(r.requests.length, before, 'turning analytics off as a send starts stops that send and drops its buckets');

  const granted = await fs.stat(r.settingsFile);
  await r.call('ghost-a', 'tool', 'succeeded');
  await r.advance(60_000);
  await r.settings({ privacyConsentAccepted: true, analyticsEnabled: false });
  await r.advance(60_000);
  await r.settings(USAGE_GRANTED);
  await fs.utimes(r.settingsFile, granted.atime, new Date(granted.mtimeMs + 120_000));
  await r.advance();
  assert.equal(r.requests.length, before, 'usage from before analytics was turned off is never sent, even when analytics is back on by the time it drains');
});

test('usage reporting: Host sends the desktop bucket fields through one reporter, never a call id, and stops on owner, realm, organization, server or write handover', async t => {
  const r = await usageReportingRig(t);
  await r.settings(USAGE_GRANTED);
  const ids = [await r.call('ghost-a', 'tool', 'failed'), await r.call('ghost-a', 'tool', 'succeeded'), await r.call('ghost-a', 'execution', null)];
  const duplicate = await r.call('ghost-a', 'tool', null, ids[1]!);
  await r.call('ghost-org', 'tool', 'succeeded');
  await r.call('ghost-elsewhere', 'tool', 'succeeded');
  r.recorded('ghost-a', 'main-view', 'user');
  r.recorded('ghost-a', 'control-point', 'user');
  r.recorded('ghost-a', 'panel', 'automatic');
  await r.advance();
  const posts = r.posts();
  assert.deepEqual(posts.map(post => [post.path, post.token]).sort(), [
    ['/api/plugins/plugin-ghost-a/usage-buckets', 'token-a'], ['/api/plugins/plugin-ghost-org/usage-buckets', 'token-a'],
  ]);
  const fields = ['bucketStart', 'count', 'eventId', 'kind', 'releaseId', 'source'];
  for (const post of posts) {
    assert.deepEqual([Object.keys(post.body!).sort(), post.body!.format], [['buckets', 'format'], 'usage-buckets-v2']);
    for (const bucket of post.body!.buckets) {
      assert.deepEqual(Object.keys(bucket).sort(), 'failedCount' in bucket ? [...fields.slice(0, 3), 'failedCount', ...fields.slice(3)] : fields);
      assert.equal(bucket.bucketStart, '2026-12-24T00:00:00.000Z');
    }
  }
  const wire = JSON.stringify(posts.map(post => post.body));
  for (const id of [...ids, duplicate]) assert.equal(wire.includes(id!), false, 'call ids stay in the local table');
  assert.doesNotMatch(wire, /call_?id/i);
  assert.deepEqual(r.sent().sort(byUsageKind), [
    { path: '/api/plugins/plugin-ghost-a/usage-buckets', kind: 'control-point', source: 'user', count: 1, failedCount: undefined },
    { path: '/api/plugins/plugin-ghost-a/usage-buckets', kind: 'execution', source: 'user', count: 1, failedCount: undefined },
    { path: '/api/plugins/plugin-ghost-a/usage-buckets', kind: 'main-view', source: 'user', count: 1, failedCount: undefined },
    { path: '/api/plugins/plugin-ghost-a/usage-buckets', kind: 'panel', source: 'automatic', count: 1, failedCount: undefined },
    { path: '/api/plugins/plugin-ghost-a/usage-buckets', kind: 'tool', source: 'unspecified', count: 2, failedCount: 1 },
    { path: '/api/plugins/plugin-ghost-org/usage-buckets', kind: 'tool', source: 'unspecified', count: 1, failedCount: 0 },
  ]);

  const dropped: Array<[string, () => void, () => void]> = [
    ['owner', () => { r.state.userId = 'owner-b'; }, () => { r.state.userId = 'owner-a'; }],
    ['signed out', () => { r.state.authenticated = false; }, () => { r.state.authenticated = true; }],
    ['realm', () => { r.state.realm = 'cn'; }, () => { r.state.realm = 'global'; }],
    ['server root', () => { r.state.root = 'https://plugins-next.test/'; }, () => { r.state.root = `${USAGE_SERVER}/`; }],
    ['write handover', () => { r.state.writable = false; }, () => { r.state.writable = true; }],
    ['owner generation or hold', () => { r.state.key = `${r.state.key}+`; }, () => {}],
  ];
  for (const [label, change, restore] of dropped) {
    const before = r.posts().length;
    await r.call('ghost-a');
    await r.call('ghost-org');
    change();
    await r.advance();
    restore();
    await r.advance();
    assert.equal(r.posts().length, before, `${label}: buckets collected before the change are dropped, never sent later`);
  }

  const before = r.posts().length;
  await r.call('ghost-a');
  await r.call('ghost-org');
  r.state.org = 'org-b';
  await r.advance();
  assert.deepEqual(r.posts().slice(before).map(post => post.path), ['/api/plugins/plugin-ghost-a/usage-buckets'],
    'an organization bucket never goes out under another organization');
  r.state.org = 'org-a';
  await r.advance();
  assert.deepEqual(r.posts().slice(before).map(post => post.path),
    ['/api/plugins/plugin-ghost-a/usage-buckets', '/api/plugins/plugin-ghost-org/usage-buckets']);

  const cuts: Array<[string, () => void | Promise<void>, boolean]> = [
    ['hold', () => r.usage.invalidateReporting(), true],
    ['write lost without a hold', () => { r.state.writable = false; }, false],
    ['app session boundary', () => r.sessionBoundary(), true],
    ['close', () => r.usage.close(), true],
  ];
  for (const [label, cut, aborts] of cuts) {
    r.state.writable = true;
    const sent = r.posts().length;
    r.hold();
    await r.call('ghost-a');
    await r.advance();
    const inflight = r.posts().at(-1)!;
    assert.equal(r.posts().length, sent + 1, label);
    await cut();
    await r.settle();
    assert.equal(inflight.aborted === true, aborts, `${label}: a hold, a session boundary or close aborts the in-flight request at once`);
    r.release();
    await r.settle();
    r.state.writable = true;
    await r.advance();
    await r.advance();
    assert.equal(r.posts().length, sent + 1, `${label}: the cut buckets are not sent again`);
  }
  assert.equal(await r.call('ghost-a'), null, 'a closed usage core no longer meters');
  assert.equal(r.sessionListeners(), 0, 'a closed usage core stops listening for session boundaries');
});

test('usage reporting: one admission reads the consent file once and carries the identity that read granted', () => {
  const reads: Array<string | null> = [];
  let consent: string | null = 'file-1';
  let authenticated = true;
  const reporting = createHostPluginUsageReporting('owner-a', {
    api: {} as never, serverRoot: () => USAGE_SERVER,
    account: () => ({ authenticated, userId: 'owner-a', realm: 'global', organizationId: null, token: 'token-a' }),
    consent() { reads.push(consent); return consent; },
  });
  const granted = reporting.scope();
  assert.deepEqual([reads, granted?.includes('file-1')], [['file-1'], true]);
  consent = null;
  assert.equal(reporting.scope(), null, 'a refused read never falls back to the identity granted before');
  consent = 'file-2';
  authenticated = false;
  assert.equal(reporting.scope(), null, 'a signed-out account is refused without reading consent');
  authenticated = true;
  const rewritten = reporting.scope();
  assert.deepEqual([reads, rewritten?.includes('file-2'), rewritten === granted], [['file-1', null, 'file-2'], true, false]);
});

test('usage reporting: a consent file rewritten while it is being read counts as no consent', async t => {
  const cleanup = lifoCleanup(t);
  const profile = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-usage-consent-')));
  cleanup.after(() => fs.rm(profile, { recursive: true, force: true }));
  const file = path.join(profile, 'analytics-settings.json');
  const granted = JSON.stringify(USAGE_GRANTED);
  await fs.writeFile(file, granted);
  const consent = createHostAnalyticsConsent(profile, () => true);
  const first = consent();
  assert.ok(first);
  const parse = JSON.parse;
  let rewrite: (() => void) | null = null;
  t.mock.method(JSON, 'parse', ((text: string, ...rest: []) => {
    const next = text === granted ? rewrite : null;
    if (next) {
      rewrite = null;
      next();
    }
    return parse(text, ...rest);
  }) as typeof JSON.parse);
  const replace = (text: string) => {
    writeFileSync(`${file}.next`, text);
    renameSync(`${file}.next`, file);
  };
  for (const [label, text] of [['revoked', JSON.stringify({ ...USAGE_GRANTED, analyticsEnabled: false })], ['granted again', granted]] as const) {
    replace(granted);
    rewrite = () => replace(text);
    assert.equal(consent(), null, `${label}: the value read belongs to a file that is no longer there`);
    assert.equal(rewrite, null, `${label}: the rewrite must land between the read and the second identity check`);
    const next = consent();
    assert.equal(next !== null, text === granted, label);
    assert.notEqual(next, first, label);
  }
});

function usageBucketClock(t: TestContext) {
  const now = performance.now.bind(performance);
  const wall = Date.now.bind(Date);
  const arm = globalThis.setTimeout;
  const disarm = globalThis.clearTimeout;
  const armed = new Map<unknown, () => void>();
  let offset = 0;
  let wallOffset = Date.parse('2026-12-24T00:00:00.000Z') - wall();
  t.mock.method(Date, 'now', () => wall() + wallOffset);
  t.mock.method(performance, 'now', () => now() + offset);
  t.mock.method(globalThis, 'setTimeout', ((run: () => void, delay?: number, ...args: []) => {
    const timer = arm(run, delay, ...args);
    if (delay !== undefined && delay > PLUGIN_USAGE_BUCKET_MS - 1_000 && delay <= PLUGIN_USAGE_BUCKET_MS + 30_000) armed.set(timer, run);
    return timer;
  }) as typeof setTimeout);
  t.mock.method(globalThis, 'clearTimeout', ((timer: NodeJS.Timeout) => { armed.delete(timer); disarm(timer); }) as typeof clearTimeout);
  return {
    armed: () => armed.size,
    async elapse() {
      offset += USAGE_BUCKET_WINDOW_MS;
      const current = wall() + wallOffset;
      wallOffset += (Math.floor(current / PLUGIN_USAGE_BUCKET_MS) + 1) * PLUGIN_USAGE_BUCKET_MS - current;
      for (const [timer, run] of [...armed]) {
        armed.delete(timer);
        disarm(timer as NodeJS.Timeout);
        run();
      }
      for (let i = 0; i < 200; i++) await new Promise(resolve => setImmediate(resolve));
    },
  };
}

async function reportingTargetQueue(t: TestContext, extra: Parameters<typeof boundTargetQueue>[1] = {}) {
  const f = await boundTargetQueue(t, extra);
  await servePluginEndpoint(f, USAGE_SERVER);
  useEnv(f.cleanup, 'XDT_TAPDB_DEV', '1');
  await fs.writeFile(path.join(f.runtime.profileDir, 'analytics-settings.json'), JSON.stringify(USAGE_GRANTED));
  const manifest = readInstalledGhostManifestSnapshot(f.installed.get('query-full')!.dir, GHOST_INSTALL_MANIFEST_MAX_BYTES);
  assert.ok(manifest.ok);
  const record: PluginMarketInstallationRecord = {
    pluginId: 'plugin-query-full', ghostId: 'query-full', releaseId: 'release-query-full', version: '1.0.0', sha256: 'fixture',
    scope: 'public', organizationId: null, source: 'market', installed: true, updatedAt: '2026-12-25T00:00:00.000Z',
    serverRoot: USAGE_SERVER, rawManifestSha256: manifest.snapshot.rawManifestSha256,
  };
  const { api, requests } = usageMarket(() => USAGE_SERVER);
  const served = { ...f.runtime, identity: { ...f.runtime.identity, marketInstallation: () => record } };
  const services: HostPluginInvocationServices = { taskWriteAdmission: f.taskWriteAdmission, ...SIGNED_OUT };
  assert.ok(bindPluginInvocations(services, { plugins: () => served, market: api }));
  Object.assign(services, {
    account: { authenticated: true, realm: 'global' }, accountUser: { id: f.ownerId, orgId: null }, currentSessionToken: 'token-a',
  });
  return {
    ...f,
    reported: () => requests.filter(request => request.method === 'POST').map(request => {
      assert.deepEqual([request.path, request.token], ['/api/plugins/plugin-query-full/usage-buckets', 'token-a']);
      return request.body!.buckets.map(({ kind, count }) => [kind, count]);
    }),
    metered: () => Number(f.db.prepare('SELECT count(*) FROM plugin_usage_events').pluck().get()),
  };
}

test('usage reporting: a note cut by a hold at acceptance never reports its failed terminal and never counts twice, and unsent buckets die with the hold, the owner or the write right', async t => {
  t.after(() => commitVolatileAppSession('local', null, true));
  const clock = usageBucketClock(t);
  for (const [bucket, cutBy] of [['unsent', 'hold'], ['sent', 'hold'], ['unsent', 'next owner'],
    ['unsent', 'lost write right'], ['unsent', 'owner generation without a hold'], ['unsent', 'owner session without a hold']] as const) {
    const label = `${bucket} bucket, ${cutBy}`;
    const f = await reportingTargetQueue(t);
    let page = f.pages.get('query-full')!;
    const target = { kind: 'task', id: f.taskId };
    const call = (body: object) => page.send('send', { type: 'targets-request', ...body }) as Promise<{ ok: boolean; data: any }>;
    let turns = 0;
    f.maker.onSent(() => { turns++; });
    const terminal = () => (JSON.parse((f.db.prepare(`SELECT payload FROM plugin_task_requests
      WHERE operation = 'target' AND request_key = 'old'`).get() as { payload: string }).payload) as { terminal?: object }).terminal;
    assert.equal((await call({ kind: 'send', requestKey: 'first', target, text: 'First note' })).ok, true, label);
    await waitUntil(() => turns === 1, `${label}: the first note must start a turn`);
    const live = f.maker.getSession(f.taskId)!;
    assert.equal((await call({ kind: 'send', requestKey: 'old', target, text: 'Old note' })).data.delivery, 'queue', label);
    await waitUntil(() => f.metered() === 2 && clock.armed() === 1, `${label}: both sends must be metered into one waiting bucket`);
    const before = bucket === 'sent' ? [[['execution', 2]]] : [];
    if (bucket === 'sent') {
      await clock.elapse();
      await waitUntil(() => f.reported().length === 1, `${label}: the bucket must go out before the hold`);
    }
    assert.deepEqual(f.reported(), before, label);

    if (cutBy === 'lost write right' || cutBy === 'owner generation without a hold' || cutBy === 'owner session without a hold') {
      const session = cutBy === 'owner session without a hold';
      if (session) commitVolatileAppSession('cloud', 'next-owner');
      else if (cutBy === 'lost write right') f.state.writable = false;
      else f.state.generation++;
      assert.equal(clock.armed(), session ? 0 : 1, `${label}: only a session change drops the waiting bucket before it is due`);
      await clock.elapse();
      assert.deepEqual([f.reported(), clock.armed()], [[], 0], label);
      if (session) commitVolatileAppSession('local', null, true);
      else if (cutBy === 'lost write right') f.state.writable = true;
      else f.state.generation--;
      await clock.elapse();
      assert.deepEqual([f.reported(), clock.armed(), f.metered()], [[], 0, 2], `${label}: the old bucket stays dropped once the first owner is back`);
      await f.queue.dispose();
      await f.runtime.close();
      continue;
    }
    let armedAtHold: number | undefined;
    f.state.onReceiptRead = () => {
      f.queue.holdForDesktop(HOLD_MESSAGE);
      f.runtime.pauseForDesktop(HOLD_MESSAGE);
      armedAtHold = clock.armed();
    };
    live.emit({ type: 'done', data: { status: 'completed' } });
    await waitUntil(async () => (await f.queue.getProjection(f.taskId)).error === 'Plugin target delivery is no longer authorized',
      `${label}: the hold must cut the acceptance`);
    assert.equal(armedAtHold, 0, `${label}: the hold must drop the waiting bucket at once`);
    await waitUntil(() => !f.queue.isTurnRunning(f.taskId), `${label}: the held task must go idle`);
    await clock.elapse();
    assert.deepEqual([f.reported(), terminal()], [before, undefined], label);

    if (cutBy === 'next owner') {
      commitVolatileAppSession('cloud', 'next-owner');
      f.state.generation++;
      await f.queue.releaseDesktopHold().catch(() => false);
      await f.runtime.resumeAfterDesktop().catch(() => false);
      await clock.elapse();
      assert.deepEqual([f.reported(), clock.armed(), f.metered(), terminal()], [[], 0, 2, undefined], label);
      await f.runtime.close();
      await f.queue.dispose();
      commitVolatileAppSession('local', null, true);
      continue;
    }
    assert.equal(await f.queue.releaseDesktopHold(), true, label);
    const restarted = f.sandbox.waitForPage(f.sandbox.pages.length + 1);
    assert.equal(await f.runtime.resumeAfterDesktop(), true, label);
    page = await restarted;
    await waitUntil(() => terminal() !== undefined, `${label}: the resumed owner must settle the cut note`);
    assert.deepEqual(terminal(), { instanceId: live.instanceId, generation: live.generation, outcome: 'failed' }, label);
    assert.equal((await call({ kind: 'get', requestKey: 'old' })).data.settled, true, label);
    assert.equal((await call({ kind: 'send', requestKey: 'old', target, text: 'Old note' })).data.accepted, true, label);
    await clock.elapse();
    assert.deepEqual([f.reported(), clock.armed(), f.metered(), turns], [before, 0, 2, 1],
      `${label}: neither the recovered terminal nor a replay of the same key is usage`);

    await f.queue.resume(f.taskId);
    assert.equal((await call({ kind: 'send', requestKey: 'old-again', target, text: 'Old note' })).ok, true, label);
    await waitUntil(() => turns === 2 && f.metered() === 3 && clock.armed() === 1, `${label}: a new key must deliver and meter once`);
    f.maker.getSession(f.taskId)!.emit({ type: 'done', data: { status: 'completed' } });
    await waitUntil(() => !f.queue.isTurnRunning(f.taskId), `${label}: the new note must finish`);
    await clock.elapse();
    await waitUntil(() => f.reported().length === before.length + 1, `${label}: the new note must be reported`);
    assert.deepEqual([f.reported(), f.metered()], [[...before, [['execution', 1]]], 3], label);
    await f.queue.dispose();
    await f.runtime.close();
  }
  assertSlowFsObserved(t);
});

test('usage reporting: a note opened in its own worktree counts once, one that fails or is cut by a hold or an owner change counts nothing, and after a hold only a worktree whose task was never saved is taken back', async t => {
  t.after(() => commitVolatileAppSession('local', null, true));
  const clock = usageBucketClock(t);
  for (const cutBy of ['hold before the task is saved', 'hold while the task is saved', 'hold at acceptance', 'next owner'] as const) {
    let checkedOut: (() => void) | undefined;
    const f = await reportingTargetQueue(t, {
      worktrees: lifecycle => ({
        ...lifecycle,
        async createWorktree(request, options) {
          const result = await lifecycle.createWorktree(request, options);
          const next = checkedOut;
          checkedOut = undefined;
          next?.();
          return result;
        },
      }),
    });
    const r = targetRepository(f);
    const owned = () => r.entries().map(entry => entry.sessionId).sort();
    const usage = () => [f.metered(), clock.armed(), f.reported()];
    const [first, twin] = await Promise.all([r.send('fresh'), r.send('fresh')]);
    assert.equal(first.ok, true, JSON.stringify(first));
    assert.deepEqual(twin, first, cutBy);
    const saved = String(first.data.taskId);
    const finish = async () => {
      f.maker.getSession(saved)!.emit({ type: 'done', data: { status: 'completed' } });
      await waitUntil(() => !f.queue.isTurnRunning(saved), `${cutBy}: the running note must finish`);
    };
    await waitUntil(() => f.maker.getSession(saved)?.sent.length === 1, `${cutBy}: the note must start the worktree task`);
    assert.equal((await r.send('no-base', { baseRef: 'origin/absent' })).error?.code, 'WORKTREE_UNAVAILABLE', cutBy);
    await waitUntil(() => f.metered() === 1 && clock.armed() === 1, `${cutBy}: the opened worktree must be metered once`);
    await clock.elapse();
    await waitUntil(() => f.reported().length === 1, `${cutBy}: the opened worktree must be reported`);
    assert.deepEqual(await r.send('fresh'), first, cutBy);
    await clock.elapse();
    let counted: unknown[] = [1, 0, [[['execution', 1]]]];
    assert.deepEqual([usage(), owned()], [counted, [saved]], `${cutBy}: neither a twin, a replay nor a failed checkout is another use`);

    const hold = () => {
      f.queue.holdForDesktop(HOLD_MESSAGE);
      f.runtime.pauseForDesktop(HOLD_MESSAGE);
    };
    const cut = { target: { kind: 'project', id: r.repo }, useWorktree: true as boolean | undefined };
    if (cutBy === 'hold at acceptance') {
      Object.assign(cut, { target: { kind: 'task', id: saved }, route: undefined, useWorktree: undefined });
      assert.equal((await r.send('cut', cut)).data.delivery, 'queue');
      await waitUntil(() => f.metered() === 2 && clock.armed() === 1, 'the queued note must be metered once');
      await clock.elapse();
      await waitUntil(() => f.reported().length === 2, 'the queued note must be reported before the hold');
      counted = [2, 0, [[['execution', 1]], [['execution', 1]]]];
      f.state.onReceiptRead = hold;
      f.maker.getSession(saved)!.emit({ type: 'done', data: { status: 'completed' } });
      await waitUntil(async () => (await f.queue.getProjection(saved)).error === 'Plugin target delivery is no longer authorized',
        'the hold must cut the acceptance');
      await waitUntil(() => !f.queue.isTurnRunning(saved), 'the held task must go idle');
    } else {
      await finish();
      if (cutBy === 'hold while the task is saved') f.state.onInsert = () => { f.state.onInsert = hold; };
      else checkedOut = cutBy === 'next owner' ? () => { commitVolatileAppSession('cloud', 'next-owner'); f.state.generation++; } : hold;
      assert.equal((await r.send('cut').catch(() => ({ ok: false }))).ok, false, cutBy);
    }
    const cutTask = r.taskOf('cut');
    const present = [...new Set([saved, cutTask])].sort();
    assert.deepEqual([usage(), owned()], [counted, present], cutBy);
    const kept = cutBy === 'hold before the task is saved' ? [saved] : present;

    if (cutBy === 'next owner') {
      assert.throws(f.bind, /PLUGIN_OWNER_CHANGED/);
    } else {
      const lost = randomUUID();
      await createPluginTargetStore(f.dbClient, () => {}).reserve({
        id: 'plugin-target:lost', pluginId: installedGhostStoragePart(f.installed.get('query-full')!), requestKey: 'lost', hash: 'v2:lost',
        taskId: lost, target: { kind: 'project', id: r.repo }, approvalRevision: 'any', status: 'pending',
      });
      const exited = await f.worktrees!.createWorktree({ sessionId: lost, baseRepo: r.repo, name: 'process-exited', sourceBranch: 'main' },
        { awaitFullCheckout: true, assertWriteAllowed() {} });
      assert.equal(exited.ok, true, JSON.stringify(exited));
      assert.equal(r.entries().at(-1)!.sessionId, lost, 'recovery must reach the lost worktree after every other one');
      assert.equal(await f.queue.releaseDesktopHold(), true, cutBy);
      const restarted = f.sandbox.waitForPage(f.sandbox.pages.length + 1);
      assert.equal(await f.runtime.resumeAfterDesktop(), true, cutBy);
      const page = await restarted;
      await waitUntil(() => !owned().includes(lost), `${cutBy}: the resumed owner must take back a worktree whose task was never saved`,
        WORKTREE_RECLAIM_WAIT_MS);
      const send = (requestKey: string, extra: object = {}) => page.send('send', { type: 'targets-request', kind: 'send', requestKey,
        target: { kind: 'project', id: r.repo }, text: `Work on ${requestKey}`, route: f.route, useWorktree: true, ...extra,
      }) as Promise<{ ok: boolean; data: { accepted?: boolean }; error?: { code: string } }>;
      const replayed = await send('cut', cut);
      assert.deepEqual([replayed.error?.code, replayed.data?.accepted],
        cutBy === 'hold at acceptance' ? [undefined, true] : ['DELIVERY_UNCERTAIN', undefined], cutBy);
      assert.deepEqual((await send('fresh')).data, first.data, cutBy);
    }
    await clock.elapse();
    assert.deepEqual([owned(), r.trees().length, usage()], [kept, kept.length, counted],
      `${cutBy}: only unsaved worktrees go, and neither a cut note nor its replay is another use`);
    assert.equal(existsSync(r.row(saved).worktreePath!), true, cutBy);
    assert.equal(r.row(cutTask).worktreePath !== undefined, kept.includes(cutTask) && cutBy !== 'next owner', cutBy);
    if (cutBy === 'next owner') commitVolatileAppSession('local', null, true);
    await f.queue.dispose();
    await f.runtime.close();
  }
  assertSlowFsObserved(t);
});

function targetRepository(f: Awaited<ReturnType<typeof boundTargetQueue>>) {
  const root = path.join(f.profile, 'target-repositories');
  const origin = path.join(root, 'origin.git');
  const repo = normalizeWorkingDirForStorage(path.join(root, 'app'))!;
  mkdirSync(repo, { recursive: true });
  const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'user.name=Test',
    '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', ...args],
  { cwd, encoding: 'utf8', stdio: 'pipe' }).trim();
  git(root, 'init', '-q', '--bare', '-b', 'main', origin);
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'config', 'core.autocrlf', 'false');
  writeFileSync(path.join(repo, 'app.txt'), 'main\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-q', '-m', 'main');
  git(repo, 'checkout', '-q', '-b', 'topic');
  writeFileSync(path.join(repo, 'app.txt'), 'topic\n');
  git(repo, 'commit', '-q', '-am', 'topic');
  git(repo, 'remote', 'add', 'origin', origin);
  git(repo, 'push', '-q', 'origin', 'main', 'topic');
  git(repo, 'checkout', '-q', 'main');
  git(repo, 'branch', '-q', '-D', 'topic');
  f.db.prepare('INSERT INTO recent_workdirs (path, last_used_at) VALUES (?, ?)').run(repo, 8000);
  const original = () => [git(repo, 'rev-parse', 'HEAD'), git(repo, 'branch', '--show-current'),
    git(repo, 'status', '--porcelain', '--untracked-files=no'), readFileSync(path.join(repo, 'app.txt'), 'utf8')];
  const before = original();
  const trees = () => git(repo, 'worktree', 'list', '--porcelain').split('\n')
    .filter(line => line.startsWith('worktree ')).map(line => line.slice(9)).filter(tree => tree !== repo);
  const branches = () => git(repo, 'branch', '--format=%(refname:short)').split('\n').filter(name => name !== 'main');
  return {
    repo, origin, git, trees, branches,
    entries: () => readWorktreesForRead(f.profile),
    clean: () => ({ trees: trees(), branches: branches(), entries: readWorktreesForRead(f.profile), untouched: isDeepStrictEqual(original(), before) }),
    send: (requestKey: string, extra: object = {}) => f.call({
      kind: 'send', requestKey, target: { kind: 'project', id: repo }, text: `Work on ${requestKey}`, route: f.route, useWorktree: true, ...extra,
    }),
    row: (id: unknown) => ({ ...f.db.prepare(`SELECT working_dir AS workingDir, worktree_path AS worktreePath, project_dir AS projectDir,
      workspace_kind AS workspace FROM sessions WHERE id = ?`).get(id) as Record<string, string> }),
    taskOf: (requestKey: string) => (f.db.prepare(`SELECT json_extract(payload, '$.taskId') AS id FROM plugin_task_requests
      WHERE operation = 'target' AND request_key = ?`).get(requestKey) as { id: string }).id,
  };
}

const NOTHING_LEFT = { trees: [], branches: [], entries: [], untouched: true };

test('targets-request opens each project task in its own managed worktree from the requested base and reports a stale one', async t => {
  const f = await boundTargetQueue(t, { worktrees: lifecycle => lifecycle });
  const r = targetRepository(f);
  const topic = r.git(r.repo, 'rev-parse', 'refs/remotes/origin/topic');

  const [first, twin] = await Promise.all([r.send('fresh', { baseRef: ' origin/topic ' }), r.send('fresh', { baseRef: ' origin/topic ' })]);
  assert.equal(first.ok, true, JSON.stringify(first));
  assert.deepEqual(twin, first);
  assert.deepEqual(first.data, { taskId: first.data.taskId, accepted: true, delivery: 'queue' });
  const [tree] = r.trees();
  assert.deepEqual([r.trees().length, r.entries().map(entry => entry.sessionId)], [1, [first.data.taskId]]);
  assert.deepEqual(r.row(first.data.taskId), { workingDir: tree, worktreePath: tree, projectDir: r.repo, workspace: 'project' });
  assert.deepEqual([r.git(tree!, 'rev-parse', 'HEAD'), readFileSync(path.join(tree!, 'app.txt'), 'utf8')], [topic, 'topic\n']);
  await waitUntil(() => f.maker.getSession(String(first.data.taskId))?.sent.length === 1, 'the note must start the worktree task');
  assert.equal(f.maker.getSession(String(first.data.taskId))!.workDir, tree);
  assert.deepEqual(await r.send('fresh', { baseRef: 'origin/topic' }), first);
  assert.equal((await r.send('fresh', { baseRef: 'origin/main' })).error?.code, 'REQUEST_KEY_CONFLICT');
  assert.equal((await r.send('fresh', { useWorktree: false })).error?.code, 'REQUEST_KEY_CONFLICT');
  assert.equal(r.trees().length, 1);

  const nested = normalizeWorkingDirForStorage(path.join(r.repo, 'packages', 'web'))!;
  mkdirSync(nested, { recursive: true });
  f.db.prepare('INSERT INTO recent_workdirs (path, last_used_at) VALUES (?, ?)').run(nested, 7000);
  const inner = await r.send('nested', { target: { kind: 'project', id: nested } });
  assert.equal(inner.ok, true, JSON.stringify(inner));
  assert.deepEqual([r.row(inner.data.taskId).projectDir, r.trees().length], [nested, 2]);

  r.git(r.origin, 'update-ref', '-d', 'refs/heads/topic');
  const gone = await r.send('gone', { baseRef: 'origin/topic' });
  assert.equal(gone.data.worktreeBaseStaleReason, 'not-on-remote', JSON.stringify(gone));
  r.git(r.repo, 'remote', 'set-url', 'origin', path.join(f.profile, 'missing.git'));
  const offline = await r.send('offline', { baseRef: 'origin/topic' });
  assert.equal(offline.data.worktreeBaseStaleReason, 'fetch-failed', JSON.stringify(offline));
  const implicit = await r.send('implicit');
  assert.deepEqual(implicit.data, { taskId: implicit.data.taskId, accepted: true, delivery: 'queue' });
  for (const [requestKey, reply, extra] of [['gone', gone, { baseRef: 'origin/topic' }], ['offline', offline, { baseRef: 'origin/topic' }], ['implicit', implicit, {}]] as const) {
    assert.deepEqual(await r.send(requestKey, extra), reply, requestKey);
    const read = (await f.call({ kind: 'get', requestKey })).data;
    assert.deepEqual([read.status, read.taskId, read.worktreeBaseStaleReason],
      ['accepted', reply.data.taskId, reply.data.worktreeBaseStaleReason], requestKey);
    const own = r.row(reply.data.taskId);
    assert.equal(r.git(own.workingDir!, 'rev-parse', 'HEAD'), requestKey === 'implicit' ? r.git(r.repo, 'rev-parse', 'HEAD') : topic, requestKey);
  }
  assert.deepEqual([r.trees().length, new Set(r.trees()).size, r.clean().untouched], [5, 5, true]);
  assertSlowFsObserved(t);
});

test('targets-request reports a worktree it cannot create and never starts the task in the project folder', async t => {
  const f = await boundTargetQueue(t, { worktrees: lifecycle => lifecycle });
  const r = targetRepository(f);
  const plain = normalizeWorkingDirForStorage(path.join(f.profile, 'plain-project'))!;
  await fs.mkdir(plain);
  f.db.prepare('INSERT INTO recent_workdirs (path, last_used_at) VALUES (?, ?)').run(plain, 9000);
  const opened = f.db.prepare('SELECT count(*) AS n FROM sessions').get();
  for (const [requestKey, extra] of [
    ['no-base', { baseRef: 'origin/absent' }],
    ['no-repository', { target: { kind: 'project', id: plain } }],
  ] as const) {
    const failed = await r.send(requestKey, extra);
    assert.equal(failed.error?.code, 'WORKTREE_UNAVAILABLE', JSON.stringify(failed));
    assert.equal((await r.send(requestKey, extra)).error?.code, 'DELIVERY_UNCERTAIN', requestKey);
  }
  assert.deepEqual([r.clean(), f.db.prepare('SELECT count(*) AS n FROM sessions').get(), f.maker.sessions.size], [NOTHING_LEFT, opened, 0]);
  assert.deepEqual(await fs.readdir(plain), []);
  assertSlowFsObserved(t);
});

test('targets-request takes back the worktree of a project task that was never saved and keeps the one that was', async t => {
  let created: ((sessionId: string) => unknown) | undefined;
  let removing: (() => Promise<void>) | undefined;
  const f = await boundTargetQueue(t, {
    worktrees: lifecycle => ({
      ...lifecycle,
      async discardPrecreatedWorktree(sessionId, worktreePath, options) {
        assert.equal(options?.reclaimOrphanedRuntimeLeases, true);
        await removing?.();
        return lifecycle.discardPrecreatedWorktree(sessionId, worktreePath, options);
      },
      async createWorktree(request, options) {
        assert.equal(options?.awaitFullCheckout, true);
        const result = await lifecycle.createWorktree(request, options);
        const next = created;
        created = undefined;
        await next?.(request.sessionId);
        return result;
      },
    }),
  });
  const r = targetRepository(f);
  const pluginId = installedGhostStoragePart(f.installed.get('query-full')!);
  for (const [requestKey, code, change, replay] of [
    ['cancelled', 'SUPERSEDED', () => f.call({ kind: 'cancel', requestKey: 'cancelled' }), 'SUPERSEDED'],
    ['removed', 'TARGET_UNAVAILABLE', () => f.db.prepare('DELETE FROM recent_workdirs WHERE path = ?').run(r.repo), 'DELIVERY_UNCERTAIN'],
    ['lowered', 'PERMISSION_DENIED', () => writePluginTaskConfig(pluginId, { permissionMode: 'ask' }), 'DELIVERY_UNCERTAIN'],
  ] as const) {
    f.db.prepare('INSERT OR IGNORE INTO recent_workdirs (path, last_used_at) VALUES (?, ?)').run(r.repo, 8000);
    writePluginTaskConfig(pluginId, { permissionMode: 'auto' });
    let seen = 0;
    created = sessionId => {
      seen = r.entries().filter(entry => entry.sessionId === sessionId && existsSync(entry.path)).length;
      return change();
    };
    const extra = { baseRef: 'origin/topic', ...(requestKey === 'lowered' ? { permissionMode: 'auto' } : {}) };
    const stopped = await r.send(requestKey, extra);
    assert.deepEqual([stopped.error?.code, seen], [code, 1], `${requestKey} ${JSON.stringify(stopped)}`);
    assert.deepEqual([r.clean(), r.row(r.taskOf(requestKey))], [NOTHING_LEFT, {}], requestKey);
    if (requestKey === 'removed') f.db.prepare('INSERT INTO recent_workdirs (path, last_used_at) VALUES (?, ?)').run(r.repo, 8000);
    assert.equal((await r.send(requestKey, extra)).error?.code, replay, requestKey);
  }

  let lock = '';
  let locked = false;
  created = async sessionId => {
    const entry = r.entries().find(item => item.sessionId === sessionId)!;
    lock = path.join(os.tmpdir(), `cindy-worktree-${process.getuid?.() ?? 0}-${worktreeResourceId(await physicalWorktreeKey(entry.path))}.lock`);
    assert.equal(existsSync(lock), false);
  };
  f.state.onInsert = () => { f.state.onInsert = () => { locked = existsSync(lock); f.state.generation++; }; };
  assert.equal((await r.send('saved')).ok, false);
  assert.equal(locked, true, 'the task must be saved while its worktree is locked against removal');
  const saved = r.taskOf('saved');
  const [tree] = r.trees();
  assert.deepEqual([r.row(saved).worktreePath, r.entries().map(entry => entry.sessionId)], [tree, [saved]]);
  const lost = randomUUID();
  await createPluginTargetStore(f.dbClient, () => {}).reserve({
    id: 'plugin-target:lost', pluginId, requestKey: 'lost', hash: 'v2:lost', taskId: lost,
    target: { kind: 'project', id: r.repo }, approvalRevision: 'any', status: 'pending',
  });
  const exited = await f.worktrees!.createWorktree(
    { sessionId: lost, baseRepo: r.repo, name: 'process-exited', sourceBranch: 'main' },
    { awaitFullCheckout: true, assertWriteAllowed() {} });
  assert.equal(exited.ok, true, JSON.stringify(exited));
  assert.equal(r.trees().length, 2);
  const reached = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  removing = () => { reached.resolve(); return release.promise; };
  f.bind();
  await reached.promise;
  let disabled = false;
  void f.runtime.setEnabled(pluginId, false).then(() => { disabled = true; });
  await waitUntil(() => disabled, 'turning a plugin off must not wait for worktree cleanup');
  f.queue.holdForDesktop(HOLD_MESSAGE);
  f.runtime.pauseForDesktop(HOLD_MESSAGE);
  assert.equal(await f.queue.releaseDesktopHold(), true);
  let resumed = false;
  const resuming = f.runtime.resumeAfterDesktop().then(ok => { resumed = true; return ok; });
  for (let i = 0; i < 200; i++) await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual([resumed, r.trees().length], [false, 2], 'a hold must wait for the removal that already started');
  removing = undefined;
  release.resolve();
  assert.equal(await resuming, true);
  await waitUntil(() => r.entries().length === 1 && r.branches().length === 1, 'the next start must take back a worktree whose task was never saved',
    WORKTREE_RECLAIM_WAIT_MS);
  assert.deepEqual([r.trees(), r.entries().map(entry => entry.sessionId)], [[tree], [saved]]);
  assertSlowFsObserved(t);
});

test('targets-request leaves a worktree cut by a profile hold untouched until the same owner resumes', async t => {
  for (const phase of ['checkout', 'created'] as const) {
    let cut: (() => void) | undefined;
    let interrupted: boolean | undefined;
    const f = await boundTargetQueue(t, {
      worktrees: lifecycle => ({
        ...lifecycle,
        async createWorktree(request, options) {
          const fire = () => {
            const next = cut;
            cut = undefined;
            if (!next) return;
            next();
            interrupted = options?.signal?.aborted;
          };
          const result = await lifecycle.createWorktree(request, { ...options, assertWriteAllowed() {
            if (phase === 'checkout' && r.entries().some(entry => existsSync(path.join(entry.path, '.git')))) fire();
            options?.assertWriteAllowed?.();
          } });
          if (phase === 'created') fire();
          return result;
        },
      }),
    });
    const r = targetRepository(f);
    cut = () => {
      f.queue.holdForDesktop(HOLD_MESSAGE);
      f.runtime.pauseForDesktop(HOLD_MESSAGE);
    };
    const stopped = await r.send('held', { baseRef: 'origin/topic' }).catch(error => ({ ok: false, error }));
    assert.deepEqual([stopped.ok, interrupted], [false, true], phase);
    const taskId = r.taskOf('held');
    assert.deepEqual([r.entries().map(entry => entry.sessionId), r.trees().length, r.row(taskId)], [[taskId], 1, {}], phase);
    f.bind();
    for (let i = 0; i < 200; i++) await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual([r.entries().length, r.trees().length], [1, 1], `${phase}: nothing is removed while the profile is held`);
    assert.equal(await f.queue.releaseDesktopHold(), true, phase);
    const restarted = f.sandbox.waitForPage(f.sandbox.pages.length + 1);
    assert.equal(await f.runtime.resumeAfterDesktop(), true, phase);
    const page = await restarted;
    await waitUntil(() => r.entries().length === 0 && r.branches().length === 0, `${phase}: the resumed owner must take the worktree back`,
      WORKTREE_RECLAIM_WAIT_MS);
    assert.deepEqual(r.clean(), NOTHING_LEFT, phase);
    const again = await page.send('send', { type: 'targets-request', kind: 'send', requestKey: 'held-again',
      target: { kind: 'project', id: r.repo }, text: 'Work again', route: f.route, useWorktree: true, baseRef: 'origin/topic' }) as { ok: boolean };
    assert.equal(again.ok, true, JSON.stringify(again));
    assert.equal(r.trees().length, 1, phase);
    await f.queue.dispose();
    await f.runtime.close();
  }
  for (const phase of ['rebound', 'closed'] as const) {
    let cut: (() => unknown) | undefined;
    let interrupted: boolean | undefined;
    const f = await boundTargetQueue(t, {
      worktrees: lifecycle => ({
        ...lifecycle,
        createWorktree: (request, options) => lifecycle.createWorktree(request, { ...options, assertWriteAllowed() {
          const next = r.entries().some(entry => existsSync(path.join(entry.path, '.git'))) ? cut : undefined;
          if (next) {
            cut = undefined;
            next();
            interrupted = options?.signal?.aborted;
          }
          options?.assertWriteAllowed?.();
        } }),
      }),
    });
    const r = targetRepository(f);
    cut = phase === 'rebound' ? f.bind : () => void f.runtime.close();
    const stopped = await r.send('cut').catch(() => ({ ok: false }));
    assert.deepEqual([stopped.ok, interrupted, r.row(r.taskOf('cut'))], [false, true, {}], phase);
    if (phase === 'rebound') assert.deepEqual(r.clean(), NOTHING_LEFT);
    await f.queue.dispose();
    await f.runtime.close();
  }
  assertSlowFsObserved(t);
});

test('target worktree recovery only takes back unsaved project tasks of the current owner', async t => {
  const f = await createQueryRuntimeFixture(t);
  const store = createPluginTargetStore(f.dbClient, () => {});
  const project = { kind: 'project', id: '/fixture/repo' } as const;
  const owner = 'owner-a';
  const entry = (sessionId: string, dataOwnerId: string | undefined = owner) => ({
    sessionId, name: sessionId, path: `/fixture/repo/.cindy-worktrees/${sessionId}`, baseRepo: project.id,
    branch: `cindy/${sessionId}`, sourceBranch: 'main', createdAt: '2026-12-25T00:00:00.000Z',
    ...(dataOwnerId ? { ownerStamp: { dataOwnerId } } : {}),
  });
  const reserve = async (taskId: string, target: PluginTargetReceipt['target'] = project) => {
    await store.reserve({ id: `plugin-target:${taskId}`, pluginId: 'plugin', requestKey: taskId, hash: 'v2:x', taskId, target, approvalRevision: 'r', status: 'pending' });
  };
  for (const id of ['pending', 'cancelled', 'accepted', 'saved', 'receipt-only', 'other-owner', 'unstamped']) await reserve(id);
  await reserve('task-target', { kind: 'task', id: 'task-target' });
  await store.cancel('plugin', 'cancelled');
  await store.accept('plugin-target:accepted', 'queue');
  const save = (id: string) => f.db.prepare(`INSERT INTO sessions (id, title, model, effort, permission_mode, status, source, agent_kind,
    workspace_kind, created_at, updated_at) VALUES (?, 'Saved', 'm', 'high', 'ask', 'deleted', 'plugin', 'cc', 'project', 1, 1)`).run(id);
  save('saved');
  f.db.prepare(`INSERT INTO plugin_task_requests (id, plugin_id, operation, target_id, request_key, fingerprint, payload, revision, created_at)
    VALUES ('receipt-only', 'plugin', 'create', '', 'target-project:receipt-only', 'x', '{}', 0, 1)`).run();
  let entries = [...['pending', 'cancelled', 'accepted', 'saved', 'receipt-only', 'no-receipt', 'task-target'].map(id => entry(id)),
    entry('other-owner', 'owner-b'), { ...entry('unstamped'), ownerStamp: undefined }];
  const removed: string[] = [];
  let current = owner;
  let writable = true;
  let beforeRemove: ((id: string) => void) | undefined;
  const refused: string[] = [];
  let prepare = async (): Promise<PrepareHandoffWorktreeResult> => ({ ok: false, message: 'no base' });
  const execution = {
    sessionCreated() {},
    capture: () => () => { if (!writable) throw new Error('held'); },
    worktrees: {
      ownerId: () => current,
      entries: () => entries,
      prepare: () => prepare(),
      async discard(item: { sessionId: string }, options: { ownerId: string; assertWriteAllowed(): void; canRemove(): Promise<boolean> }) {
        assert.equal(options.ownerId, current);
        beforeRemove?.(item.sessionId);
        try { options.assertWriteAllowed(); } catch (error) { refused.push(item.sessionId); throw error; }
        if (!await options.canRemove()) return { status: 'preserved', reason: 'claimed' };
        removed.push(item.sessionId);
        entries = entries.filter(other => other.sessionId !== item.sessionId);
        return { status: 'discarded' };
      },
    },
  };
  const worktrees = createHostPluginTargetWorktrees({
    execution: () => execution,
    captureTaskDb: check => { check(); return { client: f.dbClient, check }; },
    projects: async () => [{ kind: 'project', id: project.id, label: 'repo', detail: project.id }],
  });
  writable = false;
  await worktrees.recover();
  assert.deepEqual(removed, []);
  writable = true;
  await worktrees.recover();
  assert.deepEqual(removed, ['pending', 'cancelled']);

  removed.length = 0;
  current = 'owner-b';
  await worktrees.recover();
  assert.deepEqual(removed, ['other-owner']);

  removed.length = 0;
  current = owner;
  await reserve('late');
  entries = [entry('late')];
  beforeRemove = save;
  await worktrees.recover();
  assert.deepEqual([removed, entries.length], [[], 1]);

  await reserve('held');
  entries = [entry('held')];
  beforeRemove = () => { writable = false; };
  await worktrees.recover();
  assert.deepEqual([removed, refused], [[], ['held']]);
  writable = true;
  beforeRemove = undefined;

  await reserve('building');
  const checkout = Promise.withResolvers<void>();
  const built = { ok: true as const, sessionId: 'building', meta: entry('building'), staleBaseReason: 'fetch-failed' };
  prepare = async () => { entries = [entry('building')]; await checkout.promise; return built; };
  const opened: unknown[] = [];
  const open = async (place: unknown) => { opened.push(place); };
  const building = worktrees.create({ taskId: 'building', project: project.id }, () => {}, open);
  await worktrees.recover();
  assert.deepEqual([removed, entries.length], [[], 1], 'recovery must leave a worktree that is still being created');
  checkout.resolve();
  assert.equal(await building, undefined, 'a stale default base is not reported when no base was asked for');
  const place = { workingDir: built.meta.path, projectDir: project.id, worktreePath: built.meta.path };
  assert.deepEqual(opened, [place]);
  prepare = async () => built;
  assert.deepEqual(await worktrees.create({ taskId: 'based', project: project.id, baseRef: 'origin/topic' }, () => {}, open), { staleBaseReason: 'fetch-failed' });

  let revoked = false;
  prepare = async () => { revoked = true; return { ok: false, message: 'no base' }; };
  await assert.rejects(worktrees.create({ taskId: 'revoked', project: project.id }, () => { if (revoked) throw new Error('plugin revoked'); }, open), /plugin revoked/);
  assert.equal(opened.length, 2);
});

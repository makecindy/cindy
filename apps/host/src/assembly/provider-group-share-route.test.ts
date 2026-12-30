import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { eq } from 'drizzle-orm';
import { beginAppSessionBoundary } from '../../../desktop/src/main/appSessionState.js';
import { clearCurrentDbClient, getCurrentDbClientSnapshot, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import { sessions } from '../../../desktop/src/main/localDb/schema.js';
import { owner, providerGroupFixture } from '../test-support/provider-group-fixture.js';
import { createHostProviderGroupShareRoute, HOST_PROVIDER_GROUP_SHARE_ROUTE_NOTES, type HostProviderGroupShareRouteDeps } from './provider-group-share-route.js';

const TARGET = Object.freeze({ memberKey: 'share:a:anthropic', providerId: 'anthropic', agentDeviceId: 'share:a', shareId: 'a' });
const deps = (over: Partial<HostProviderGroupShareRouteDeps> = {}): HostProviderGroupShareRouteDeps => ({
  held: () => false, holdGeneration: () => 1, executor: () => null, canStartShare: () => true,
  shareDirectory: () => ({ captureShareGuestAccess: () => ({ assertCurrent() {} }) as never }), ...over,
});

test('the share route proof stays dormant: nothing in production imports it, it registers nothing and reads nothing until asked', () => {
  const root = path.join(import.meta.dirname, '..');
  const files = fs.readdirSync(root, { recursive: true }).map(String).filter(file => /\.[cm]?[jt]s$/.test(file) && !file.includes('.test.')
    && /provider-group-share-route|createHostProviderGroupShareRoute|shareRouteReadyCore|createProviderGroupShareRouteReady/.test(fs.readFileSync(path.join(root, file), 'utf8')));
  assert.deepEqual(files.sort(), [
    'agent/wave4/providerGroup/shareRouteReadyCore.ts',
    'assembly/provider-group-share-outbound.ts',
    'assembly/provider-group-share-route.ts',
  ].map(file => path.normalize(file)));
  for (const file of files) {
    assert.doesNotMatch(fs.readFileSync(path.join(root, file), 'utf8'), /setInterval|setTimeout|registerHost|\.(?:insert|update|delete)\(|\bawait\b|\basync\b|fetch\(/);
  }
  assert.match(HOST_PROVIDER_GROUP_SHARE_ROUTE_NOTES.dormant, /休眠/);
  const eager = () => { throw new Error('eager'); };
  assert.doesNotThrow(() => createHostProviderGroupShareRoute({ held: eager, holdGeneration: eager, executor: eager, shareDirectory: eager, canStartShare: eager }));
});

test('the session row comes from the current account database only: a switch in progress, another account, no database or no row reads as nothing', async t => {
  const f = await providerGroupFixture(t);
  const route = createHostProviderGroupShareRoute(deps());
  const before = () => route.routeReady(TARGET, 's-local', null);
  const read = () => route.readTask('s-local')?.agentKind ?? null;
  const { client } = getCurrentDbClientSnapshot()!;
  assert.deepEqual([before(), read(), route.routeReady(TARGET, 'missing', null), route.readTask('missing')], [true, 'cc', false, null]);
  const boundary = beginAppSessionBoundary();
  assert.deepEqual([before(), read()], [false, null]);
  boundary();
  assert.equal(before(), true);
  setCurrentDbClient(client, 'someone-else');
  assert.deepEqual([before(), read()], [false, null]);
  clearCurrentDbClient();
  assert.deepEqual([before(), read()], [false, null]);
  setCurrentDbClient(client, owner);
  assert.equal(before(), true);
  assert.equal(createHostProviderGroupShareRoute(deps({ canStartShare() { setCurrentDbClient(client, owner); return true; } })).routeReady(TARGET, 's-local', null), false);
  assert.equal(createHostProviderGroupShareRoute(deps({ shareDirectory: () => null })).routeReady(TARGET, 's-local', null), false);
  assert.equal(createHostProviderGroupShareRoute(deps({ held: () => true })).routeReady(TARGET, 's-local', null), false);
  assert.equal(route.routeReady(TARGET, 's-local', 'exec-1'), false);
  assert.ok(f);
});

test('the proof follows the stored native id and location of the task', async t => {
  await providerGroupFixture(t);
  const { client } = getCurrentDbClientSnapshot()!;
  const route = createHostProviderGroupShareRoute(deps());
  const store = (row: Partial<typeof sessions.$inferInsert>) => {
    client.drizzle.update(sessions).set(row).where(eq(sessions.id, 's-local')).run();
    return route.routeReady(TARGET, 's-local', null);
  };
  assert.equal(store({ sdkSessionId: 'native-1' }), false);
  assert.equal(route.readTask('s-local')?.sdkSessionId, 'native-1');
  assert.equal(store({ agentDeviceId: 'share:b' }), false);
  assert.equal(store({ agentDeviceId: 'share:a' }), true);
  assert.equal(store({ status: 'archived' }), false);
  assert.equal(store({ status: 'active', sdkSessionId: null, agentDeviceId: null }), true);
});

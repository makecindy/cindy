import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import type { User } from '../../../../desktop/src/shared/authUser.js';
import type { InstalledGhost } from '../../../../desktop/src/shared/ghost.js';
import { installedGhostStoragePart } from '../../../../desktop/src/shared/pluginIdentity.js';
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import { ContributionApiCore } from '../../../../desktop/src/main/plugin-contributions/apiCore.js';
import type { ContributionRuntimeScope } from '../../../../desktop/src/main/plugin-contributions/contributionsRuntimeCore.js';
import { PluginPublisherApiCore } from '../../../../desktop/src/main/plugin-publisher/apiCore.js';
import type { PublisherRequester } from '../../../../desktop/src/main/plugin-publisher/publisherRuntimeCore.js';
import { createHostPluginContribRuntime } from './pluginContribRuntime.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, '../../../../..');
const OPERATION = 'op-1';
const PLUGIN = 'plugin-1';
const T0 = '2026-12-01T00:00:00.000Z';
const FUTURE = '2099-01-01T00:00:00.000Z';

interface Hit { method: string; path: string }

async function httpDouble(t: test.TestContext) {
  const hits: Hit[] = [];
  const uploads: Buffer[] = [];
  const replies = new Map<string, unknown>();
  const hooks = new Map<string, () => void>();
  let origin = '';
  let user = 'member-1';
  let statusCalls = 0;
  const subject = () => ({ authority: origin, membershipId: user });
  const send = (res: http.ServerResponse, status: number, body: unknown) => {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  };
  const operation = (status: string, request?: { sha256: string; sizeBytes: number; ghostId: string; version: string }) => ({
    subject: subject(), operationId: OPERATION, status, createdAt: T0, updatedAt: T0, expiresAt: FUTURE, failure: null,
    receipt: status === 'succeeded' && request ? {
      submissionId: 'submission-1', operationId: OPERATION, pluginId: PLUGIN, releaseId: 'release-1',
      ghostId: request.ghostId, version: request.version, source: 'manual', submittedAt: T0,
      uploadedPackage: { sha256: request.sha256, sizeBytes: request.sizeBytes },
      releaseRevision: { releaseId: 'release-1', sha256: request.sha256, displayUpdatedAt: T0 },
      outcome: 'submitted_for_review',
    } : null,
    submission: status === 'succeeded' && request ? {
      submissionId: 'submission-1', releaseId: 'release-1', version: request.version, submittedAt: T0,
      publishSource: 'member_upload', source: 'manual',
      revision: { releaseId: 'release-1', sha256: request.sha256, displayUpdatedAt: T0 },
      revisionState: 'current', reviewStatus: 'pending', decidedAt: null, reason: null,
    } : null,
  });
  let lastRequest: { sha256: string; sizeBytes: number; ghostId: string; version: string } | undefined;
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', () => {
      const url = new URL(req.url ?? '/', origin);
      const key = `${req.method} ${url.pathname}`;
      hits.push({ method: req.method ?? '', path: url.pathname });
      hooks.get(key)?.();
      const body = Buffer.concat(chunks);
      if (replies.has(key)) return void Promise.resolve(replies.get(key)).then(value => send(res, 200, value));
      if (key === 'GET /.well-known/openid-configuration') return send(res, 200, { issuer: origin });
      if (key === 'GET /api/plugin-contributions/preflight') {
        return send(res, 200, {
          subject: subject(), queriedAt: T0, policyVersion: 2,
          target: { pluginId: null, ghostId: url.searchParams.get('ghostId'), version: url.searchParams.get('version'), expectedRelease: null },
          pendingRelease: null, blockers: [], actions: { canSubmit: true },
        });
      }
      if (key === 'POST /api/plugin-contributions/prepare') {
        const parsed = JSON.parse(body.toString('utf8'));
        lastRequest = { sha256: parsed.sha256, sizeBytes: parsed.sizeBytes, ghostId: parsed.target.ghostId, version: parsed.target.version };
        return send(res, 200, { ...operation('awaiting_upload'), upload: {
          putUrl: `${origin}/dev-local/member-upload`, headers: { 'content-type': 'application/octet-stream' }, expiresAt: FUTURE,
        } });
      }
      if (key === 'PUT /dev-local/member-upload') {
        uploads.push(body);
        res.writeHead(200);
        return res.end();
      }
      if (key === `POST /api/plugin-contributions/operations/${OPERATION}/commit`)
        return send(res, 200, { subject: subject(), operationId: OPERATION, status: 'validating' });
      if (key === `GET /api/plugin-contributions/operations/${OPERATION}`) {
        statusCalls++;
        return send(res, 200, operation('succeeded', lastRequest));
      }
      send(res, 404, { code: 'NOT_FOUND', message: 'not found' });
    });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
  return {
    hits, uploads, hooks, replies,
    get origin() { return origin; },
    get statusCalls() { return statusCalls; },
    switchUser(id: string) { user = id; },
  };
}

function token(issuer: string, sub: string, ctx: string): string {
  const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
  return `${part({ alg: 'none' })}.${part({ iss: issuer, sub, ctx })}.sig`;
}

function member(id: string, kind: 'personal' | 'org'): User {
  return {
    id, name: id, avatar: null, email: null, defaultModel: 'fixture', defaultEffort: 'medium',
    membershipKind: kind, membershipRole: 'member', orgId: kind === 'org' ? 'org-1' : null,
    orgName: kind === 'org' ? 'Acme' : null, orgSlug: kind === 'org' ? 'acme' : null, orgLogoUrl: null, passportId: 'passport',
  };
}

async function fixture(t: test.TestContext, kind: 'personal' | 'org' = 'personal') {
  const server = await httpDouble(t);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wave4-contrib-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const ownerData = path.join(root, 'owner');
  const temp = path.join(root, 'temp');
  const install = path.join(root, 'plugins', 'hello');
  fs.mkdirSync(temp, { recursive: true });
  fs.mkdirSync(install, { recursive: true });
  fs.writeFileSync(path.join(install, 'main.js'), 'export default 1;\n');
  const ghost: InstalledGhost = {
    dir: install, enabled: true, namespace: 'local', namespaceState: 'confirmed',
    publishingSource: { kind: 'local' },
    approval: { state: 'approved', revision: '00000000-0000-4000-8000-000000000001' },
    manifest: { id: 'hello', schemaVersion: 2, kind: 'chip', name: 'Hello', version: '1.0.0', entry: 'main.js' },
  } as InstalledGhost;
  const instanceId = installedGhostStoragePart(ghost);
  const state = {
    user: member('member-1', kind),
    realm: 'cn', generation: 0,
    held: false,
    revoked: false,
    document: 1,
    onList: undefined as undefined | (() => void),
    onInspect: undefined as undefined | (() => Promise<void> | void),
  };
  const listeners: Array<() => void> = [];
  const broadcasts: unknown[] = [];
  const runtime = createHostPluginContribRuntime({
    fetch: globalThis.fetch,
    putDispatcher: async () => undefined,
    ownerDataDir: () => ownerData,
    tempDir: () => temp,
    appVersion: () => '9.9.9',
    development: () => true,
    pluginEndpoint: () => server.origin,
    authEndpoint: () => server.origin,
    locale: () => 'en',
    auth: {
      state: () => ({ isAuthenticated: true, user: state.user }),
      realm: () => state.realm,
      accessToken: () => token(server.origin, state.user.id, state.user.membershipKind),
      refresh: async () => true,
      invalidateSession: async () => undefined,
      onChange: listener => { listeners.push(listener); },
    },
    session: () => ({ mode: 'cloud', dataOwnerId: state.user.id, generation: 1 }),
    boundaryPending: () => false,
    ownerScopeKey: () => `cloud:${state.user.id}`,
    passive: () => false,
    manager: () => ({
      list() { state.onList?.(); return [ghost]; },
      async inspect(filePath: string) {
        await state.onInspect?.();
        const bytes = fs.readFileSync(filePath);
        return { canonicalManifest: ghost.manifest, packageSha256: crypto.createHash('sha256').update(bytes).digest('hex') } as never;
      },
      assertContributionReadAvailable() {},
      approvedInstallEvidence: () => null,
    }),
    tokenProvider: () => ({ getToken: async () => 'connection-token', invalidate() {} }),
    marketApi: () => ({ catalog: async () => ({ plugins: [], removals: [], currentOrganization: null }) as never }),
    isReservedSlug: () => false,
    broadcast: (_channel, payload) => { broadcasts.push(payload); return 0; },
    log: { debug() {}, info() {}, warn() {}, error() {} },
  });
  t.after(() => runtime.dispose());
  const strict = () => {
    if (state.revoked) throwIpcError('PERMISSION_DENIED', 'Plugin lease revoked');
    if (state.held) throwIpcError('PRECONDITION_FAILED', 'Plugin profile held');
  };
  const scope: ContributionRuntimeScope = {
    assertCurrent: strict,
    assertDeliveryCurrent() { if (state.revoked) throwIpcError('PERMISSION_DENIED', 'Plugin lease revoked'); },
  };
  const strictScope: ContributionRuntimeScope = { assertCurrent: strict };
  const journal = () => {
    const dir = path.join(ownerData, 'plugin-contributions');
    const file = fs.existsSync(dir) ? fs.readdirSync(dir).find(name => name.startsWith('pending-') && name.endsWith('.v1.json')) : undefined;
    return file ? fs.readFileSync(path.join(dir, file), 'utf8') : null;
  };
  const tempEntries = () => fs.readdirSync(temp);
  const writes = { mkdtemp: 0, writeFile: 0, onMkdtemp: undefined as undefined | (() => void) };
  let removed = 0;
  const removalWaiters: Array<{ count: number; resolve(): void }> = [];
  const untilRemoved = (count: number) => new Promise<void>(resolve => {
    if (removed >= count) resolve();
    else removalWaiters.push({ count, resolve });
  });
  const rm = fs.promises.rm;
  const staged = (target: unknown) => [temp, fs.realpathSync(temp)].some(prefix => String(target).startsWith(prefix));
  const mkdtemp = fs.promises.mkdtemp;
  const writeFile = fs.promises.writeFile;
  t.mock.method(fs.promises, 'mkdtemp', async (...args: Parameters<typeof mkdtemp>) => {
    const created = await mkdtemp(...args);
    if (staged(args[0])) { writes.mkdtemp++; writes.onMkdtemp?.(); }
    return created;
  });
  t.mock.method(fs.promises, 'rm', async (...args: Parameters<typeof rm>) => {
    await rm(...args);
    if (!staged(args[0])) return;
    removed++;
    for (const waiter of removalWaiters.splice(0)) {
      if (removed >= waiter.count) waiter.resolve();
      else removalWaiters.push(waiter);
    }
  });
  t.mock.method(fs.promises, 'writeFile', async (...args: Parameters<typeof writeFile>) => {
    if (staged(args[0])) writes.writeFile++;
    return writeFile(...args);
  });
  const authChanged = () => { for (const listener of listeners) listener(); };
  return { server, runtime, state, scope, strictScope, instanceId, journal, tempEntries, writes, untilRemoved, ownerData, broadcasts, authChanged };
}

async function settle<T extends { stage: string }>(removed: Promise<void>, read: () => T): Promise<T> {
  await removed;
  const view = read();
  assert.equal(view.stage, 'complete');
  return view;
}

async function prepareAndSubmit(f: Awaited<ReturnType<typeof fixture>>, scope: ContributionRuntimeScope) {
  const prepared = await f.runtime.contributions.prepareContribution(f.instanceId, 'manual', undefined, scope);
  const started = await f.runtime.contributions.submitContribution(prepared.preparedId, undefined, scope);
  return { prepared, started };
}

test('constructs real contribution, prepared, review and publisher runtimes in pure Node', async t => {
  const f = await fixture(t);
  assert.ok(f.runtime.api() instanceof ContributionApiCore);
  assert.equal(typeof f.runtime.prepared.prepareInstalledContribution, 'function');
  assert.equal(typeof f.runtime.reviews.markReviewRead, 'function');
  assert.equal(typeof f.runtime.contributions.submitContribution, 'function');
  assert.deepEqual(f.runtime.publisher.currentPublishTargets(), ['public']);
  const authorized = await f.runtime.api().authorize();
  assert.deepEqual(authorized.subject, { authority: f.server.origin, membershipId: 'member-1' });
  assert.deepEqual(f.server.hits.map(hit => hit.path), ['/.well-known/openid-configuration']);
});

test('prepares on real disk and delivers the exact package bytes through the HTTP double', async t => {
  const f = await fixture(t);
  const { prepared, started } = await prepareAndSubmit(f, f.scope);
  assert.equal(started.localId, prepared.preparedId);
  const view = await settle(f.untilRemoved(1), () => f.runtime.contributions.contributionTransferStatus(prepared.preparedId));
  assert.equal(view.errorCode, null);
  assert.equal(view.operation?.status, 'succeeded');
  assert.equal(f.server.uploads.length, 1);
  assert.equal(crypto.createHash('sha256').update(f.server.uploads[0]).digest('hex'), prepared.sha256);
  assert.equal(f.server.uploads[0].byteLength, prepared.sizeBytes);
  assert.equal(f.journal(), '[]');
  assert.deepEqual(f.tempEntries(), []);
  assert.ok(f.server.hits.some(hit => hit.path === `/api/plugin-contributions/operations/${OPERATION}/commit`));
});

test('a hold arriving before the first byte leaves zero bytes on disk and sends nothing', async t => {
  const f = await fixture(t);
  let lists = 0;
  f.state.onList = () => { if (++lists === 2) f.state.held = true; };
  await assert.rejects(f.runtime.contributions.prepareContribution(f.instanceId, 'manual', undefined, f.scope), /held/);
  assert.deepEqual(f.tempEntries(), []);
  assert.deepEqual(f.writes, { mkdtemp: 0, writeFile: 0, onMkdtemp: undefined });
  assert.deepEqual(f.server.hits, []);
  assert.equal(f.journal(), null);
});

test('a hold arriving while the staging directory is created never writes the package', async t => {
  const f = await fixture(t);
  f.writes.onMkdtemp = () => { f.state.held = true; };
  await assert.rejects(f.runtime.contributions.prepareContribution(f.instanceId, 'manual', undefined, f.scope), /held/);
  assert.equal(f.writes.mkdtemp, 1);
  assert.equal(f.writes.writeFile, 0);
  assert.deepEqual(f.tempEntries(), []);
  assert.deepEqual(f.server.hits, []);
});

test('a lease revoked during server prepare uploads nothing and writes no journal', async t => {
  const f = await fixture(t);
  f.server.hooks.set('POST /api/plugin-contributions/prepare', () => { f.state.revoked = true; });
  const { prepared } = await prepareAndSubmit(f, f.scope);
  f.state.revoked = false;
  const view = await settle(f.untilRemoved(1), () => f.runtime.contributions.contributionTransferStatus(prepared.preparedId));
  assert.equal(view.errorCode, 'PERMISSION_DENIED');
  assert.deepEqual(f.server.uploads, []);
  assert.equal(f.journal(), null);
  assert.ok(!f.server.hits.some(hit => hit.path.endsWith('/commit')));
});

test('a same-account hold before upload blocks the write even when delivery is allowed', async t => {
  const f = await fixture(t);
  f.server.hooks.set('POST /api/plugin-contributions/prepare', () => { f.state.held = true; });
  const { prepared } = await prepareAndSubmit(f, f.scope);
  f.state.held = false;
  const view = await settle(f.untilRemoved(1), () => f.runtime.contributions.contributionTransferStatus(prepared.preparedId));
  assert.equal(view.errorCode, 'PRECONDITION_FAILED');
  assert.deepEqual(f.server.uploads, []);
  assert.equal(f.journal(), null);
  assert.ok(!f.server.hits.some(hit => hit.path.endsWith('/commit')));
});

test('an abort before upload uploads nothing and writes no journal', async t => {
  const f = await fixture(t);
  let preparedId = '';
  f.server.hooks.set('POST /api/plugin-contributions/prepare', () => f.runtime.contributions.cancelContribution(preparedId));
  const prepared = await f.runtime.contributions.prepareContribution(f.instanceId, 'manual', undefined, f.scope);
  preparedId = prepared.preparedId;
  await f.runtime.contributions.submitContribution(preparedId, undefined, f.scope);
  const view = await settle(f.untilRemoved(1), () => f.runtime.contributions.contributionTransferStatus(preparedId));
  assert.equal(view.errorCode, 'MUTATION_CANCELLED');
  assert.deepEqual(f.server.uploads, []);
  assert.equal(f.journal(), null);
});

test('a same-account hold after commit still delivers with assertDeliveryCurrent and writes nothing more', async t => {
  const f = await fixture(t);
  let journalAtHold: string | null = 'unset';
  f.server.hooks.set(`GET /api/plugin-contributions/operations/${OPERATION}`, () => {
    f.state.held = true;
    journalAtHold = f.journal();
  });
  const { prepared } = await prepareAndSubmit(f, f.scope);
  const view = await settle(f.untilRemoved(1), () => f.runtime.contributions.contributionTransferStatus(prepared.preparedId));
  assert.equal(view.errorCode, null);
  assert.equal(view.operation?.status, 'succeeded');
  assert.equal(f.server.uploads.length, 1);
  assert.notEqual(journalAtHold, null);
  assert.equal(f.journal(), journalAtHold);
  assert.equal(JSON.parse(f.journal()!).length, 1);
});

test('without assertDeliveryCurrent a post-commit hold falls back to the strict guard', async t => {
  const f = await fixture(t);
  f.server.hooks.set(`GET /api/plugin-contributions/operations/${OPERATION}`, () => { f.state.held = true; });
  const { prepared } = await prepareAndSubmit(f, f.strictScope);
  const view = await settle(f.untilRemoved(1), () => f.runtime.contributions.contributionTransferStatus(prepared.preparedId));
  assert.equal(view.errorCode, 'PRECONDITION_FAILED');
  assert.notEqual(view.operation?.status, 'succeeded');
  assert.equal(JSON.parse(f.journal()!).length, 1);
});

test('an account switch after commit is never delivered even with assertDeliveryCurrent', async t => {
  const f = await fixture(t);
  f.server.hooks.set(`GET /api/plugin-contributions/operations/${OPERATION}`, () => {
    f.state.user = member('member-2', 'personal');
    f.server.switchUser('member-2');
    f.authChanged();
  });
  const { prepared } = await prepareAndSubmit(f, f.scope);
  await f.untilRemoved(1);
  f.state.user = member('member-1', 'personal');
  f.server.switchUser('member-1');
  const view = await settle(f.untilRemoved(1), () => f.runtime.contributions.contributionTransferStatus(prepared.preparedId));
  assert.ok(['OWNER_CHANGED', 'MUTATION_CANCELLED'].includes(view.errorCode ?? ''), String(view.errorCode));
  assert.notEqual(view.operation?.status, 'succeeded');
  assert.equal(JSON.parse(f.journal()!).length, 1);
});

test('discard and mark-review-read under a hold change nothing on disk', async t => {
  const f = await fixture(t);
  const prepared = await f.runtime.contributions.prepareContribution(f.instanceId, 'manual', undefined, f.scope);
  const before = f.tempEntries();
  assert.equal(before.length, 1);
  f.state.held = true;
  await assert.rejects(f.runtime.contributions.discardContribution(prepared.preparedId, f.scope), /held/);
  assert.deepEqual(f.tempEntries(), before);
  await assert.rejects(f.runtime.reviews.markReviewRead('plugin-1', 'key-1', f.scope), /held/);
  assert.equal(fs.existsSync(path.join(f.ownerData, 'plugin-contributions')), false);
  f.state.held = false;
  await f.runtime.contributions.discardContribution(prepared.preparedId, f.scope);
  assert.deepEqual(f.tempEntries(), []);
});

function requester(state: { document: number }): PublisherRequester & { sent: unknown[] } {
  const sent: unknown[] = [];
  return {
    id: 7, sent,
    isLive: () => true,
    send: (_channel, payload) => { sent.push(payload); },
    watchGone() {},
    documentToken: () => state.document,
  };
}

test('start-installed publishing under a hold prepares and sends nothing', async t => {
  const f = await fixture(t, 'org');
  assert.ok(f.runtime.publisher.createPluginPublisherApi() instanceof PluginPublisherApiCore);
  f.state.held = true;
  await assert.rejects(
    f.runtime.publisher.startInstalledPluginPublish(f.instanceId, undefined, requester(f.state), f.strictScope), /held/);
  assert.deepEqual(f.tempEntries(), []);
  assert.deepEqual(f.server.hits, []);
});

test('a hold arriving during start-installed preparation writes and sends nothing', async t => {
  const f = await fixture(t, 'org');
  let lists = 0;
  f.state.onList = () => { if (++lists === 2) f.state.held = true; };
  await assert.rejects(
    f.runtime.publisher.startInstalledPluginPublish(f.instanceId, undefined, requester(f.state), f.strictScope), /held/);
  assert.deepEqual(f.writes, { mkdtemp: 0, writeFile: 0, onMkdtemp: undefined });
  assert.deepEqual(f.tempEntries(), []);
  assert.deepEqual(f.server.hits, []);
});

test('a document change after start-installed stops every later request and upload', async t => {
  const f = await fixture(t, 'org');
  const target = requester(f.state);
  const started = await f.runtime.publisher.startInstalledPluginPublish(f.instanceId, undefined, target, f.strictScope);
  assert.equal(f.tempEntries().length, 1);
  const hitsAtChange = f.server.hits.length;
  f.state.document = 2;
  const orchestrator = f.runtime.publisher.getPluginPublisherOrchestrator();
  await f.untilRemoved(1);
  assert.deepEqual(f.tempEntries(), []);
  assert.equal(f.server.hits.length, hitsAtChange);
  assert.deepEqual(f.server.uploads, []);
  assert.deepEqual(target.sent, []);
  assert.ok(['failed', 'cancelled'].includes(orchestrator.snapshot(started.transferId)?.stage ?? ''));
});

test('dispose waits for an in-flight prepare, removes its temp package, and rejects new prepares', async t => {
  const f = await fixture(t);
  let inspectStarted!: () => void;
  let releaseInspect!: () => void;
  const started = new Promise<void>(resolve => { inspectStarted = resolve; });
  const gate = new Promise<void>(resolve => { releaseInspect = resolve; });
  f.state.onInspect = () => {
    inspectStarted();
    return gate;
  };
  const preparing = f.runtime.prepared.prepareInstalledContribution(f.instanceId, 'manual', undefined, f.scope.assertCurrent);
  await started;
  assert.equal(f.tempEntries().length, 1);
  let disposedDone = false;
  const disposing = f.runtime.dispose().then(() => { disposedDone = true; });
  await Promise.resolve();
  assert.equal(disposedDone, false);
  await assert.rejects(
    f.runtime.prepared.prepareInstalledContribution(f.instanceId, 'manual', undefined, f.scope.assertCurrent),
    /disposed/,
  );
  assert.equal(f.writes.mkdtemp, 1);
  releaseInspect();
  await assert.rejects(preparing, /disposed/);
  await disposing;
  assert.equal(disposedDone, true);
  assert.deepEqual(f.tempEntries(), []);
  await assert.rejects(
    f.runtime.prepared.prepareInstalledContribution(f.instanceId, 'manual', undefined, f.scope.assertCurrent),
    /disposed/,
  );
  assert.equal(f.writes.mkdtemp, 1);
  await f.runtime.dispose();
});

test('dispose during snapshotting prevents temp dir creation and file writes', async t => {
  const f = await fixture(t);
  let disposing: Promise<void> | undefined;
  f.state.onList = () => {
    if (!disposing) disposing = f.runtime.dispose();
  };
  await assert.rejects(
    f.runtime.prepared.prepareInstalledContribution(f.instanceId, 'manual', undefined, f.scope.assertCurrent),
    /disposed/,
  );
  assert.ok(disposing);
  await disposing;
  assert.deepEqual(f.writes, { mkdtemp: 0, writeFile: 0, onMkdtemp: undefined });
  assert.deepEqual(f.tempEntries(), []);
});

test('every extracted core and the Host entry load with zero electron and zero original-fs in a child process', () => {
  const entries = [
    'apps/desktop/src/main/plugin-contributions/apiCore.ts',
    'apps/desktop/src/main/plugin-contributions/preparedCore.ts',
    'apps/desktop/src/main/plugin-contributions/reviewUpdatesCore.ts',
    'apps/desktop/src/main/plugin-contributions/contributionsRuntimeCore.ts',
    'apps/desktop/src/main/plugin-publisher/apiCore.ts',
    'apps/desktop/src/main/plugin-publisher/putObjectCore.ts',
    'apps/desktop/src/main/plugin-publisher/orchestrator.ts',
    'apps/desktop/src/main/plugin-publisher/publisherRuntimeCore.ts',
    'apps/host/src/agent/wave4/pluginContribRuntime.ts',
  ].map(entry => path.join(repo, entry));
  const script = `
    import { registerHooks } from 'node:module';
    import path from 'node:path';
    import { pathToFileURL } from 'node:url';
    const banned = new Set(['electron', 'original-fs']);
    const runtime = [];
    registerHooks({ resolve(specifier, context, next) {
      if (banned.has(specifier) || specifier.startsWith('electron/')) runtime.push(specifier);
      return next(specifier, context);
    } });
    const { build } = await import(pathToFileURL(${JSON.stringify(path.join(repo, 'node_modules/esbuild/lib/main.js'))}).href);
    const entries = JSON.parse(process.env.WAVE4_ENTRIES);
    const statics = [];
    await build({ entryPoints: entries, bundle: true, write: false, platform: 'node', format: 'esm', outdir: 'out', logLevel: 'silent',
      plugins: [{ name: 'scan', setup(b) {
        b.onResolve({ filter: /\\?(raw|inline)$/ }, () => ({ path: 'raw', namespace: 'raw' }));
        b.onLoad({ filter: /.*/, namespace: 'raw' }, () => ({ contents: '', loader: 'text' }));
        b.onResolve({ filter: /.*/ }, args => {
          if (args.kind === 'entry-point') return undefined;
          if (banned.has(args.path) || args.path.startsWith('electron/')) { statics.push(args.path); return { path: args.path, external: true }; }
          if (!args.path.startsWith('.') && !path.isAbsolute(args.path) && !args.path.startsWith('@cindy/')) return { path: args.path, external: true };
          return undefined;
        });
      } }] });
    for (const entry of entries) await import(pathToFileURL(entry).href);
    process.stdout.write(JSON.stringify({ statics, runtime, loaded: entries.length }));
  `;
  const child = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script], {
    cwd: path.join(repo, 'apps/host'), encoding: 'utf8', timeout: 120_000,
    env: { ...process.env, NODE_DEBUG: '', WAVE4_ENTRIES: JSON.stringify(entries) },
  });
  assert.equal(child.status, 0, child.stderr);
  const result = JSON.parse(child.stdout.trim().split('\n').at(-1)!);
  assert.deepEqual(result, { statics: [], runtime: [], loaded: entries.length });
});

const teamPath = '/api/personal/plugins';
const changePath = 'GET ' + teamPath + '/changes';
const readPath = 'GET ' + teamPath + '/review-reads';
const putPath = 'PUT ' + teamPath + '/review-reads';
const eventId = 'approved-event';
const marker = { version: 1, read: { ['org:' + PLUGIN]: eventId } };

async function team(t: test.TestContext) {
  const f = await fixture(t, 'org');
  const { server, state, runtime } = f;
  const token = { changedAt: T0, eventCount: 1, readUpdatedAt: T0 };
  const item = { id: PLUGIN, ghostId: 'hello', name: 'Hello', myRole: 'creator', status: 'active',
    latestReviewEvent: { id: eventId, kind: 'approved', at: T0, releaseId: null, actorType: 'admin' } };
  const reads = { readUpdatedAt: T0, reads: { [PLUGIN]: eventId } };
  server.replies.set(changePath, token);
  server.replies.set('GET ' + teamPath, { plugins: [item], nextCursor: null });
  server.replies.set(readPath, reads);
  server.replies.set(putPath, reads);
  const directory = path.join(f.ownerData, 'plugin-contributions');
  const hash = (value: string) => crypto.createHash('sha256').update(value).digest('hex');
  const file = path.join(directory, 'review-read-' + hash(runtime.prepared.contributionAccountKey()) + '.v1.json');
  const teamFile = (id = 'org-1') => file + '.org-' + hash(JSON.stringify(id));
  function caller() {
    const controller = new AbortController();
    const document = state.document;
    let retired = false;
    const check = () => { if (retired || document !== state.document) throw Error('retired document'); };
    const scope = {
      signal: controller.signal,
      profileHoldGeneration: () => state.generation,
      isHeldForDesktop: () => state.held,
      assertCurrent() { check(); f.scope.assertCurrent(); },
      assertDeliveryCurrent() { check(); f.scope.assertDeliveryCurrent!(); },
    };
    return { controller, scope, retire: () => { retired = true; }, read: () => runtime.authorReviewUpdates(scope) };
  }
  const hold = () => { state.held = true; state.generation++; };
  const routes = () => server.hits.map(h => h.method + ' ' + h.path);
  return { ...f, caller, directory, file, teamFile, hold, routes };
}

test('author windows share a single team refresh, isolated from public reviews for the same plugin', async t => {
  const f = await team(t);
  const envelope = { subject: { authority: f.server.origin, membershipId: f.state.user.id }, queriedAt: T0 };
  const plugin = { pluginId: PLUGIN, ghostId: 'hello', scope: 'public', namespace: null, name: 'Hello',
    description: null, icon: null, latestSubmission: null, updatedAt: T0, actions: { canSubmit: true, canViewMarket: true },
    market: { pluginStatus: 'active', currentRelease: null, available: false, unavailableReason: 'not_listed' } };
  const event = { eventId, type: 'disabled', at: T0, releaseId: null, version: null, submissionId: null,
    revision: null, reason: null };
  const base = 'GET /api/plugin-contributions';
  f.server.replies.set(base + '/changes', { ...envelope, changedAt: T0, eventCount: 1 });
  f.server.replies.set(base + '/plugins', { ...envelope, plugins: [plugin], nextCursor: null });
  f.server.replies.set(base + '/plugins/' + PLUGIN,
    { ...envelope, plugin, latestSubmissionContent: null, history: { events: [event], nextCursor: null } });
  const [first, second, shared, personal] = await Promise.all([
    f.caller().read(), f.caller().read(), f.runtime.reviews.organizationReviewUpdates(f.caller().scope),
    f.runtime.reviews.reviewUpdates(f.scope),
  ]);
  assert.deepEqual(first, second);
  assert.deepEqual(first, shared);
  assert.deepEqual(first.updates.map(x => [x.pluginId, x.unread]), [['org:' + PLUGIN, false]]);
  assert.deepEqual(personal.map(x => [x.pluginId, x.unread]), [[PLUGIN, true]]);
  assert.deepEqual(f.routes().filter(r => r.includes(teamPath)), [changePath, 'GET ' + teamPath, readPath]);
  assert.deepEqual(JSON.parse(fs.readFileSync(f.teamFile(), 'utf8')), marker);
  assert.equal(fs.existsSync(f.file), false);
  f.state.user.orgId = 'org-2';
  f.server.replies.set(readPath, { reads: {}, readUpdatedAt: T0 });
  assert.equal((await f.caller().read()).updates[0].unread, true);
  assert.ok(!f.routes().includes(putPath));
});

test('a retired waiter cannot receive a shared author response', async t => {
  const f = await team(t);
  const second = f.caller();
  f.server.hooks.set(changePath, () => second.controller.abort());
  const first = f.caller().read();
  await assert.rejects(second.read());
  assert.equal((await first).updates.length, 1);
  assert.equal(f.routes().filter(r => r === changePath).length, 1);
});

for (const edge of ['realm', 'team', 'lease', 'account', 'document', 'generation', 'held']) {
  test('no marker sync across ' + edge, async t => {
    const f = await team(t);
    f.server.hooks.set(readPath, () => {
      if (edge === 'realm') f.state.realm = 'global';
      if (edge === 'team') f.state.user.orgId = 'org-2';
      if (edge === 'lease') f.state.revoked = true;
      if (edge === 'account') f.state.user = member('other', 'org');
      if (edge === 'document') f.state.document++;
      if (edge === 'generation') f.state.generation++;
      if (edge === 'held') f.hold();
    });
    const result = f.caller().read();
    if (edge === 'generation' || edge === 'held') assert.equal((await result).updates[0].unread, false);
    else await assert.rejects(result);
    assert.equal(fs.existsSync(f.directory), false);
    assert.deepEqual(f.routes(), [changePath, 'GET ' + teamPath, readPath]);
  });
}

test('a generation change prevents upload of an existing team marker', async t => {
  const f = await team(t);
  fs.mkdirSync(f.directory, { recursive: true });
  fs.writeFileSync(f.teamFile(), JSON.stringify(marker));
  f.server.replies.set(readPath, { readUpdatedAt: T0, reads: {} });
  f.server.hooks.set(readPath, () => f.state.generation++);
  assert.equal((await f.caller().read()).updates[0].unread, false);
  assert.ok(!f.routes().includes(putPath));
  f.server.hooks.delete(readPath);
  f.server.hooks.set(putPath, f.hold);
  assert.equal((await f.caller().read()).updates[0].unread, false);
  assert.equal(f.routes().filter(r => r === putPath).length, 1);
});

test('revoking the document at the marker temporary write blocks rename', async t => {
  const f = await team(t);
  const write = fs.writeFileSync;
  t.mock.method(fs, 'writeFileSync', (...args: Parameters<typeof write>) => {
    write(...args);
    if (String(args[0]).startsWith(f.teamFile() + '.')) f.state.document++;
  });
  await assert.rejects(f.caller().read());
  assert.deepEqual(fs.readdirSync(f.directory), []);
});

test('hold after marker rename delivers without replaying any request', async t => {
  const f = await team(t);
  const rename = fs.renameSync;
  t.mock.method(fs, 'renameSync', (...args: Parameters<typeof rename>) => {
    rename(...args);
    if (args[1] === f.teamFile()) f.hold();
  });
  const result = await f.caller().read();
  assert.ok(f.state.held);
  assert.equal(result.updates[0].unread, false);
  assert.deepEqual(JSON.parse(fs.readFileSync(f.teamFile(), 'utf8')), marker);
  assert.deepEqual(f.routes(), [changePath, 'GET ' + teamPath, readPath]);
  await assert.rejects(f.caller().read());
});

test('dispose drains a team request, refusing new calls and later page requests', async t => {
  const f = await team(t);
  const entered = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<unknown>();
  const response = f.server.replies.get(changePath);
  f.server.replies.set(changePath, resume.promise);
  f.server.hooks.set(changePath, entered.resolve);
  const failed = assert.rejects(f.caller().read());
  await entered.promise;
  let finished = false;
  const disposed = f.runtime.dispose().then(() => { finished = true; });
  try {
    await assert.rejects(f.caller().read());
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(finished, false);
  } finally { resume.resolve(response); }
  await Promise.all([failed, disposed]);
  assert.ok(finished);
  assert.deepEqual(f.routes(), [changePath]);
});

test('personal identities and a hold before the next team page cannot dispatch', async t => {
  const f = await team(t);
  f.state.user = member('member-1', 'personal');
  await assert.rejects(f.caller().read());
  assert.deepEqual(f.routes(), []);
  f.state.user = member('member-1', 'org');
  f.server.hooks.set(changePath, f.hold);
  await assert.rejects(f.caller().read());
  assert.deepEqual(f.routes(), [changePath]);
});

test('legacy admission fails closed after a held final read', async t => {
  const f = await team(t);
  const { assertDeliveryCurrent: _, ...legacy } = f.caller().scope;
  f.server.hooks.set(readPath, f.hold);
  await assert.rejects(f.runtime.authorReviewUpdates(legacy));
  assert.equal(fs.existsSync(f.directory), false);
});

test('aborting the first author window keeps the shared refresh alive for a surviving waiter', async t => {
  const f = await team(t);
  const first = f.caller();
  const second = f.caller();
  f.server.hooks.set(changePath, () => first.controller.abort());
  const firstRead = first.read();
  const secondRead = second.read();
  await assert.rejects(firstRead);
  assert.equal((await secondRead).updates.length, 1);
  assert.equal(f.routes().filter(r => r === changePath).length, 1);
  assert.deepEqual(JSON.parse(fs.readFileSync(f.teamFile(), 'utf8')), marker);
});

test('retiring the first author window document does not fail a surviving waiter', async t => {
  const f = await team(t);
  const first = f.caller();
  const second = f.caller();
  f.server.hooks.set(changePath, () => first.retire());
  const firstRead = first.read();
  const secondRead = second.read();
  await assert.rejects(firstRead, /retired document/);
  assert.equal((await secondRead).updates.length, 1);
  assert.equal(f.routes().filter(r => r === changePath).length, 1);
  assert.deepEqual(JSON.parse(fs.readFileSync(f.teamFile(), 'utf8')), marker);
});

test('aborting every concurrent author window cancels the shared in-flight request', async t => {
  const f = await team(t);
  const entered = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<unknown>();
  const response = f.server.replies.get(changePath);
  f.server.replies.set(changePath, resume.promise);
  f.server.hooks.set(changePath, entered.resolve);
  const first = f.caller();
  const second = f.caller();
  const firstRead = first.read();
  const secondRead = second.read();
  try {
    await entered.promise;
    first.controller.abort();
    await assert.rejects(firstRead);
    second.controller.abort();
    await assert.rejects(secondRead);
  } finally { resume.resolve(response); }
  assert.deepEqual(f.routes(), [changePath]);
  assert.equal(fs.existsSync(f.directory), false);
});

test('a waiter arriving while the prior cancelled flight unwinds starts a fresh refresh cleanly', async t => {
  const f = await team(t);
  const entered = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<unknown>();
  const response = f.server.replies.get(changePath);
  f.server.replies.set(changePath, resume.promise);
  f.server.hooks.set(changePath, () => {
    f.server.replies.set(changePath, response);
    f.server.hooks.delete(changePath);
    entered.resolve();
  });
  const first = f.caller();
  const firstRead = first.read();
  try {
    await entered.promise;
    first.controller.abort();
    const secondRead = f.caller().read();
    await assert.rejects(firstRead);
    assert.equal((await secondRead).updates.length, 1);
  } finally { resume.resolve(response); }
  assert.equal(f.routes().filter(r => r === changePath).length, 2);
});

test('a held final read still delivers to a surviving waiter when the initiating caller is legacy', async t => {
  const f = await team(t);
  const { assertDeliveryCurrent: _, ...legacy } = f.caller().scope;
  const second = f.caller();
  f.server.hooks.set(readPath, f.hold);
  const firstRead = f.runtime.authorReviewUpdates(legacy);
  const secondRead = second.read();
  await assert.rejects(firstRead);
  assert.equal((await secondRead).updates[0].unread, false);
  assert.equal(fs.existsSync(f.directory), false);
  assert.equal(f.routes().filter(r => r === changePath).length, 1);
});

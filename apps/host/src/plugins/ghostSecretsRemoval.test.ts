import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { configureHostOwner } from '../agent/claude-auth.mjs';
import { createHeadlessPluginSandbox } from './chromium-sandbox.js';
import { createHostPluginRuntime } from './runtime.js';

const ghost = {
  enabled: true,
  dir: '/plugins/demo',
  approval: { state: 'approved', revision: 'fixture-receipt' },
  manifest: {
    id: 'demo',
    name: 'Demo',
    version: '1.0.0',
    kind: 'chip',
    entry: 'main.js',
    network: {
      hosts: ['api.example.test'],
      secrets: [{
        key: 'token',
        label: 'Token',
        inject: { header: 'Authorization', format: 'Bearer {value}' },
      }],
    },
  },
};

test('Host settings vault removal reports storage failures instead of 204', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-ghost-secrets-'));
  const ownerId = 'fixture-owner';
  configureHostOwner({ userDataDir: root, ownerId });
  const records = new Map<string, string>();
  let removeCalls: string[] = [];
  let failRemove: ((key: string) => boolean) | null = null;
  const warnings: unknown[] = [];
  const log = {
    info() {}, warn(message: string, details?: unknown) { warnings.push([message, details]); },
    error() {}, debug() {}, trace() {}, fatal() {}, child() { return this; },
  };
  let pageHandler: ((request: Request) => Promise<Response>) | null = null;
  let pageHandlerWithCurrent: ((current: () => boolean) => (request: Request) => Promise<Response>) | null = null;
  const runtime = await createHostPluginRuntime({
    profileDir: root,
    ownerId,
    manager: {
      list: () => [ghost],
      listAsync: async () => [ghost],
      findInstalledInstance: (id: string) => (id === 'demo' ? ghost : null),
    } as never,
    credentials: {
      read: (key: string) => records.get(key) ?? null,
      write: (key: string, value: string) => { records.set(key, value); },
      remove: (key: string) => {
        removeCalls.push(key);
        if (failRemove?.(key)) throw new Error('driver failure fake-old-secret-value /private/fixture/secret.enc');
        records.delete(key);
      },
    },
    assets: { executablePath: undefined, bridgeSource: '', nodeWorker: '', libraryWorker: '', async close() {} },
    getLoginEmail: () => null,
    getSession: () => undefined,
    requestFileConfirmation: async () => ({ confirmed: false, reason: 'session_closed' }),
    invalidateFileConfirmations: () => {},
    modelRouteSources: () => ({ localViews: async () => [], localAgents: () => [] }),
    appContext: () => ({ ok: true, context: { region: 'global', locale: 'en' } }),
    publish: () => {},
    log: log as never,
    createSandbox(ports) {
      pageHandlerWithCurrent = (current) => (request) =>
        ports.pageHandler(ghost as never, 'cindy-ghost://demo', current)(request);
      pageHandler = pageHandlerWithCurrent(() => true);
      return createHeadlessPluginSandbox(ports);
    },
  });
  t.after(async () => {
    await runtime.close();
    configureHostOwner({ userDataDir: root, ownerId: null });
    fs.rmSync(root, { recursive: true, force: true });
  });
  assert.ok(pageHandler);
  const request = async (method: string, body = '') => {
    const response = await pageHandler!(new Request('cindy-ghost://demo/secrets/token', {
      method,
      ...(method === 'PUT' || method === 'POST' ? { body, headers: { 'Content-Type': 'application/json' } } : {}),
    }));
    const text = await response.text();
    return text ? { status: response.status, body: text } : { status: response.status };
  };

  runtime.secret.storeGhostSecret('demo', 'token', 'fake-old-secret-value');
  runtime.secret.storeGhostSecret('demo', 'token-reused-credential', 'fake-reference-value');
  failRemove = (key) => key.endsWith('_ghost_secret_demo_token');
  const failedDelete = await request('DELETE');
  assert.deepEqual(failedDelete, { status: 500 });
  assert.equal(failedDelete.body, undefined);
  assert.ok(removeCalls.length > 0);
  const deleteWarnings = JSON.stringify(warnings);
  assert.equal(deleteWarnings.includes('fake-old-secret-value'), false);
  assert.equal(deleteWarnings.includes('driver failure'), false);
  assert.equal(deleteWarnings.includes('/private/fixture'), false);
  assert.equal(runtime.secret.readGhostSecret('demo', 'token'), 'fake-old-secret-value');

  failRemove = null;
  assert.deepEqual(await request('DELETE'), { status: 204 });
  assert.equal(runtime.secret.readGhostSecret('demo', 'token'), null);
  assert.equal(runtime.secret.readGhostSecret('demo', 'token-reused-credential'), null);
  assert.deepEqual(await request('DELETE'), { status: 204 });

  runtime.secret.storeGhostSecret('demo', 'token', 'fake-old-secret-value');
  runtime.secret.storeGhostSecret('demo', 'token-reused-credential', 'fake-reference-value');
  failRemove = (key) => key.endsWith('_ghost_secret_demo_token-reused-credential');
  const failedSave = await request('PUT', '{"value":"fake-new-secret-value-1234"}');
  assert.deepEqual(failedSave, { status: 500 });
  assert.equal(failedSave.body, undefined);
  assert.equal(runtime.secret.readGhostSecret('demo', 'token'), 'fake-new-secret-value-1234');
  assert.equal(runtime.secret.readGhostSecret('demo', 'token-reused-credential'), 'fake-reference-value');

  const attemptsBeforeGuard = removeCalls.length;
  const stale = await pageHandlerWithCurrent!(() => false)(new Request('cindy-ghost://demo/secrets/token', { method: 'DELETE' }));
  assert.equal(stale.status, 403);
  assert.equal(removeCalls.length, attemptsBeforeGuard);

  failRemove = null;
  assert.deepEqual(await request('POST', '{"value":"fake-replacement-secret-5678"}'), { status: 204 });
  assert.equal(runtime.secret.readGhostSecret('demo', 'token'), 'fake-replacement-secret-5678');
  assert.equal(runtime.secret.readGhostSecret('demo', 'token-reused-credential'), null);
});

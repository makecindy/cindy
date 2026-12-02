import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createChatHandler } from './chat.mjs';
import { createWebAuth, WEB_SESSION_SECONDS } from './web-auth.mjs';
import { createUserInputEnqueue } from './agent/user-input.ts';
import { lifoCleanup } from './test-support/cleanup.mjs';
import { configureHostOwner } from './agent/claude-auth.mjs';
import { hostRuntimeLayout } from './runtime-layout.mjs';
import { configureAppDataDir } from '../../desktop/src/main/userDataPath.ts';
import { createDbClientForHandle } from '../../desktop/src/main/localDb/client/createDbClientForHandle.ts';
import { clearCurrentDbClient, setCurrentDbClient } from '../../desktop/src/main/localDb/client/current.ts';
import { dialogueWorkspaceRootDir } from '../../desktop/src/main/localDb/dialogueWorkspace.ts';
import { createUserSession } from '../../desktop/src/main/localDb/ipc/createUserSession.ts';
import { setSessionOpeningModelAdmission } from '../../desktop/src/main/localDb/sessionOpening.ts';
import { openOwnerDatabase } from '../../desktop/src/main/localDb/startupCore.ts';
import { withSessionPermissionChange } from '../../desktop/src/main/maker-ipc/sessionPermissionChange.ts';

for (const [credential, change, stage = 'lookup'] of [['public', 'logout'], ['public', 'generation'],
  ['public', 'disconnect'], ['paired', 'expiry'], ['paired', 'generation'], ['bearer', 'expiry'],
  ['public', 'logout', 'permissions'], ['paired', 'expiry', 'permissions']]) {
  test('in-flight /chat ' + stage + ' with ' + credential + ' credentials and ' + change, { timeout: 15000 }, async t => {
    const { httpResult, startPublicWebFixture } = await import('./test-support/public-web-fixture.mjs');
    let now = 0;
    const webAuth = createWebAuth({ now: () => now });
    const waiting = Promise.withResolvers();
    const resume = Promise.withResolvers();
    const handled = Promise.withResolvers();
    const writes = [];
    const permissions = stage === 'permissions' && withSessionPermissionChange('task', () => resume.promise);
    let disconnect;
    const host = await startPublicWebFixture(t, { deps: ({ events, owner }) => {
      const enqueue = createUserInputEnqueue({ getOwner: () => owner,
        enqueue: async (id, input) => { writes.push(['enqueue', id, input.clientId]); return {}; },
      });
      const handle = createChatHandler({ events,
        readSession: () => {
          if (stage === 'permissions') return { id: 'task', status: 'active' };
          waiting.resolve();
          return resume.promise;
        },
        createSession: async row => { writes.push(['create', row.id]); },
        enqueue(...args) { waiting.resolve(); return enqueue(...args); },
        inputStatus: async () => 'recorded',
      });
      return { webAuth, chatOwnerScope: () => credential === 'public' ? undefined : owner.ownerGeneration,
        async chat(req, res, scope) {
          disconnect = () => res.destroy();
          try { await handle(req, res, scope); } finally { handled.resolve(); }
        },
      };
    } });
    const body = { sessionId: 'task', clientId: 'turn', prompt: 'hello' };
    let cookie, pending;
    if (credential === 'public') {
      const login = await host.login();
      assert.equal(login.status, 303);
      cookie = login.headers['set-cookie'][0].split(';')[0];
      pending = host.post('/chat', body, { cookie });
    } else {
      cookie = 'cindy_host_web=' + webAuth.exchange(webAuth.pair());
      pending = httpResult(host.base, '/chat', { method: 'POST', body: JSON.stringify(body),
        headers: { cookie, ...(credential === 'bearer' && { authorization: 'Bearer ' + host.bearer }) } });
    }
    const transport = Promise.allSettled([pending]);
    await waiting.promise;
    try {
      if (change === 'logout') assert.equal((await host.post('/web/logout', {}, { cookie })).status, 200);
      if (change === 'generation') host.owner.ownerGeneration++;
      if (change === 'expiry') now += WEB_SESSION_SECONDS * 1000;
      if (change === 'disconnect') disconnect();
    } finally { resume.resolve(null); }
    await Promise.all([permissions, handled.promise]);
    const [result] = await transport;
    assert.deepEqual(writes, credential === 'bearer' || change === 'disconnect' ? [['create', 'task'], ['enqueue', 'task', 'turn']] : []);
    assert.equal(host.events.size(), 0);
    if (credential === 'public') assert.equal(result.status, 'rejected');
    else {
      assert.equal(result.status, 'fulfilled');
      if (stage === 'permissions') {
        assert.equal(result.value.status, 200);
        assert.match(result.value.text, /PERMISSION_DENIED/);
      } else assert.equal(result.value.status, credential === 'bearer' ? 200 : change === 'expiry' ? 403 : 409);
    }
  });
}

test('browser task creation rechecks admission after model selection before the workspace and SQLite row', async t => {
  t = lifoCleanup(t);
  const profile = mkdtempSync(path.join(os.tmpdir(), 'cindy-chat-admission-'));
  t.after(() => rmSync(profile, { recursive: true, force: true }));
  const ownerId = 'chat-fixture';
  configureHostOwner({ userDataDir: profile, ownerId });
  configureAppDataDir(path.join(profile, 'app-data'));
  const layout = hostRuntimeLayout();
  const sharedProfile = process.env.XDT_OFFICIAL_SHARED_PROFILE;
  delete process.env.XDT_OFFICIAL_SHARED_PROFILE;
  let opened;
  try {
    opened = await openOwnerDatabase({ userDataDir: profile, ownerId, isPackaged: false,
      drizzleDir: layout.drizzleDir, sqliteVecExtPath: layout.sqliteVecPath });
  } finally { if (sharedProfile !== undefined) process.env.XDT_OFFICIAL_SHARED_PROFILE = sharedProfile; }
  const database = createDbClientForHandle({ db: opened.db, drizzle: opened.drizzle, dispose: async () => opened.db.close() });
  setCurrentDbClient(database, ownerId);
  t.after(async () => { clearCurrentDbClient(); await database.dispose(); });
  const selecting = Promise.withResolvers();
  const resume = Promise.withResolvers();
  setSessionOpeningModelAdmission(async body => { selecting.resolve(); await resume.promise; return body; });
  const session = { id: 'denied', workspaceKind: 'dialogue', agentKind: 'cc', model: 'fixture-model' };
  const announced = [];
  const webAuth = createWebAuth();
  const cookie = 'cindy_host_web=' + webAuth.exchange(webAuth.pair());
  const ports = { senderId: 0, userDataDir: profile, notifyPluginSessionCreated: ({ sessionId }) => announced.push(sessionId),
    assertBeforeCreate: () => { if (!webAuth.accepts(cookie)) throw new Error('pairing expired'); } };
  const refused = assert.rejects(createUserSession(session, ports), /pairing expired/);
  await selecting.promise;
  webAuth.clear();
  resume.resolve();
  await refused;
  const root = dialogueWorkspaceRootDir();
  assert.deepEqual(existsSync(root) ? readdirSync(root, { recursive: true }) : [], []);
  assert.deepEqual(opened.db.prepare('SELECT id FROM sessions').all(), []);
  assert.deepEqual(announced, []);
  const accepted = await createUserSession({ ...session, id: 'accepted' }, { ...ports, assertBeforeCreate: () => {} });
  assert.ok(existsSync(accepted.workingDir));
  assert.deepEqual(opened.db.prepare('SELECT id FROM sessions').all(), [{ id: 'accepted' }]);
  assert.deepEqual(announced, ['accepted']);
});

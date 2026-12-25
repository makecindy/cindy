import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { chromium } from 'playwright-core';

import { readMailCard } from '@cindy/maker-shared/ghost-card-form';
import { commitVolatileAppSession, LOCAL_DATA_OWNER_ID } from '../../../desktop/src/main/appSessionState.ts';
import { ownerScopedPath } from '../../../desktop/src/main/dataOwnerPath.ts';
import { configureAppDataDir } from '../../../desktop/src/main/userDataPath.ts';
import { configureGhostSnapshotProcess } from '../../../desktop/src/main/cindy-brain/ghostSnapshotCapability.ts';
import { getGhostCard } from '../../../desktop/src/main/cindy-brain/cardStoreDb.ts';
import { openOwnerDatabase } from '../../../desktop/src/main/localDb/startupCore.ts';
import { configureSqliteVecExtPath } from '../../../desktop/src/main/localDb/sqliteVecLoader.ts';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.ts';
import { setCurrentDbClient, clearCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.ts';
import { installedGhostStoragePart } from '../../../desktop/src/shared/pluginIdentity.ts';
import { configureHostOwner } from '../agent/claude-auth.mjs';
import { createHostGhostManager } from '../plugins-installed.ts';
import { hostRuntimeLayout } from '../runtime-layout.mjs';
import { createSnapshotProcess } from '../snapshot-process.mjs';
import { lifoCleanup } from '../test-support/cleanup.mjs';
import { createHostPluginRuntime } from './runtime.ts';

const require = createRequire(new URL('../../../desktop/package.json', import.meta.url));
const JSZip = require('jszip');

const sampleDraft = (overrides = {}) => ({
  accountId: 'acc-1',
  draftId: 'draft-1',
  key: '12345678-1234-4234-8234-123456789abc',
  from: 'Me <me@example.test>',
  attachments: [],
  state: 'draft',
  status: 'Synced to Gmail',
  sendLabel: 'Send',
  fromLabel: 'From',
  fields: [
    { name: 'to', label: 'To', value: 'peer@example.test', kind: 'recipients' },
    { name: 'cc', label: 'Cc', value: '', kind: 'recipients' },
    { name: 'bcc', label: 'Bcc', value: '', kind: 'recipients' },
    { name: 'subject', label: 'Subject', value: 'Hello' },
    { name: 'body', label: 'Message', value: 'Draft body', multiline: true },
  ],
  ...overrides,
});

function stubBrowser(t, sendPayload) {
  t.mock.method(chromium, 'launch', async () => {
    const browser = {
      once() {},
      isConnected: () => true,
      async close() {},
      async newContext() {
        return {
          once() {},
          on() {},
          route() {},
          routeWebSocket() {},
          async close() {},
          browser: () => browser,
          async newPage() {
            let closed = false;
            let binding;
            let loadUrl;
            const frame = { url: () => loadUrl };
            const page = {
              on() {},
              isClosed: () => closed,
              mainFrame: () => frame,
              route() {},
              async close() { closed = true; },
              async exposeBinding(_name, handler) { binding = handler; },
              async goto(url) { loadUrl = url; },
              async addScriptTag() {},
              async evaluateHandle() {
                return {
                  async evaluate(_deliver, envelope) {
                    if (envelope.type !== 'tool-call') return true;
                    const result = await sendPayload(envelope.args.payload, () => page.send('send', envelope.args.payload));
                    await page.send('send', { type: 'tool-result', callId: envelope.callId, ok: true, result });
                    return true;
                  },
                };
              },
              send(kind, payload) { return binding({ page, frame }, kind, payload); },
            };
            return page;
          },
        };
      },
    };
    return browser;
  });
}

async function installPlugin(manager, profile, { id, mail }) {
  const zip = new JSZip();
  zip.file('ghost.json', JSON.stringify({
    schemaVersion: 3,
    minCindyVersion: '0.1.61',
    id,
    name: id,
    kind: 'chip',
    version: '1.0.0',
    entry: 'main.js',
    ...(mail ? { mail: true } : {}),
    tools: [{ name: 'run', description: 'test tool', parameters: { type: 'object' } }],
  }));
  zip.file('main.js', '// stubbed by browser substitute');
  const archive = path.join(profile, `${id}.cindy`);
  await fs.writeFile(archive, await zip.generateAsync({ type: 'nodebuffer' }));
  const installed = await manager.install(archive, { namespace: null, uiCapabilityApproved: true });
  assert.ok(installed.ghost, JSON.stringify(installed));
  return installedGhostStoragePart(installed.ghost);
}

test('Node Host wires mail-draft-update and mail-draft-read for mail-declared plugins and rejects undeclared plugins', async t => {
  const cleanup = lifoCleanup(t);
  let holdDuringRead = false;
  let profileHeld = false;
  stubBrowser(t, async (payload, send) => {
    holdDuringRead = payload.callId === 'mail-held-call';
    if (payload.type === 'mail-draft-records' && payload.holdProfile) {
      profileHeld = true;
    }
    try { return await send(); }
    finally { profileHeld = false; }
  });
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-host-mail-cards-'));
  cleanup.after(() => fs.rm(root, { recursive: true, force: true }));
  const profile = path.join(root, 'profile');
  await fs.mkdir(profile, { recursive: true });
  configureHostOwner({ userDataDir: profile, ownerId: null });
  commitVolatileAppSession('local', null, true);
  configureAppDataDir(path.join(root, 'app-data'));
  configureGhostSnapshotProcess(createSnapshotProcess);

  const ownerId = LOCAL_DATA_OWNER_ID;
  const layout = hostRuntimeLayout();
  configureSqliteVecExtPath(layout.sqliteVecPath);
  const opened = await openOwnerDatabase({
    userDataDir: profile,
    ownerId,
    isPackaged: false,
    drizzleDir: layout.drizzleDir,
    sqliteVecExtPath: layout.sqliteVecExtPath,
  });
  const database = createDbClientForHandle({
    db: opened.db,
    drizzle: opened.drizzle,
    dispose: async () => opened.db.close(),
  });
  setCurrentDbClient(database, ownerId);
  const select = database.drizzle.select.bind(database.drizzle);
  t.mock.method(database.drizzle, 'select', (...args) => {
    if (holdDuringRead) {
      holdDuringRead = false;
      profileHeld = true;
    }
    return select(...args);
  });
  cleanup.after(async () => {
    clearCurrentDbClient(database);
    await database.dispose();
  });

  const manager = createHostGhostManager({ userDataDir: profile, ownerId });
  cleanup.after(() => manager.disposeNotificationIndex());
  const mailId = await installPlugin(manager, profile, { id: 'mail-fixture', mail: true });
  const plainId = await installPlugin(manager, profile, { id: 'plain-fixture', mail: false });

  const pushes = [];
  const log = { trace() {}, debug() {}, info() {}, warn() {}, error() {}, fatal() {}, child() { return this; } };
  const runtime = await createHostPluginRuntime({
    profileDir: profile,
    ownerId,
    manager,
    isProfileHeld: () => profileHeld,
    assets: { bridgeSource: '', executablePath: null, nodeWorker: '', libraryWorker: '', close: async () => {} },
    log,
    credentials: { read: () => null, write() {}, remove() {} },
    getLoginEmail: () => null,
    getSession: () => undefined,
    invalidateFileConfirmations() {}, requestFileConfirmation: async () => false,
    modelRouteSources: () => ({ localViews: async () => [], localAgents: () => [] }),
    appContext: () => ({ ok: true, context: { region: 'global', locale: 'en' } }),
    publish: (channel, payload) => pushes.push({ channel, payload }),
  });
  cleanup.after(() => runtime.close());

  runtime.cards.registerCall('mail-call-1', { ghostId: mailId, sessionId: 'sess-1', toolUseId: null });
  const firstDraft = sampleDraft();
  const published = await runtime.callTool({
    ghostId: mailId,
    tool: 'run',
    args: { payload: { type: 'mail-draft-update', callId: 'mail-call-1', draft: firstDraft } },
    timeoutMs: 2_500,
  });
  assert.equal(published.ok, true);
  assert.deepEqual(published.result, { ok: true });
  const stored1 = await getGhostCard('mail-call-1');
  assert.ok(stored1);
  assert.equal(readMailCard(stored1.html)?.draftId, 'draft-1');
  assert.ok(pushes.some(p => p.channel === 'ghosts:card-updated' && p.payload.callId === 'mail-call-1'));

  const restored = await runtime.callTool({
    ghostId: mailId,
    tool: 'run',
    args: { payload: { type: 'mail-draft-read', callId: 'mail-call-1' } },
    timeoutMs: 2_500,
  });
  assert.equal(restored.ok, true);
  assert.equal(restored.result.ok, true);
  assert.equal(restored.result.draft.draftId, 'draft-1');
  assert.equal(restored.result.draft.fields[4].value, 'Draft body');

  runtime.cards.registerCall('mail-call-2', { ghostId: mailId, sessionId: 'sess-1', toolUseId: null });
  const secondDraft = sampleDraft({ key: '22345678-1234-4234-8234-123456789abc' });
  const published2 = await runtime.callTool({
    ghostId: mailId,
    tool: 'run',
    args: { payload: { type: 'mail-draft-update', callId: 'mail-call-2', draft: secondDraft } },
    timeoutMs: 2_500,
  });
  assert.equal(published2.ok, true);
  assert.deepEqual(published2.result, { ok: true });
  assert.equal(readMailCard((await getGhostCard('mail-call-1')).html)?.supersededBy, 'mail-call-2');

  runtime.cards.registerCall('plain-call-1', { ghostId: plainId, sessionId: 'sess-1', toolUseId: null });
  const deniedUpdate = await runtime.callTool({
    ghostId: plainId,
    tool: 'run',
    args: { payload: { type: 'mail-draft-update', callId: 'plain-call-1', draft: sampleDraft() } },
    timeoutMs: 2_500,
  });
  assert.equal(deniedUpdate.ok, true);
  assert.deepEqual(deniedUpdate.result, { ok: false });
  assert.equal(await getGhostCard('plain-call-1'), null);

  const deniedRead = await runtime.callTool({
    ghostId: plainId,
    tool: 'run',
    args: { payload: { type: 'mail-draft-read', callId: 'mail-call-1' } },
    timeoutMs: 2_500,
  });
  assert.equal(deniedRead.ok, true);
  assert.deepEqual(deniedRead.result, { ok: false });

  runtime.cards.registerCall('mail-held-call', { ghostId: mailId, sessionId: 'sess-1', toolUseId: null });
  const heldUpdate = await runtime.callTool({
    ghostId: mailId,
    tool: 'run',
    args: { payload: { type: 'mail-draft-update', callId: 'mail-held-call', draft: sampleDraft() } },
    timeoutMs: 2_500,
  });
  assert.equal(heldUpdate.ok, true);
  assert.deepEqual(heldUpdate.result, { ok: false });
  assert.equal(await getGhostCard('mail-held-call'), null);
  assert.equal(pushes.some(push => push.payload.callId === 'mail-held-call'), false);
  assert.equal(readMailCard((await getGhostCard('mail-call-2')).html)?.supersededBy, undefined);

  const legacyKvPath = ownerScopedPath(profile, ownerId, 'ghost-kv', `${mailId}.json`);
  const hostRecordsPath = ownerScopedPath(profile, ownerId, 'ghost-mail-records', `${mailId}.json`);
  const legacyContinueKey = '32345678-1234-4234-8234-123456789abc';
  const legacyMailDraftCards = {
    [legacyContinueKey]: {
      account: 'acc-1',
      draftId: 'draft-continue',
      callId: 'mail-call-continue',
      state: 'sent',
      receipt: { messageId: 'msg-continue' },
      updatedAt: 100,
    },
  };
  for (let i = 0; i < 270; i += 1) {
    const id = `40000000-0000-4000-8000-${String(i).padStart(12, '0')}`;
    legacyMailDraftCards[id] = {
      account: 'acc-1',
      draftId: `legacy-${i}`,
      fingerprint: 'f'.repeat(64),
      callId: `legacy-call-${i}`,
      state: 'sent',
      receipt: { messageId: `m-${i}` },
      updatedAt: 200 + i,
    };
  }
  const oversizedLegacyKv = {
    accountNicknames: { 'acc-1': 'Work' },
    mailDraftCards: legacyMailDraftCards,
  };
  assert.ok(Buffer.byteLength(JSON.stringify(oversizedLegacyKv), 'utf8') > 64 * 1024);
  await fs.mkdir(path.dirname(legacyKvPath), { recursive: true });
  await fs.writeFile(legacyKvPath, JSON.stringify(oversizedLegacyKv), 'utf8');

  const heldRecords = await runtime.callTool({
    ghostId: mailId,
    tool: 'run',
    args: { payload: { type: 'mail-draft-records', op: 'read', holdProfile: true } },
    timeoutMs: 2_500,
  });
  assert.equal(heldRecords.ok, true);
  assert.deepEqual(heldRecords.result, { ok: false });
  await assert.rejects(() => fs.access(hostRecordsPath));
  assert.ok(Object.hasOwn(JSON.parse(await fs.readFile(legacyKvPath, 'utf8')), 'mailDraftCards'));

  const deniedRecords = await runtime.callTool({
    ghostId: plainId,
    tool: 'run',
    args: { payload: { type: 'mail-draft-records', op: 'read' } },
    timeoutMs: 2_500,
  });
  assert.equal(deniedRecords.ok, true);
  assert.deepEqual(deniedRecords.result, { ok: false });

  const migratedRead = await runtime.callTool({
    ghostId: mailId,
    tool: 'run',
    args: { payload: { type: 'mail-draft-records', op: 'read' } },
    timeoutMs: 2_500,
  });
  assert.equal(migratedRead.ok, true);
  assert.equal(migratedRead.result.ok, true);
  assert.equal(Object.keys(migratedRead.result.records).length, 271);
  assert.deepEqual(migratedRead.result.records[legacyContinueKey].receipt, { messageId: 'msg-continue' });
  assert.deepEqual(JSON.parse(await fs.readFile(legacyKvPath, 'utf8')), { accountNicknames: { 'acc-1': 'Work' } });
  const persistedDoc = JSON.parse(await fs.readFile(hostRecordsPath, 'utf8'));
  assert.equal(persistedDoc.migratedFromKv, true);
  assert.equal(persistedDoc.legacyKvCleaned, true);

  const newRecordKey = '52345678-1234-4234-8234-123456789abc';
  const mutated = await runtime.callTool({
    ghostId: mailId,
    tool: 'run',
    args: {
      payload: {
        type: 'mail-draft-records',
        op: 'mutate',
        upsert: {
          [newRecordKey]: {
            account: 'acc-1',
            draftId: 'draft-new',
            callId: 'mail-call-new',
            state: 'draft',
            updatedAt: 999,
          },
        },
        protectedKey: newRecordKey,
      },
    },
    timeoutMs: 2_500,
  });
  assert.equal(mutated.ok, true);
  assert.deepEqual(mutated.result, { ok: true });
  assert.deepEqual(JSON.parse(await fs.readFile(legacyKvPath, 'utf8')), { accountNicknames: { 'acc-1': 'Work' } });
  assert.equal(JSON.parse(await fs.readFile(hostRecordsPath, 'utf8')).records[newRecordKey].draftId, 'draft-new');
});

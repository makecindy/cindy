import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { once } from 'node:events';
import { COMPOSER_DRAFTS_IPC } from '../../../../packages/maker-shared/src/hostIpcEntries/composerDrafts.ts';
import { findHostIpcEntry } from '@cindy/maker-shared/host-ipc-registry';
import { getActiveDataOwnerPushStamp } from '../../../desktop/src/main/appSessionState.ts';
import { createHostIpcProxy } from '../../../desktop/src/main/host-ipc-proxy.ts';
import { composerDraftsAssembly } from '../assembly/composer-drafts.ts';
import { createHostServer } from '../server.mjs';
import { createEventHub } from '../events.mjs';
import { createSkillhubHostIpcRoute } from '../skills/skillhub-ipc-route.ts';
import { COMPOSER_DRAFT_NEW_SESSION_KEY, buildAttachmentOssRef } from '@cindy/device-link';
import { configureAppDataDir, configureUserDataDir } from '../../../desktop/src/main/userDataPath.ts';
import { ownerScopedPath } from '../../../desktop/src/main/ownerContext.ts';
import { configureHostOwner } from './claude-auth.mjs';

const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-composer-drafts-'));
const physical = path.join(temporary, 'data-disk');
const profile = path.join(temporary, 'profile');
fs.mkdirSync(physical);
fs.symlinkSync(physical, profile, process.platform === 'win32' ? 'junction' : 'dir');
configureUserDataDir(profile);
configureAppDataDir(profile);
configureHostOwner({ userDataDir: profile, ownerId: 'composer-drafts-host-test' });

const {
  clearHostComposerDraftForLifecycle,
  configureHostComposerDraftAttachmentDownloader,
  configureHostComposerDraftWrites,
  drainHostComposerDrafts,
  getHostComposerDraft,
  getHostProtectedDraftMediaUrlsSync,
  listHostComposerDrafts,
  mutateHostComposerDraft,
  resetHostComposerDraftsCacheForTest,
  subscribeHostComposerDraftChanges,
} = await import('./composer-drafts.ts');

const { hostBlobStore } = await import('../media-store.ts');

test('Host composer drafts persist through a relocated profile, protect blob URLs, and clear on session delete', async (t) => {
  t.after(() => {
    resetHostComposerDraftsCacheForTest();
    fs.rmSync(temporary, { recursive: true, force: true });
  });
  const events = [];
  const off = subscribeHostComposerDraftChanges((event) => events.push(event));
  t.after(off);

  const setRes = await mutateHostComposerDraft(
    { op: 'setText', sessionKey: COMPOSER_DRAFT_NEW_SESSION_KEY, text: 'hello host' },
    { caller: 'remote', sourceDeviceId: 'iphone-1' },
  );
  assert.equal(setRes.applied, true);
  assert.equal(setRes.draft?.text, 'hello host');
  assert.equal(events.length, 1);
  assert.equal(events[0].op, 'setText');

  const blob = await hostBlobStore.writeBlob({ buffer: Buffer.from('draft attachment'), mimeType: 'image/png' });
  const attRes = await mutateHostComposerDraft(
    {
      op: 'addAttachment',
      sessionKey: 'sess-9',
      attachment: {
        id: 'att-1',
        name: 'img.png',
        mimeType: 'image/png',
        size: 1024,
        ext: '.png',
        category: 'image',
        mediaUrl: blob.url,
      },
    },
    { caller: 'remote', sourceDeviceId: 'iphone-1' },
  );
  assert.equal(attRes.applied, true);
  assert.deepEqual(getHostProtectedDraftMediaUrlsSync('composer-drafts-host-test'), [blob.url]);

  resetHostComposerDraftsCacheForTest();
  const listed = await listHostComposerDrafts();
  assert.equal(listed.drafts.length, 2);
  const fetched = await getHostComposerDraft(COMPOSER_DRAFT_NEW_SESSION_KEY);
  assert.equal(fetched.draft?.text, 'hello host');

  await clearHostComposerDraftForLifecycle('sess-9', 'deleted');
  assert.equal((await getHostComposerDraft('sess-9')).draft, null);
  assert.deepEqual(getHostProtectedDraftMediaUrlsSync('composer-drafts-host-test'), []);

  const instanceId = 'drafts-test';
  const owner = getActiveDataOwnerPushStamp();
  const assertWritable = () => {};
  const localDbAdmission = { readOwnerStamp: getActiveDataOwnerPushStamp, profileHoldGeneration: () => 1,
    isOwnerBoundaryPending: () => false, assertWritable };
  const bindings = composerDraftsAssembly.bind({ localDbAdmission });
  const ipcRoute = createSkillhubHostIpcRoute({ instanceId, bindings, entries: COMPOSER_DRAFTS_IPC,
    readOwnerStamp: getActiveDataOwnerPushStamp, assertWritable });
  const server = createHostServer({ token: 'draft-test-token', instanceId, events: createEventHub(), ipcRoute,
    isOwnerReady: () => true, profileHold: () => null, readOwnerStamp: getActiveDataOwnerPushStamp });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.close(); server.closeAllConnections(); });
  const proxy = createHostIpcProxy({ baseUrl: 'http://127.0.0.1:' + server.address().port,
    token: 'draft-test-token', instanceId, readOwner: () => ({ ...owner, canEnterApp: true }), applyAuthState() {} });
  for (const entry of COMPOSER_DRAFTS_IPC) assert.equal(findHostIpcEntry(entry.channel), undefined);
  const write = findHostIpcEntry('maker:composer-draft:mutate', COMPOSER_DRAFTS_IPC);
  const edit = { op: 'setText', sessionKey: COMPOSER_DRAFT_NEW_SESSION_KEY, text: 'edited from window' };
  await assert.rejects(proxy.invoke(write, [edit, { ...owner, ownerGeneration: owner.ownerGeneration + 1 }]), /OWNER_CHANGED/);
  assert.equal((await proxy.invoke(write, [edit, owner])).applied, true);
  const windowList = await proxy.invoke(findHostIpcEntry('maker:composer-draft:list', COMPOSER_DRAFTS_IPC), []);
  assert.equal(windowList.drafts[0].text, 'edited from window');
  assert.equal((await getHostComposerDraft(COMPOSER_DRAFT_NEW_SESSION_KEY)).draft.text, 'edited from window');

  configureHostComposerDraftAttachmentDownloader(async (_ossKey, dest) => {
    await fs.promises.writeFile(dest, 'remote pdf payload', 'utf8');
  });
  const remotePdfRef = buildAttachmentOssRef({
    ossKey: 'cindy/device-link/att/spec.pdf',
    mimeType: 'application/pdf',
    originalName: 'spec.pdf',
    size: 18,
    sha256: 'c'.repeat(64),
  });
  const materialized = await mutateHostComposerDraft(
    {
      op: 'addAttachment',
      sessionKey: 'sess-remote-file',
      attachment: {
        id: 'pdf-1',
        name: 'spec.pdf',
        mimeType: 'application/pdf',
        size: 18,
        ext: '.pdf',
        category: 'pdf',
        remoteRef: remotePdfRef,
      },
    },
    { caller: 'remote', sourceDeviceId: 'iphone-1' },
  );
  assert.equal(materialized.applied, true);
  assert.ok(materialized.attachment?.stagedPath);
  assert.equal(fs.readFileSync(materialized.attachment.stagedPath, 'utf8'), 'remote pdf payload');
  const file = ownerScopedPath('composer-drafts.json');
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  saved.drafts['sess-remote-file'].updatedAt = 1;
  const before = JSON.stringify(saved);
  fs.writeFileSync(file, before);
  resetHostComposerDraftsCacheForTest();
  const snapshot = await listHostComposerDrafts();
  assert.equal(snapshot.drafts.some(row => row.sessionKey === 'sess-remote-file'), false);
  assert.ok(snapshot.clearedBySessionKey['sess-9'] > 0);
  assert.equal(fs.readFileSync(file, 'utf8'), before);
  assert.equal(fs.readFileSync(materialized.attachment.stagedPath, 'utf8'), 'remote pdf payload');

  const outboxFile = ownerScopedPath('desktop-remote-outbox.json');
  const queued = { clientId: 'message', content: 'queued attachment', createdAt: new Date().toISOString(),
    attachments: [{ ...materialized.attachment, path: materialized.attachment.stagedPath }] };
  fs.writeFileSync(outboxFile, JSON.stringify({ version: 1, nextSeq: 2, records: [{
    kind: 'message', deviceId: 'peer', sessionId: 'session', clientId: 'message',
    createdAt: Date.now(), updatedAt: Date.now(), localSeq: 1, queued,
  }] }));
  await mutateHostComposerDraft({ op: 'setText', sessionKey: 'local', text: 'prune expired row' }, { caller: 'local' });
  assert.equal(fs.readFileSync(materialized.attachment.stagedPath, 'utf8'), 'remote pdf payload');

  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  let generation = 1;
  configureHostComposerDraftWrites(() => {
    const captured = generation;
    return () => { if (captured !== generation) throw new Error('fixture lost write admission'); };
  });
  configureHostComposerDraftAttachmentDownloader(async (_key, dest) => {
    entered.resolve();
    await release.promise;
    await fs.promises.writeFile(dest, 'late');
  });
  const old = mutateHostComposerDraft({ op: 'addAttachment', sessionKey: 'late',
    attachment: { id: 'late', name: 'late.pdf', category: 'pdf', mimeType: 'application/pdf',
      size: 4, ext: '.pdf', remoteRef: remotePdfRef } }, { caller: 'remote', sourceDeviceId: 'peer' });
  await entered.promise;
  generation++;
  const rejected = assert.rejects(old, /fixture lost write admission/);
  let drained = false;
  const draining = drainHostComposerDrafts().then(() => { drained = true; });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(drained, false);
  const priorBytes = fs.readFileSync(file);
  release.resolve();
  await Promise.all([draining, rejected]);
  assert.deepEqual(fs.readFileSync(file), priorBytes);
  assert.equal(events.filter(event => event.sessionKey === 'late').length, 0);

});

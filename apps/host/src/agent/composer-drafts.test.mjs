import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { once } from 'node:events';
import { COMPOSER_DRAFTS_IPC } from '../../../../packages/maker-shared/src/hostIpcEntries/composerDrafts.ts';
import {
  HOST_INSTANCE_HEADER,
  HOST_IPC_CALLER_DOCUMENT_HEADER,
  HOST_IPC_CONTRACT_HEADER,
  findHostIpcEntry,
  hostIpcFingerprint,
} from '@cindy/maker-shared/host-ipc-registry';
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

const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-composer-drafts-'));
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

test('Host composer drafts persist, broadcast changes, protect blob URLs, and clear on session delete', async (t) => {
  t.after(() => {
    resetHostComposerDraftsCacheForTest();
    fs.rmSync(profile, { recursive: true, force: true });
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
  for (const entry of COMPOSER_DRAFTS_IPC) assert.deepEqual(findHostIpcEntry(entry.channel), { ...entry, documentScope: 'connection' });
  const write = findHostIpcEntry('maker:composer-draft:mutate', COMPOSER_DRAFTS_IPC);
  const edit = { op: 'setText', sessionKey: COMPOSER_DRAFT_NEW_SESSION_KEY, text: 'edited from window' };
  await assert.rejects(proxy.invoke(write, [edit, { ...owner, ownerGeneration: owner.ownerGeneration + 1 }]), /OWNER_CHANGED/);
  await assert.rejects(proxy.invoke(write, [edit, owner]), /PERMISSION_DENIED/);
  await assert.rejects(proxy.invoke(findHostIpcEntry('maker:composer-draft:list', COMPOSER_DRAFTS_IPC), []), /PERMISSION_DENIED/);
  assert.equal((await mutateHostComposerDraft(edit, { caller: 'local' })).applied, true);
  const windowList = await listHostComposerDrafts();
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

test('Host IPC contract validation keeps cacheUrlShared and stagedPathShared on mutate and list without result_mismatch', async (t) => {
  fs.mkdirSync(profile, { recursive: true });
  resetHostComposerDraftsCacheForTest();
  configureHostComposerDraftWrites(() => () => {});
  t.after(() => {
    resetHostComposerDraftsCacheForTest();
    fs.rmSync(profile, { recursive: true, force: true });
  });
  const mismatches = [];
  const owner = getActiveDataOwnerPushStamp();
  const assertWritable = () => {};
  const localDbAdmission = {
    readOwnerStamp: getActiveDataOwnerPushStamp,
    profileHoldGeneration: () => 1,
    isOwnerBoundaryPending: () => false,
    assertWritable,
  };
  const bindings = composerDraftsAssembly.bind({ localDbAdmission });
  const instanceId = 'shared-flags-contract-test';
  const ipcRoute = createSkillhubHostIpcRoute({
    instanceId,
    bindings,
    entries: COMPOSER_DRAFTS_IPC,
    readOwnerStamp: getActiveDataOwnerPushStamp,
    assertWritable,
    log: (event) => {
      if (event.outcome === 'result_mismatch') mismatches.push(event);
    },
  });
  const mutateEntry = findHostIpcEntry('maker:composer-draft:mutate', COMPOSER_DRAFTS_IPC);
  const listEntry = findHostIpcEntry('maker:composer-draft:list', COMPOSER_DRAFTS_IPC);
  const baseHeaders = {
    [HOST_INSTANCE_HEADER]: instanceId,
    [HOST_IPC_CALLER_DOCUMENT_HEADER]: 'doc-shared-contract',
  };
  const stagedPath = path.join(profile, 'shared-contract-deploy.bin');
  fs.writeFileSync(stagedPath, '#!/bin/sh\necho shared\n');

  const mutateReply = await ipcRoute.handle({
    channel: mutateEntry.channel,
    caller: 'local-api:test',
    trustedNativeClient: true,
    assertCallerAuthorized: () => {},
    headers: { ...baseHeaders, [HOST_IPC_CONTRACT_HEADER]: hostIpcFingerprint(mutateEntry) },
    body: {
      owner,
      args: [{
        op: 'addAttachment',
        sessionKey: 'sess-shared-contract',
        attachment: {
          id: 'att-shared-contract',
          name: 'deploy.sh',
          mimeType: 'application/x-sh',
          size: 22,
          ext: '.sh',
          category: 'file',
          stagedPath,
          cacheUrlShared: true,
          stagedPathShared: true,
        },
        updatedAt: Date.now(),
      }],
    },
  });
  assert.equal(mutateReply.status, 200, JSON.stringify(mutateReply.body));
  assert.equal(mutateReply.body.ok, true);
  assert.equal(mutateReply.body.result.applied, true);
  assert.equal(mutateReply.body.result.attachment.cacheUrlShared, true);
  assert.equal(mutateReply.body.result.attachment.stagedPathShared, true);
  assert.equal(mutateReply.body.result.draft.attachments[0].cacheUrlShared, true);
  assert.equal(mutateReply.body.result.draft.attachments[0].stagedPathShared, true);

  const listReply = await ipcRoute.handle({
    channel: listEntry.channel,
    caller: 'local-api:test',
    trustedNativeClient: true,
    assertCallerAuthorized: () => {},
    headers: { ...baseHeaders, [HOST_IPC_CONTRACT_HEADER]: hostIpcFingerprint(listEntry) },
    body: { owner, args: [] },
  });
  assert.equal(listReply.status, 200);
  assert.equal(listReply.body.ok, true);
  const draft = listReply.body.result.drafts.find(item => item.sessionKey === 'sess-shared-contract');
  assert.equal(draft.attachments[0].cacheUrlShared, true);
  assert.equal(draft.attachments[0].stagedPathShared, true);
  assert.deepEqual(mismatches, []);
});

test('Host remote draft attachment staging sanitizes Windows-unsafe names and reclaims orphans on owner switch', async (t) => {
  fs.mkdirSync(profile, { recursive: true });
  resetHostComposerDraftsCacheForTest();
  configureHostOwner({ userDataDir: profile, ownerId: 'composer-drafts-win-owner-a' });
  configureHostComposerDraftWrites(() => () => {});
  t.after(() => {
    resetHostComposerDraftsCacheForTest();
    configureHostOwner({ userDataDir: profile, ownerId: 'composer-drafts-host-test' });
    fs.rmSync(profile, { recursive: true, force: true });
  });

  configureHostComposerDraftAttachmentDownloader(async (_ossKey, dest) => {
    await fs.promises.writeFile(dest, 'win-safe payload', 'utf8');
  });

  const cases = [
    { id: 'trail-dot', originalName: 'report.pdf.', expectedExt: '.pdf' },
    { id: 'long-ext', originalName: `${'a'.repeat(119)}.pdf`, expectedExt: '.pdf' },
    { id: 'reserved-win', originalName: 'CON.pdf', expectedExt: '.pdf' },
    { id: 'win-sep', originalName: 'C:\\Users\\alice\\nested\\brief.pdf', expectedExt: '.pdf' },
  ];
  for (const item of cases) {
    const ref = buildAttachmentOssRef({
      ossKey: `cindy/device-link/att/${item.id}`,
      mimeType: 'application/pdf',
      originalName: item.originalName,
      size: 16,
      sha256: 'd'.repeat(64),
    });
    const res = await mutateHostComposerDraft(
      {
        op: 'addAttachment',
        sessionKey: 'sess-win-names',
        attachment: {
          id: item.id,
          name: item.originalName,
          mimeType: 'application/pdf',
          size: 16,
          ext: '.pdf',
          category: 'pdf',
          remoteRef: ref,
        },
      },
      { caller: 'remote', sourceDeviceId: 'iphone-1' },
    );
    assert.equal(res.applied, true);
    const stagedPath = res.attachment?.stagedPath;
    assert.ok(stagedPath);
    const base = path.basename(stagedPath);
    assert.equal(base.endsWith('.'), false, `staged filename must not end with dot: ${base}`);
    assert.equal(path.extname(base).toLowerCase(), item.expectedExt);
    assert.equal(res.attachment?.ext, item.expectedExt);
    assert.equal(fs.readFileSync(stagedPath, 'utf8'), 'win-safe payload');
    if (process.platform === 'win32') {
      const cmdOutput = execFileSync('cmd.exe', ['/c', 'type', stagedPath], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      assert.equal(cmdOutput, 'win-safe payload');
    }
    if (item.id === 'win-sep') {
      assert.equal(base.includes('Users'), false);
    }
    if (item.id === 'reserved-win') {
      const stem = base.slice(37).replace(/\.[^.]+$/, '');
      assert.notEqual(stem.toUpperCase(), 'CON');
    }
  }

  const ownerADraftsDir = path.join(ownerScopedPath('chat-attachments'), 'drafts');
  const beforeSwitchFiles = new Set(fs.readdirSync(ownerADraftsDir));
  const blocked = Promise.withResolvers();
  const entered = Promise.withResolvers();
  const originalOpen = fs.promises.open;
  t.mock.method(fs.promises, 'open', async (filePath, flags, mode) => {
    const handle = await originalOpen(filePath, flags, mode);
    if (
      typeof filePath === 'string' &&
      filePath.endsWith('switch-leak.pdf') &&
      typeof flags === 'number' &&
      (flags & fs.constants.O_CREAT) !== 0
    ) {
      entered.resolve();
      await blocked.promise;
    }
    return handle;
  });
  const switchRef = buildAttachmentOssRef({
    ossKey: 'cindy/device-link/att/switch-leak.pdf',
    mimeType: 'application/pdf',
    originalName: 'switch-leak.pdf',
    size: 16,
    sha256: 'e'.repeat(64),
  });
  const pending = mutateHostComposerDraft(
    {
      op: 'addAttachment',
      sessionKey: 'sess-switch-leak',
      attachment: {
        id: 'att-switch-leak',
        name: 'switch-leak.pdf',
        mimeType: 'application/pdf',
        size: 16,
        ext: '.pdf',
        category: 'pdf',
        remoteRef: switchRef,
      },
    },
    { caller: 'remote', sourceDeviceId: 'iphone-1' },
  );
  await entered.promise;
  configureHostOwner({ userDataDir: profile, ownerId: 'composer-drafts-win-owner-b' });
  blocked.resolve();
  await assert.rejects(pending, /Account boundary changed/);
  const afterSwitchFiles = fs.readdirSync(ownerADraftsDir).filter((name) => !beforeSwitchFiles.has(name));
  assert.deepEqual(afterSwitchFiles, []);
});

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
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
  getHostComposerDraft,
  getHostProtectedDraftMediaUrlsSync,
  listHostComposerDrafts,
  mutateHostComposerDraft,
  resetHostComposerDraftsCacheForTest,
  subscribeHostComposerDraftChanges,
} = await import('./composer-drafts.ts');

const BLOB_URL = `cindy-media://blobs/${'f'.repeat(64)}.png`;

test('Host composer drafts persist, broadcast changes, protect blob URLs, and clear on session delete', async (t) => {
  t.after(() => {
    resetHostComposerDraftsCacheForTest();
    fs.rmSync(profile, { recursive: true, force: true });
  });
  fs.mkdirSync(ownerScopedPath(), { recursive: true });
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
        mediaUrl: BLOB_URL,
      },
    },
    { caller: 'remote', sourceDeviceId: 'iphone-1' },
  );
  assert.equal(attRes.applied, true);
  assert.deepEqual(getHostProtectedDraftMediaUrlsSync(), [BLOB_URL]);

  resetHostComposerDraftsCacheForTest();
  const listed = await listHostComposerDrafts();
  assert.equal(listed.drafts.length, 2);
  const fetched = await getHostComposerDraft(COMPOSER_DRAFT_NEW_SESSION_KEY);
  assert.equal(fetched.draft?.text, 'hello host');

  await clearHostComposerDraftForLifecycle('sess-9', 'deleted');
  assert.equal((await getHostComposerDraft('sess-9')).draft, null);
  assert.deepEqual(getHostProtectedDraftMediaUrlsSync(), []);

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
});

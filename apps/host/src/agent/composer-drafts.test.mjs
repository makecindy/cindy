import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { COMPOSER_DRAFT_NEW_SESSION_KEY } from '@cindy/device-link';
import { configureAppDataDir, configureUserDataDir } from '../../../desktop/src/main/userDataPath.ts';
import { configureHostOwner } from './claude-auth.mjs';

const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-composer-drafts-'));
configureUserDataDir(profile);
configureAppDataDir(profile);
configureHostOwner({ userDataDir: profile, ownerId: 'composer-drafts-host-test' });

const {
  clearHostComposerDraftForLifecycle,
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
});

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { createPluginHandoffAuthorStage5 } from './plugin-handoff-author-stage5.js';
import { GhostHandoffStore } from '../../../desktop/src/main/cindy-brain/handoffStore.js';
import { createHandoffFolderReceipts } from '../../../desktop/src/main/cindy-brain/handoffFolder.js';

test('binds handoff receipts to the original document and checks hold again at queued deletion', async t => {
  const temporary = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-handoff-assembly-'));
  t.after(() => fs.rm(temporary, { recursive: true, force: true }));
  const root = path.join(temporary, 'owners', 'account', 'handoff');
  const store = new GhostHandoffStore({ root: () => root });
  const folders = createHandoffFolderReceipts({ store: () => store, localOwner: () => 'account',
    owner: () => 'account', key: id => id, open: async () => '' });
  let document = {}, generation = 1, authorized = true;
  const unavailable = (): never => { throw Error('unexpected operation'); };
  const operations = createPluginHandoffAuthorStage5({
    owner: () => 'account', profileHoldGeneration: () => generation,
    capture: () => ({ owner: 'account', document, profileHoldGeneration: generation,
      signal: new AbortController().signal,
      assertAuthorized() { if (!authorized) throw Error('authorization revoked'); }, assertWritable() {} }),
    handoff: { store, folders, key: id => id },
    reuse: { find: unavailable, requireAvailable: unavailable, withLock: unavailable, notify: unavailable,
      saved: { reuse: unavailable, disconnect: unavailable },
      oauth: { reuseAccount: unavailable, listAccounts: unavailable, disconnectAccount: unavailable } },
    route: { ownerScope: unavailable, findPlugin: unavailable, readPublishedModels: unavailable, screen: unavailable,
      localViews: unavailable, remoteViews: unavailable, localAgents: unavailable,
      harnessInstalled: unavailable, recordUsage: unavailable, warn: unavailable },
    publish: unavailable, prepare: unavailable, submit: unavailable,
    admission: { submissions: new Map(), track: unavailable, assertWritableInstance: unavailable,
      getPreparedContribution: unavailable, assertPreparedInstallation: unavailable, assertPreparedContent: unavailable,
      releasePreparedContribution: unavailable, safeCode: unavailable },
  });
  const [file] = await store.import('art', [{ name: 'a.txt', bytes: Buffer.from('a') }], () => {});
  const listed = await operations['ghosts:handoff-list']('art', true);
  assert.ok(listed && 'source' in listed && listed.source);
  assert.ok(await folders.folder(document, 'art', listed.source, false));
  document = {};
  assert.equal(await folders.folder(document, 'art', listed.source, false), null);
  const deletion = operations['ghosts:handoff-delete']('art', file.ref);
  generation++;
  await assert.rejects(deletion, /authority changed/);
  assert.equal((await store.list('art')).length, 1);
  const rm = fs.rm;
  let afterCommit = () => { generation++; };
  t.mock.method(fs, 'rm', (target: Parameters<typeof rm>[0], options: Parameters<typeof rm>[1]) => {
    if (typeof target === 'string' && path.basename(target).startsWith('del-')) afterCommit();
    return rm(target, options);
  });
  assert.deepEqual(await operations['ghosts:handoff-delete']('art', file.ref), { existed: true });
  assert.equal(generation, 3);
  assert.equal((await store.list('art')).length, 0);
  const [other] = await store.import('art', [{ name: 'b.txt', bytes: Buffer.from('b') }], () => {});
  afterCommit = () => { authorized = false; };
  await assert.rejects(operations['ghosts:handoff-delete']('art', other.ref), /authorization revoked/);
  assert.equal((await store.list('art')).length, 0);
  if (process.env.CINDY_TEST_SLOW_FS === '1') {
    const delay = Reflect.get(globalThis, Symbol.for('cindy.testSlowFs')) as { first: number[] };
    assert.ok(delay.first.length > 0 && delay.first.every(value => value > 0));
    t.diagnostic('filesystem delays ms ' + delay.first.join(','));
  }
});

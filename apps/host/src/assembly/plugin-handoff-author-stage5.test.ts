import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { createPluginHandoffAuthorStage5 } from './plugin-handoff-author-stage5.js';
import { GhostHandoffStore } from '../../../desktop/src/main/cindy-brain/handoffStore.js';
import { createHandoffFolderReceipts } from '../../../desktop/src/main/cindy-brain/handoffFolder.js';
import type { PreparedEntry } from '../../../desktop/src/main/plugin-contributions/prepared.js';

type StagePorts = Parameters<typeof createPluginHandoffAuthorStage5>[0];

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
      releasePreparedContribution: unavailable, safeCode: unavailable, reportUploadFailure: unavailable },
    contributionOwner: unavailable,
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

async function discardFixture(t: TestContext) {
  const temporary = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-contribution-discard-'));
  t.after(() => fs.rm(temporary, { recursive: true, force: true }));
  const state = { owner: 'account', contributionOwner: 'contributor', generation: 1, authorized: true, now: 1_000,
    afterEntry: () => {}, beforeRelease: () => {}, afterRelease: () => {}, releaseFailure: null as Error | null };
  const table = new Map<string, PreparedEntry>();
  const released: string[] = [];
  async function add(id: string, options: Partial<Pick<PreparedEntry, 'owner' | 'pinned' | 'expiresAt'>> = {}) {
    const directory = path.join(temporary, id);
    await fs.mkdir(directory);
    const filePath = path.join(directory, 'plugin.cindy');
    await fs.writeFile(filePath, 'prepared-package-bytes');
    table.set(id, { owner: 'contributor', pinned: false, expiresAt: 5_000, ...options, directory, filePath,
      approvalToken: 'approval', contentSha256: 'sha', installationDir: directory, publishingSourceKey: 'local',
      idempotencyKey: id } as PreparedEntry);
    return filePath;
  }
  const unavailable = (): never => { throw Error('unexpected operation'); };
  const prepare = () => ({
    entry(id: string) {
      const entry = table.get(id);
      if (!entry) throw Error('missing prepared entry');
      state.afterEntry();
      return entry;
    },
    async release(id: string) {
      state.beforeRelease();
      if (state.releaseFailure) throw state.releaseFailure;
      const entry = table.get(id);
      table.delete(id);
      if (entry) await fs.rm(entry.directory, { recursive: true });
      released.push(id);
      state.afterRelease();
    },
  });
  const operations = createPluginHandoffAuthorStage5({
    owner: () => state.owner, profileHoldGeneration: () => state.generation,
    capture: () => ({ owner: state.owner, document: {}, profileHoldGeneration: state.generation,
      signal: new AbortController().signal,
      assertAuthorized() { if (!state.authorized) throw Error('authorization revoked'); },
      assertWritable() { if (!state.authorized) throw Error('write lease revoked'); } }),
    handoff: unavailable as unknown as StagePorts['handoff'], reuse: unavailable as unknown as StagePorts['reuse'],
    route: unavailable as unknown as StagePorts['route'], publish: unavailable, submit: unavailable,
    admission: unavailable as unknown as StagePorts['admission'],
    prepare: prepare as unknown as StagePorts['prepare'],
    contributionOwner: () => state.contributionOwner, now: () => state.now,
  });
  const discard = (id: string) => operations['plugin-contributions:discard'](id);
  const bytes = (file: string) => fs.readFile(file, 'utf8');
  return { state, add, released, discard, bytes };
}

const ipcCode = (code: string) => (error: unknown) => (error as { code?: unknown }).code === code;

test('discard releases an unpinned prepared package and never deletes a pinned one', async t => {
  const f = await discardFixture(t);
  const loose = await f.add('loose');
  const pinned = await f.add('pinned', { pinned: true });
  assert.equal(await f.discard('loose'), undefined);
  await assert.rejects(fs.stat(loose), { code: 'ENOENT' });
  assert.equal(await f.discard('pinned'), undefined);
  assert.equal(await f.bytes(pinned), 'prepared-package-bytes');
  assert.deepEqual(f.released, ['loose']);
});

test('discard deletes nothing once the write lease, profile hold or owner changes before release', async t => {
  const f = await discardFixture(t);
  const file = await f.add('held');
  const changes: Array<[() => void, RegExp]> = [
    [() => { f.state.authorized = false; }, /authorization revoked/],
    [() => { f.state.generation += 1; }, /authority changed/],
    [() => { f.state.owner = 'other-account'; }, /authority changed/],
  ];
  for (const [change, reason] of changes) {
    const original = { ...f.state };
    let releasing = false;
    f.state.afterEntry = change;
    f.state.beforeRelease = () => { releasing = true; };
    await assert.rejects(f.discard('held'), reason);
    assert.equal(releasing, false);
    assert.equal(await f.bytes(file), 'prepared-package-bytes');
    Object.assign(f.state, original);
  }
  assert.deepEqual(f.released, []);
  if (process.env.CINDY_TEST_SLOW_FS === '1') {
    const delay = Reflect.get(globalThis, Symbol.for('cindy.testSlowFs')) as { first: number[] };
    assert.ok(delay.first.length > 0 && delay.first.every(value => value > 0));
    t.diagnostic('filesystem delays ms ' + delay.first.join(','));
  }
});

test('discard rejects expired, foreign and malformed entries without touching their files', async t => {
  const f = await discardFixture(t);
  const expired = await f.add('expired', { expiresAt: 900 });
  const foreign = await f.add('foreign', { owner: 'someone-else' });
  await assert.rejects(f.discard('expired'), ipcCode('PRECONDITION_FAILED'));
  await assert.rejects(f.discard('foreign'), ipcCode('PRECONDITION_FAILED'));
  await assert.rejects(f.discard(''), ipcCode('INVALID_PARAMS'));
  await assert.rejects(f.discard('x'.repeat(257)), ipcCode('INVALID_PARAMS'));
  assert.equal(await f.bytes(expired), 'prepared-package-bytes');
  assert.equal(await f.bytes(foreign), 'prepared-package-bytes');
  assert.deepEqual(f.released, []);
});

test('discard surfaces release failures and authority lost during release instead of reporting success', async t => {
  const f = await discardFixture(t);
  const kept = await f.add('kept');
  f.state.releaseFailure = Error('artifact removal failed');
  await assert.rejects(f.discard('kept'), /artifact removal failed/);
  assert.equal(await f.bytes(kept), 'prepared-package-bytes');
  f.state.releaseFailure = null;
  await f.add('revoked-mid-release');
  f.state.afterRelease = () => { f.state.authorized = false; };
  await assert.rejects(f.discard('revoked-mid-release'), /authorization revoked/);
});

test('discard fails closed on blank account keys and non-finite clocks', async t => {
  const f = await discardFixture(t);
  const cases: Array<[string, Partial<Pick<PreparedEntry, 'owner' | 'expiresAt'>>, () => void]> = [
    ['blank-owner', { owner: '' }, () => { f.state.contributionOwner = ''; }],
    ['spaced-owner', { owner: '  ' }, () => { f.state.contributionOwner = '  '; }],
    ['nan-expiry', { expiresAt: Number.NaN }, () => {}],
    ['nan-clock', {}, () => { f.state.now = Number.NaN; }],
  ];
  for (const [id, entry, arrange] of cases) {
    const file = await f.add(id, entry);
    const original = { ...f.state };
    arrange();
    await assert.rejects(f.discard(id), ipcCode('PRECONDITION_FAILED'));
    assert.equal(await f.bytes(file), 'prepared-package-bytes');
    Object.assign(f.state, original);
  }
  assert.deepEqual(f.released, []);
});

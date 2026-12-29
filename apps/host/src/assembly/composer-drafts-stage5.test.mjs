import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import test, { after } from 'node:test';
import { configureHostOwner } from '../agent/claude-auth.mjs';
import { ownerScopedPath } from '../../../desktop/src/main/ownerContext.ts';
import { configureUserDataDir } from '../../../desktop/src/main/userDataPath.ts';

const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-draft-writer-'));
after(() => fs.rmSync(profile, { recursive: true, force: true }));
configureHostOwner({ userDataDir: profile, ownerId: 'draft-writer-owner' });
const { resetHostComposerDraftsCacheForTest, subscribeHostComposerDraftChanges } = await import('../agent/composer-drafts.ts');
const { bindComposerDraftsSingleWriter } = await import('./composer-drafts-stage5.ts');
const draftsFile = ownerScopedPath('composer-drafts.json');
const desktopModules = {
  lock: new URL('../../../desktop/src/main/cindy-media/mediaPublicationLock.ts', import.meta.url).href,
  core: new URL('../../../desktop/src/main/maker-host/composerDraftsCore.ts', import.meta.url).href,
};

const desktopWriter = `
import readline from 'node:readline';
const [profile, file, owner] = process.argv.slice(1);
const { createMediaPublicationLock } = await import(${JSON.stringify(desktopModules.lock)});
const { createComposerDraftStore } = await import(${JSON.stringify(desktopModules.core)});
const lock = createMediaPublicationLock(() => profile);
const store = createComposerDraftStore({ resolveOwnerScope: () => owner, resolveProfileRoot: () => profile, resolveFilePath: () => file });
const lines = readline.createInterface({ input: process.stdin })[Symbol.asyncIterator]();
const next = async () => (await lines.next()).value;
process.stdout.write('ready\\n');
for (let line = await next(); line; line = await next()) {
  await lock.withMediaLock(async () => {
    process.stdout.write('locked\\n');
    if (await next() === 'write') await store.mutate({ op: 'setText', sessionKey: line, text: 'from desktop' }, { caller: 'local' });
  });
  process.stdout.write('released\\n');
}
`;

function startDesktop(t) {
  const imports = ['--import', 'tsx', ...(process.env.CINDY_TEST_SLOW_FS === '1' ? ['--import', './src/loaders/test-slow-fs.ts'] : [])];
  const child = spawn(process.execPath, [...imports, '--input-type=module', '-e', desktopWriter, profile, draftsFile, 'draft-writer-owner'],
    { cwd: new URL('../..', import.meta.url), stdio: ['pipe', 'pipe', 'inherit'] });
  t.after(() => { child.stdin.end(); child.kill(); });
  const lines = readline.createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const expect = async word => assert.equal((await lines.next()).value, word);
  return {
    ready: expect('ready'),
    async hold(sessionKey) { child.stdin.write(sessionKey + '\n'); await expect('locked'); },
    async release(write) { child.stdin.write((write ? 'write' : 'skip') + '\n'); await expect('released'); },
  };
}

function writer(t) {
  resetHostComposerDraftsCacheForTest();
  t.after(() => resetHostComposerDraftsCacheForTest());
  const owner = { dataOwnerId: 'draft-writer-owner', ownerGeneration: 1 };
  const state = { hold: 0, authorized: true };
  const bindings = bindComposerDraftsSingleWriter({ readOwnerStamp: () => owner, isOwnerBoundaryPending: () => false,
    profileHoldGeneration: () => state.hold, assertWritable() {} }, profile);
  const mutate = (sessionKey, text) => bindings['maker:composer-draft:mutate']([{ op: 'setText', sessionKey, text }], {
    owner: { ...owner }, signal: new AbortController().signal,
    assertCallerAuthorized() { if (!state.authorized) throw new Error('caller changed'); },
  });
  return { owner, state, mutate, list: () => bindings['maker:composer-draft:list']([], {}) };
}

const texts = () => Object.fromEntries(Object.entries(JSON.parse(fs.readFileSync(draftsFile, 'utf8')).drafts)
  .map(([key, draft]) => [key, draft.text]));
const settledWithin = (promise, ms) => Promise.race([promise.then(() => true, () => true),
  new Promise(resolve => setTimeout(resolve, ms, false))]);

test('Host waits for the Desktop writer and keeps its draft', async t => {
  fs.rmSync(path.dirname(draftsFile), { recursive: true, force: true });
  fs.mkdirSync(path.dirname(draftsFile), { recursive: true, mode: 0o700 });
  const desktop = startDesktop(t);
  await desktop.ready;
  const host = writer(t);
  await desktop.hold('sess-desktop');
  const pending = host.mutate('sess-host', 'from host');
  assert.equal(await settledWithin(pending, 300), false);
  assert.equal(fs.existsSync(draftsFile), false);
  await desktop.release(true);
  await pending;
  assert.deepEqual(texts(), { 'sess-desktop': 'from desktop', 'sess-host': 'from host' });
  const before = fs.statSync(draftsFile, { bigint: true });
  assert.equal((await host.list()).drafts.length, 2);
  const listed = fs.statSync(draftsFile, { bigint: true });
  assert.deepEqual([listed.ino, listed.mtimeNs], [before.ino, before.mtimeNs]);
});

test('a stale Host cache cannot overwrite a newer Desktop write', async t => {
  fs.rmSync(path.dirname(draftsFile), { recursive: true, force: true });
  const desktop = startDesktop(t);
  await desktop.ready;
  const host = writer(t);
  await host.mutate('sess-host', 'first');
  await desktop.hold('sess-desktop');
  await desktop.release(true);
  await assert.rejects(host.mutate('sess-host', 'stale'), /changed/);
  assert.deepEqual(texts(), { 'sess-host': 'first', 'sess-desktop': 'from desktop' });
  await host.mutate('sess-host', 'retried');
  assert.deepEqual(texts(), { 'sess-host': 'retried', 'sess-desktop': 'from desktop' });
});

test('hold, account switch, caller loss or a replaced drafts directory during the lock wait write nothing', async t => {
  const cases = {
    hold: (host) => { host.state.hold++; },
    owner: (host) => { host.owner.ownerGeneration++; },
    caller: (host) => { host.state.authorized = false; },
    directory: () => {
      const dir = path.dirname(draftsFile);
      fs.renameSync(dir, dir + '.replaced');
      fs.mkdirSync(dir, { mode: 0o700 });
      fs.copyFileSync(path.join(dir + '.replaced', 'composer-drafts.json'), draftsFile);
      fs.rmSync(dir + '.replaced', { recursive: true });
    },
  };
  for (const [name, change] of Object.entries(cases)) {
    await t.test(name, async st => {
      fs.rmSync(path.dirname(draftsFile), { recursive: true, force: true });
      const desktop = startDesktop(st);
      await desktop.ready;
      const host = writer(st);
      await host.mutate('sess-host', 'kept');
      await desktop.hold('sess-desktop');
      const pending = host.mutate('sess-host', 'refused');
      assert.equal(await settledWithin(pending, 200), false);
      change(host);
      const snapshot = fs.readFileSync(draftsFile, 'utf8');
      await desktop.release(false);
      await assert.rejects(pending);
      assert.equal(fs.readFileSync(draftsFile, 'utf8'), snapshot);
      assert.deepEqual(texts(), { 'sess-host': 'kept' });
    });
  }
});

test('a replaced profile root refuses before touching the new directory', async t => {
  const host = writer(t);
  const moved = profile + '.moved';
  fs.renameSync(profile, moved);
  fs.mkdirSync(profile, { mode: 0o700 });
  t.after(() => {
    fs.rmSync(profile, { recursive: true, force: true });
    fs.renameSync(moved, profile);
  });
  await assert.rejects(host.mutate('sess-host', 'elsewhere'), /profile changed/);
  await assert.rejects(host.list(), /profile changed/);
  assert.deepEqual(fs.readdirSync(profile), []);
});

test('a configured profile switch after binding never locks or writes in the new root', async t => {
  fs.rmSync(path.dirname(draftsFile), { recursive: true, force: true });
  const host = writer(t);
  const other = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-draft-writer-other-'));
  configureUserDataDir(other);
  t.after(() => {
    configureUserDataDir(profile);
    fs.rmSync(other, { recursive: true, force: true });
  });
  await assert.rejects(host.mutate('sess-host', 'elsewhere'), /outside the profile|profile changed/);
  assert.deepEqual(fs.readdirSync(other), []);
  assert.equal(fs.existsSync(draftsFile), false);
});

test('a receipt is withheld after an account switch but kept across a later hold', async t => {
  fs.rmSync(path.dirname(draftsFile), { recursive: true, force: true });
  const host = writer(t);
  let change = () => { host.owner.ownerGeneration++; };
  const off = subscribeHostComposerDraftChanges(() => change());
  t.after(off);
  await assert.rejects(host.mutate('sess-host', 'committed'), /Active account changed/);
  assert.deepEqual(texts(), { 'sess-host': 'committed' });
  host.owner.ownerGeneration--;
  change = () => { host.state.hold++; };
  const receipt = await host.mutate('sess-host', 'delivered');
  assert.equal(receipt.draft.text, 'delivered');
  if (process.env.CINDY_TEST_SLOW_FS === '1') {
    const slow = Reflect.get(globalThis, Symbol.for('cindy.testSlowFs'));
    assert.ok(slow.first.some(delay => delay > 0));
    t.diagnostic('positive slow-fs delay ' + Math.max(...slow.first) + ' ms');
  }
});

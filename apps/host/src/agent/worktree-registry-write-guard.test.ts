import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { commitVolatileAppSession } from '../../../desktop/src/main/appSessionState.js';
import { configureUserDataDir } from '../../../desktop/src/main/userDataPath.js';
import type { WorktreeMeta } from '../../../desktop/src/main/worktree/types.js';
import * as store from '../../../desktop/src/main/worktree/worktreeStore.js';
import { resolveHostRegion } from '../profile-path.mjs';
import { lifoCleanup } from '../test-support/cleanup.mjs';
import { admitHostProfile } from './handover-admission.js';

type Phase = 'opened' | 'written';

function meta(sessionId: string, root: string): WorktreeMeta {
  return { sessionId, name: sessionId, path: path.join(root, sessionId), baseRepo: root, branch: 'cindy/' + sessionId,
    sourceBranch: 'main', createdAt: '2026-12-14T00:00:00.000Z' };
}

async function fixture(context: TestContext) {
  const t = lifoCleanup(context);
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'registry-guard-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const profile = path.join(root, 'CindyHost', resolveHostRegion());
  fs.mkdirSync(path.join(root, 'retired'), { recursive: true });
  fs.mkdirSync(profile, { recursive: true });
  if (process.platform === 'linux') {
    const appData = process.env.CINDY_HOST_APP_DATA_DIR;
    process.env.CINDY_HOST_APP_DATA_DIR = root;
    t.after(() => {
      if (appData === undefined) delete process.env.CINDY_HOST_APP_DATA_DIR;
      else process.env.CINDY_HOST_APP_DATA_DIR = appData;
    });
  }
  const state = { held: false, guards: 0 };
  const gate = await admitHostProfile(profile, root, { target: profile, importSource: path.join(root, 'retired'),
    assertCurrent() {}, async verifyRetirement(profile) { return { profile, inventory: 'complete', writerPids: [],
      telegram: 'unused', discord: 'unused', feishu: 'unused' }; } }, () => state.held);
  assert.ok(gate.admission);
  const lease = gate.admission;
  t.after(gate.release);
  configureUserDataDir(profile);
  commitVolatileAppSession('cloud', 'registry-owner');
  t.after(() => commitVolatileAppSession('signed-out', null, true));
  const registry = path.join(profile, 'worktrees.json');
  const foreign = registry + '.' + randomUUID() + '.tmp';
  await store.set('kept', meta('kept', root), undefined, { syncDb: false });
  fs.writeFileSync(foreign, 'another writer');
  const temporaries = () => fs.readdirSync(profile).filter(name => /^worktrees\.json\..+\.tmp$/.test(name)
    && path.join(profile, name) !== foreign).map(name => path.join(profile, name));
  const phase = (): Phase | null => {
    const [temporary] = temporaries();
    if (!temporary) return null;
    return fs.statSync(temporary).size > 0 ? 'written' : 'opened';
  };
  return {
    root, profile, registry, foreign, state, temporaries,
    bytes: () => fs.readFileSync(registry),
    guard(holdAt?: Phase | (() => boolean), during?: (temporary: string) => void) {
      return () => {
        state.guards++;
        if (typeof holdAt === 'function' ? holdAt() : holdAt && phase() === holdAt) {
          during?.(temporaries()[0]);
          state.held = true;
        }
        lease.assertCurrent();
      };
    },
  };
}

function assertUntouched(f: Awaited<ReturnType<typeof fixture>>, before: Buffer) {
  assert.deepEqual(f.bytes(), before);
  assert.deepEqual(Object.keys(store.getAll().reduce((all, item) => ({ ...all, [item.sessionId]: item }), {})), ['kept']);
  assert.equal(fs.readFileSync(f.foreign, 'utf8'), 'another writer');
  assert.equal(fs.existsSync(f.registry + '.bak'), false);
}

for (const holdAt of ['opened', 'written'] as const) {
  test('a hold after the registry temporary is ' + holdAt + ' keeps worktrees.json and removes only that temporary', async t => {
    const f = await fixture(t);
    const before = f.bytes();
    await assert.rejects(store.set('added', meta('added', f.root), undefined,
      { syncDb: false, assertWriteAllowed: f.guard(holdAt) }), /WRITER_STILL_RUNNING/);
    assert.equal(f.state.held, true);
    assertUntouched(f, before);
    assert.deepEqual(f.temporaries(), []);
  });
}

test('cleanup after a refused publish leaves a file that replaced the temporary path', async t => {
  const f = await fixture(t);
  const before = f.bytes();
  let replaced = '';
  await assert.rejects(store.set('added', meta('added', f.root), undefined, { syncDb: false,
    assertWriteAllowed: f.guard('written', temporary => {
      replaced = temporary;
      fs.renameSync(temporary, temporary + '.moved');
      fs.writeFileSync(temporary, 'replacement');
    }) }), /WRITER_STILL_RUNNING/);
  assertUntouched(f, before);
  assert.equal(fs.readFileSync(replaced, 'utf8'), 'replacement');
});

test('a hold during the replace-and-backup publish restores worktrees.json byte for byte', async t => {
  const f = await fixture(t);
  const before = f.bytes();
  const rename = fs.renameSync;
  let refused = 0;
  t.mock.method(fs, 'renameSync', (from: fs.PathLike, to: fs.PathLike) => {
    if (to === f.registry && String(from).endsWith('.tmp') && refused++ === 0) {
      throw Object.assign(new Error('EPERM: operation not permitted'), { code: 'EPERM' });
    }
    return rename(from, to);
  });
  await assert.rejects(store.set('added', meta('added', f.root), undefined, { syncDb: false,
    assertWriteAllowed: f.guard(() => fs.existsSync(f.registry + '.bak')) }), /WRITER_STILL_RUNNING/);
  assert.equal(refused, 1);
  assert.equal(f.state.held, true);
  assertUntouched(f, before);
  assert.deepEqual(f.temporaries(), []);
});

test('a write without a guard and a write whose guard stays current both publish the registry', async t => {
  const f = await fixture(t);
  await store.set('plain', meta('plain', f.root), undefined, { syncDb: false });
  const guarded = f.guard();
  await store.set('guarded', meta('guarded', f.root), undefined, { syncDb: false, assertWriteAllowed: guarded });
  assert.ok(f.state.guards >= 6);
  const registry = JSON.parse(f.bytes().toString('utf8')) as { worktrees: Record<string, WorktreeMeta> };
  assert.deepEqual(Object.keys(registry.worktrees).sort(), ['guarded', 'kept', 'plain']);
  assert.equal(registry.worktrees.guarded.ownerStamp?.dataOwnerId, 'registry-owner');
  assert.deepEqual(f.temporaries(), []);
  assert.equal(fs.readFileSync(f.foreign, 'utf8'), 'another writer');
  if (process.env.CINDY_TEST_SLOW_FS === '1') {
    const slow = Reflect.get(globalThis, Symbol.for('cindy.testSlowFs')) as { seed: number; first: number[] };
    assert.ok(slow.first.some(ms => ms > 0));
    t.diagnostic('slow fs seed=' + slow.seed + ' max observed ms=' + Math.max(...slow.first));
  }
});

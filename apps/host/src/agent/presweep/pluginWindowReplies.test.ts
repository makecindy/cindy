import assert from 'node:assert/strict';
import { renameSync, writeFileSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { acquireHostAdmission, WRITER_ADMISSION_LEDGER_FILE, WRITER_ADMISSION_MARKER_FILE } from '@cindy/maker-core/handover-gate';
import type { HostIpcHandlerContext } from '@cindy/maker-shared/host-ipc-registry';
import type { InstalledGhost } from '../../../../desktop/src/shared/ghost.js';
import { GhostModelPicker } from '../../../../desktop/src/main/cindy-brain/ghostModelPicker.js';
import { ForgeOidcInstallConfirmBridge } from '../../../../desktop/src/main/cindy-brain/forgeOidcInstallConfirmBridge.js';
import { createPluginWindowReplies } from '../../../../desktop/src/main/cindy-brain/pluginWindowRepliesCore.js';
import { admitHostProfile } from '../handover-admission.js';
import { createInputQueue } from '../input-queue.mjs';
import { createPluginWindowReplySource } from './pluginWindowReplies.js';

const forgeKey = 'forge-oidc-install:resolve-confirm';
const pickerKey = 'ghosts:model-picker:resolve';
const route = { agentKind: 'codex', providerId: 'mine', model: 'model', effort: 'high', fastMode: 'ultrafast' };

async function setup(t: TestContext, mode: 'delivery' | 'legacy' | 'profile' = 'delivery') {
  const root = await mkdtemp(join(tmpdir(), 'plugin-reply-'));
  const profileDir = join(root, 'CindyHost', process.env.CINDY_HOST_REGION || 'global');
  const importSource = join(root, 'source');
  const owner = { dataOwnerId: 'fixture', ownerGeneration: 1 };
  const queue = createInputQueue({ getOwner: () => owner });
  const held = () => queue.isHeldForDesktop();
  const state = { boundary: false, authorized: true, cutover: true, current: true, commits: 0, calls: 0, lookups: 0 };
  const assertCutover = () => { if (!state.cutover) throw Error('cutover retired'); };
  const before = process.env.CINDY_HOST_APP_DATA_DIR;
  const forge = new ForgeOidcInstallConfirmBridge({ sendToWindow(payload) {
    requestId = payload.requestId;
    replies.issue(frame, 'forge', requestId, () => state.current, 90000);
    return true;
  } });
  let release: (() => void) | undefined;
  t.after(async () => {
    forge.cancelAll();
    release?.();
    if (before == null) delete process.env.CINDY_HOST_APP_DATA_DIR;
    else process.env.CINDY_HOST_APP_DATA_DIR = before;
    await queue.dispose();
    await rm(root, { recursive: true, force: true });
  });
  process.env.CINDY_HOST_APP_DATA_DIR = root;
  await mkdir(profileDir, { recursive: true });
  await mkdir(importSource);
  const empty = async () => assert.deepEqual((await readdir(profileDir)).filter(f => !f.startsWith(WRITER_ADMISSION_LEDGER_FILE) && f !== WRITER_ADMISSION_MARKER_FILE), []);
  const occupancy = mode === 'profile'
    ? await admitHostProfile(profileDir, join(root, 'drizzle'), {
      target: profileDir, importSource, assertCurrent: assertCutover,
      async verifyRetirement(profile) {
        await empty();
        return { profile, inventory: 'complete', writerPids: [], telegram: 'unused', discord: 'unused', feishu: 'closed' };
      },
    }, held)
    : await acquireHostAdmission(profileDir, {
      verifyRetirement: empty, fenceDatabases: empty, assertWritable: assertCutover,
    }, true);
  release = occupancy.release;
  const raw = occupancy.admission;
  assert.ok(raw);
  const lease = mode === 'profile' ? raw : {
    profile: raw.profile,
    assertCurrent() { raw.assertCurrent(); if (held()) throw Error('held'); },
    ...(mode === 'delivery' ? { assertDeliveryCurrent: raw.assertCurrent } : {}),
  };
  let active: typeof lease | null = lease;
  const frame = {}, replies = createPluginWindowReplies();
  const available = Promise.withResolvers<boolean>();
  let requestId = '';
  const picker = new GhostModelPicker({
    getGhost: () => ({ enabled: true, manifest: { name: 'Example' } }) as InstalledGhost,
    installation: () => 'fixture:1',
    target: () => ({
      id: 7,
      send(request) {
        requestId = request.requestId;
        replies.issue(frame, 'picker', requestId, () => state.current, 90000);
        return true;
      },
      dismiss() { state.commits++; },
    }),
    available() { state.lookups++; return available.promise; },
  });
  t.after(() => picker.cancel());
  const controller = new AbortController();
  let replyCheck: (() => boolean) | undefined;
  const caller: HostIpcHandlerContext = {
    caller: 'local', owner: { ...owner }, callerDocument: 'original', signal: controller.signal,
    assertCallerAuthorized() { if (!state.authorized) throw Error('authorization revoked'); },
    registerReplyCheck(check) { replyCheck = check; },
  };
  const original = {
    callerDocument: 'original', owner: { ...owner },
    assertCurrent() { if (!state.current) throw Error('navigation'); },
    target: {
      document: frame, replies,
      picker(id: string, selection: unknown, options?: Parameters<GhostModelPicker['resolve']>[3]) {
        state.calls++;
        return picker.resolve(7, id, selection, options);
      },
      forge(id: string, confirmed: boolean) {
        state.calls++;
        const result = forge.resolve(id, confirmed);
        if (result) state.commits++;
        return result;
      },
      form: () => assert.fail('unexpected form'),
    },
  };
  let binding = original;
  const run = createPluginWindowReplySource({
    profileDir, lease: () => active, isHeldForDesktop: held,
    profileHoldGeneration: () => queue.profileHoldGeneration(),
    readOwnerStamp: () => owner, isOwnerBoundaryPending: () => state.boundary,
    windowForDocument: () => binding,
  });
  const changes = {
    hold: () => queue.holdForDesktop('test'),
    release: occupancy.release,
    cutover: () => { state.cutover = false; },
    account: () => { owner.dataOwnerId = 'other'; },
    generation: () => { owner.ownerGeneration++; },
    boundary: () => { state.boundary = true; },
    replaceLease: () => { active = { ...lease }; },
    replaceWindow: () => { binding = { ...original }; },
    navigate: () => { state.current = false; },
    revoke: () => { state.authorized = false; },
    abort: () => controller.abort(),
  };
  return { state, run, caller, original, queue, changes, picker, available, profileDir,
    deliveryAware: typeof Reflect.get(lease, 'assertDeliveryCurrent') === 'function',
    check: () => replyCheck?.(),
    confirm: () => forge.request({ ghostId: 'plugin', ghostName: 'Example', hosts: [] }),
    answer: (ctx = caller) => run(ctx, forgeKey, { requestId, confirmed: true }),
    select: () => run(caller, pickerKey, { requestId, route }),
  };
}

test('untrusted, misrouted and held calls cannot consume the original Forge reply', async t => {
  const f = await setup(t);
  const confirmation = f.confirm();
  for (const overrides of [{ callerDocument: undefined }, { callerDocument: 'other' },
    { assertCallerAuthorized: undefined }, { owner: { dataOwnerId: 'other', ownerGeneration: 1 } }])
    await assert.rejects(f.answer({ ...f.caller, ...overrides }));
  f.changes.hold();
  await assert.rejects(f.answer());
  assert.equal(f.state.calls, 0);
  await f.queue.releaseDesktopHold();
  assert.deepEqual(await f.answer(), { handled: true });
  assert.equal(await confirmation, true);
  assert.deepEqual(await f.answer(), { handled: false });
  assert.equal(f.state.calls, 1);
});

const invalidations = ['release', 'cutover', 'account', 'generation', 'boundary', 'replaceLease',
  'replaceWindow', 'navigate', 'revoke', 'abort'] as const;

for (const change of [...invalidations, 'hold', 'hold-cycle'] as const) {
  test('before picker commit rejects ' + change, async t => {
    const f = await setup(t);
    const selection = f.picker.request('plugin');
    const response = f.select();
    assert.equal(f.state.lookups, 1);
    if (change === 'hold-cycle') {
      f.changes.hold();
      await f.queue.releaseDesktopHold();
    } else f.changes[change]();
    f.available.resolve(true);
    await assert.rejects(response);
    assert.equal(f.state.commits, 0);
    f.picker.cancel();
    assert.equal((await selection).ok, false);
  });
}

for (const change of invalidations) {
  test('after Forge commit withholds delivery on ' + change, async t => {
    const f = await setup(t);
    const confirmation = f.confirm();
    const receipt = f.answer();
    assert.equal(f.state.commits, 1);
    f.changes[change]();
    await assert.rejects(receipt);
    assert.equal(await confirmation, true);
    assert.equal(f.check(), false);
    assert.equal(f.state.calls, 1);
  });
}

for (const mode of ['legacy', 'delivery', 'profile'] as const) {
  test('committed Forge reply during a same-account hold using ' + mode + ' admission', async t => {
    const f = await setup(t, mode);
    const confirmation = f.confirm();
    const receipt = f.answer();
    assert.equal(f.state.commits, 1);
    f.changes.hold();
    assert.equal(f.queue.isHeldForDesktop(), true);
    if (f.deliveryAware) assert.deepEqual(await receipt, { handled: true });
    else await assert.rejects(receipt);
    assert.equal(f.check(), f.deliveryAware);
    assert.equal(await confirmation, true);
    assert.equal(f.state.calls, 1);
    if (mode === 'profile') t.diagnostic('admitHostProfile delivery method ' + f.deliveryAware);
  });
}

test('a reply check retains document authority after the handler returns', async t => {
  const f = await setup(t);
  const selection = f.picker.request('plugin');
  const response = f.select();
  f.available.resolve(true);
  await selection;
  f.changes.hold();
  assert.deepEqual(await response, { handled: true, accepted: true });
  assert.equal(f.check(), true);
  f.changes.revoke();
  assert.equal(f.check(), false);
});

test('replacing the live admission ledger blocks an already consumed reply', async t => {
  const f = await setup(t);
  const confirmation = f.confirm();
  const receipt = f.answer();
  const file = join(f.profileDir, WRITER_ADMISSION_LEDGER_FILE);
  try { renameSync(file, file + '.previous'); }
  catch (error) {
    if (process.platform !== 'win32' || !['EPERM', 'EBUSY', 'EACCES'].includes((error as NodeJS.ErrnoException).code!)) throw error;
    assert.deepEqual(await receipt, { handled: true });
    assert.equal(await confirmation, true);
    return;
  }
  writeFileSync(file, 'replacement');
  await assert.rejects(receipt);
  assert.equal(await confirmation, true);
  assert.equal(f.check(), false);
});

import { createHash } from 'node:crypto';
import { createHostThemeSelectionController } from '../../../desktop/src/main/attachedAppearanceClientCore.js';
import { DEFAULT_APPEARANCE_SETTINGS, type AppearanceSettings } from '../../../desktop/src/shared/appearanceSettings.js';

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import {
  HOST_INSTANCE_HEADER, HOST_IPC_CALLER_DOCUMENT_HEADER, HOST_IPC_CONTRACT_HEADER,
  HOST_IPC_FAMILIES, hostIpcFingerprint,
} from '@cindy/maker-shared/host-ipc-registry';
import { getActiveDataOwnerPushStamp } from '../../../desktop/src/main/appSessionState.js';
import { encodeWallpaperMediaPayload, getHostThemeAppearanceProjection } from '../../../desktop/src/main/attachedAppearanceCore.js';
import { runDeviceLinkInvokeContext } from '../../../desktop/src/main/device-link/invoke-context.js';
import { configureAppDataDir, configureUserDataDir } from '../../../desktop/src/main/userDataPath.js';
import { MODEL_CONNECTION_HEADER } from '../../../desktop/src/shared/officialModelPaging.js';
import { configureHostOwner } from '../agent/claude-auth.mjs';
import { admitHostProfile } from '../agent/handover-admission.js';
import { createWave4RuntimeOwners } from '../agent/wave4/runtimeOwners.js';
import { createEventHub } from '../events.mjs';
import { createHostConfirmations } from '../host-confirmations.js';
import { createHostIpcRoute } from '../ipc-route.mjs';
import { hostBlobStore } from '../media-store.js';
import { readProfileSettings, writeAppearanceSettingsPatch } from '../profile-settings.mjs';
import { lifoCleanup } from '../test-support/cleanup.mjs';
import { createHostAssemblyContext } from './context.js';
import { assembleHostFamilies, createHostReplyScopes, HOST_FAMILY_ASSEMBLY } from './manifest.js';
import { hostAssemblySources } from './wiring/index.js';
import { batchOneSources } from './wiring/services.js';

const entries = HOST_IPC_FAMILIES['wave4-media'];
const control = 'internal:document-lifetime';
const webp = (tag: number) => Buffer.concat([Buffer.from('5249464618000000574542505650384c0c0000002f00000010071011118888fe', 'hex'), Buffer.from([tag & 0xff, (tag >> 8) & 0xff])]);

const mediaWebp = (tag: number) => encodeWallpaperMediaPayload({ buffer: webp(tag), mimeType: 'image/webp' });

async function createHostFixture(context: TestContext) {
  const t = lifoCleanup(context);
  const root = realpathSync.native(await fs.mkdtemp(path.join(os.tmpdir(), 'wave4-appearance-')));
  const previous = process.env.CINDY_HOST_APP_DATA_DIR;
  process.env.CINDY_HOST_APP_DATA_DIR = root;
  t.after(async () => {
    if (previous === undefined) delete process.env.CINDY_HOST_APP_DATA_DIR; else process.env.CINDY_HOST_APP_DATA_DIR = previous;
    await fs.rm(root, { recursive: true, force: true });
  });
  const profile = path.join(root, 'CindyHost', process.env.CINDY_HOST_REGION || 'global');
  const importSource = path.join(root, 'previous');
  await fs.mkdir(profile, { recursive: true, mode: 0o700 });
  await fs.mkdir(importSource, { mode: 0o700 });
  const state = { held: false, generation: 0, cutover: true, pending: false, writing: () => {} };
  const occupancy = await admitHostProfile(profile, root, {
    target: profile, importSource, assertCurrent() { assert.ok(state.cutover); },
    verifyRetirement: async dir => ({ profile: dir, inventory: 'complete', writerPids: [], telegram: 'unused', discord: 'unused', feishu: 'unused' }),
  }, () => state.held);
  t.after(occupancy.release);
  const lease = occupancy.admission;
  assert.ok(lease);
  configureUserDataDir(profile);
  configureAppDataDir(root);
  const switchOwner = (ownerId: string | null) => configureHostOwner({ userDataDir: profile, ownerId });
  switchOwner('synthetic-a');
  t.after(() => switchOwner(null));
  const owner = () => getActiveDataOwnerPushStamp();
  const initialOwner = owner();
  const profileHoldGeneration = () => state.generation;
  const isOwnerBoundaryPending = () => state.pending;
  const assertWritable = () => { lease.assertCurrent(); if (state.held) throw new Error('[PRECONDITION_FAILED] HOST_PROFILE_IN_USE_BY_DESKTOP'); state.writing(); };
  const authority = { readOwnerStamp: owner, isOwnerBoundaryPending, assertWritable, profileHoldGeneration };
  const current = () => !state.pending && owner().dataOwnerId !== null;
  const owners = createWave4RuntimeOwners({ ...authority, profileDir: profile, instanceId: 'appearance-host', admission: () => lease, heldReason: () => (state.held ? 'held' : null), maker: () => null, orca: () => null, captureDocument: (req, original) => confirmations.captureDocument(req, owner, original) });
  const confirmations = owners.bindConfirmations(createHostConfirmations({ current }));
  const eventHub = createEventHub();
  const published: Array<Record<string, unknown>> = [];
  t.after(eventHub.subscribe((event: Record<string, unknown>) => { published.push(event); }));
  const services = { eventHub, account: { realm: 'global' }, layout: { configDir: root }, captureWave4: owners.capture, registerWave4Media: owners.registerMedia, runtime: { state: 'ready', get owner() { return owner().dataOwnerId; } }, profileDir: profile, admission: lease, taskWriteAdmission: authority, assertHostIpcWritable: assertWritable, inputQueue: { profileHoldGeneration }, hostSessionStop: { ipc: {} }, hostAuxiliaryModels: { ipc: {} }, hostLog: { warn() {} }, generatedImages: {}, interactionBroker: {}, profileHolds: {}, ownerBoundary: {} };
  const startOwnerEpoch = async () => {
    const batch = batchOneSources(services as unknown as Parameters<typeof batchOneSources>[0], { current } as Parameters<typeof batchOneSources>[1]);
    (await owners.beginStartup())({ current, batch, rotate: async () => assert.fail('unexpected rotate'), im: { official: () => null } });
  };
  await startOwnerEpoch();
  t.after(owners.retire);
  t.after(() => confirmations.close());
  const ctx = createHostAssemblyContext(hostAssemblySources(services as unknown as Parameters<typeof hostAssemblySources>[0]));
  const family = HOST_FAMILY_ASSEMBLY.find(item => item.family === 'wave4-media')!;
  const route = createHostIpcRoute({ instanceId: 'appearance-host', entries, bindings: assembleHostFamilies([family], ctx)[family.family], assertWritable, captureReplyScope: createHostReplyScopes(ctx), readOwnerStamp: owner, isOwnerBoundaryPending });

  const openWindow = async (options?: { ownerStamp?: { dataOwnerId: string | null; ownerGeneration: number } }) => {
    const doc = randomUUID();
    const streamId = randomUUID();
    const streamAbort = new AbortController();
    const streamOwner = options?.ownerStamp ?? owner();
    const closeController = confirmations.connect('local-api:appearance-host', () => true);
    t.after(closeController);
    const documentStream = { id: streamId, signal: streamAbort.signal, registerDocument: (documentId: string) => closeController.registerDocument(documentId, streamOwner, () => !streamAbort.signal.aborted) };
    const assertCallerAuthorized = () => {
      if (streamAbort.signal.aborted) throw new Error('[PERMISSION_DENIED] Stream closed');
      const now = owner();
      if (now.dataOwnerId !== streamOwner.dataOwnerId || now.ownerGeneration !== streamOwner.ownerGeneration) throw new Error('[PERMISSION_DENIED] Stream owner changed');
    };
    const baseHeaders = { [HOST_INSTANCE_HEADER]: 'appearance-host', [HOST_IPC_CALLER_DOCUMENT_HEADER]: doc, [MODEL_CONNECTION_HEADER]: streamId };
    const opened = await route.handle({ channel: control, caller: 'local-api:appearance-host', headers: baseHeaders, body: { owner: streamOwner, operation: 'open', born: Date.now() }, trustedNativeClient: true, documentStream, assertCallerAuthorized });
    assert.equal(opened.status, 200, JSON.stringify(opened.body));
    const ticket = opened.body.result as string;
    const call = async (channel: string, args: unknown[], opts?: { native?: boolean; remote?: boolean; signal?: AbortSignal; dropStream?: boolean }) => {
      const entry = entries.find(item => item.channel === channel);
      const replyCleanups: Array<() => void> = [];
      const run = async () => {
        try {
          const routed = await route.handle({
            channel, caller: 'local-api:appearance-host',
            headers: { ...baseHeaders, ...(opts?.dropStream ? { [MODEL_CONNECTION_HEADER]: randomUUID() } : {}), ...(entry ? { [HOST_IPC_CONTRACT_HEADER]: hostIpcFingerprint(entry) } : {}) },
            body: { owner: streamOwner, args, documentTicket: ticket }, trustedNativeClient: opts?.native !== false,
            signal: opts?.signal, documentStream, assertCallerAuthorized, onReplyFinished: (release: () => void) => { replyCleanups.push(release); },
          });
          return routed.prepareReply ? (await routed.prepareReply())() : routed;
        } finally { for (const release of replyCleanups.splice(0)) release(); }
      };
      return opts?.remote ? runDeviceLinkInvokeContext({ controllerDeviceId: 'peer', channel }, run) : run();
    };
    const retire = () => route.handle({ channel: control, caller: 'local-api:appearance-host', headers: baseHeaders, body: { owner: streamOwner, operation: 'retire', ticket }, trustedNativeClient: true, documentStream, assertCallerAuthorized });
    return { call, retire, closeStream: () => streamAbort.abort() };
  };

  return {
    profile, state, lease, owners, initialOwner, switchOwner, startOwnerEpoch, published, openWindow,
    hold: () => { state.held = true; ++state.generation; },
  };
}


async function awaitEntry(started: Promise<unknown>, entered: Promise<void>, release: () => void) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      entered,
      started.then(
        () => assert.fail('selection finished before invoke'),
        cause => { throw new Error('selection rejected before invoke', { cause }); },
      ),
      new Promise<never>((_, reject) => {
        // real-wait: Fail a stalled selection if it never reaches invoke and never settles.
        timer = setTimeout(() => reject(new Error('missing invoke barrier')), 5000);
      }),
    ]);
  } catch (error) {
    release();
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

test('a missing entry surfaces the premature result or the original failure', async () => {
  for (const reject of [false, true]) {
    const entry = Promise.withResolvers<void>();
    let released = false;
    const cause = new Error('synthetic rejection');
    await assert.rejects(awaitEntry(reject ? Promise.reject(cause) : Promise.resolve(), entry.promise,
      () => { released = true; }), (e: Error) => reject ? e.cause === cause : e.message === 'selection finished before invoke');
    assert.ok(released);
  }
});

async function physical(tag: number) {
  const entry = (await hostBlobStore.listBlobFiles('client-wallpaper')).entries.find(e => e.hash === digestOf(tag));
  assert.ok(entry);
  const bytes = await fs.readFile(entry.absPath);
  assert.deepEqual(bytes, webp(tag));
  return createHash('sha256').update(bytes).digest('hex');
}

const channel = 'appearance-settings:select-theme';
const inputFor = (profile: string) => ({ dataDir: profile, ownerId: 'synthetic-a' });
const digestOf = (tag: number) => createHash('sha256').update(webp(tag)).digest('hex');

async function attached(t: TestContext) {
  const f = await createHostFixture(t);
  const a = await f.openWindow();
  const b = await f.openWindow();
  const controller = createHostThemeSelectionController();
  type Ports = Parameters<typeof controller.select>[1];
  const read = () => readProfileSettings(inputFor(f.profile)).appearance;
  const delivered: AppearanceSettings[] = [];
  const calls: number[] = [];
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let pause = false;
  const landed = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  let projection: Partial<AppearanceSettings> | undefined;
  function select(tag: number, fail = false, signal?: AbortSignal) {
    const window = tag === 1 ? a : b;
    const ports: Ports = {
      check() {
        signal?.throwIfAborted();
        assert.deepEqual(getActiveDataOwnerPushStamp(), f.initialOwner);
      },
      checkDelivery() {
        signal?.throwIfAborted();
        assert.deepEqual(getActiveDataOwnerPushStamp(), f.initialOwner);
        const lease: { assertCurrent(): void; assertDeliveryCurrent?(): void } = f.lease;
        if (lease.assertDeliveryCurrent) lease.assertDeliveryCurrent();
        else lease.assertCurrent();
      },
      async prepareTheme() {
        return { defaults: { uiFamily: tag === 1 ? 'FontA' : 'FontB' }, wallpaper: { buffer: webp(tag), mimeType: 'image/webp' } };
      },
      async invoke(payload) {
        calls.push(tag);
        if (tag === 1) { entered.resolve(); await release.promise; }
        const result = await window.call(channel, [payload], { native: !fail, signal });
        if (result.status !== 200) throw new Error('refused ' + result.status);
        if (pause) { landed.resolve(); await resume.promise; }
        return result.body.result as AppearanceSettings;
      },
      commitProjection(_selection, values) { projection = values; },
      readCurrent: read,
      publish(settings) { delivered.push(settings); },
    };
    return controller.select(tag ? { mode: 'dark', familyId: 'test' + tag + '-local' } : null, ports);
  }
  const hashes = async () => new Set((await hostBlobStore.listBlobFiles('client-wallpaper')).entries.map(e => e.hash));
  return { f, landed, resume, pauseReply() { pause = true; }, select, read, hashes, calls, delivered, controller, entered, release, projection: () => projection };
}

test('an in-flight theme cannot land after the next window or reclaim its active bytes', async t => {
  const ctx = await attached(t);
  const { f, select, entered, release, delivered } = ctx;
  const input = inputFor(f.profile);
  await writeAppearanceSettingsPatch(input, { uiSize: 18, windowZoom: 1.2 });
  const settings = path.join(f.profile, 'appearance-settings.json');
  const before = await fs.readFile(settings);
  const first = select(1);
  await awaitEntry(first, entered.promise, release.resolve);
  const second = select(2);
  await new Promise<void>(resolve => setImmediate(resolve));
  const overlap = ctx.calls.length > 1;
  try {
    if (overlap) await second;
  } finally { release.resolve(); }
  await Promise.all([first, second]);
  assert.equal(ctx.projection()?.uiFamily, 'FontB');
  const current = ctx.read();
  const events = f.published.filter(e => e.type === 'settings_changed' && e.domain === 'appearance');
  const snapshots = events.map(e => e.value as AppearanceSettings);
  const present = [...await ctx.hashes()];
  assert.equal(current.uiFamily, 'FontB', 'T192 ' + JSON.stringify({ host: current.uiFamily, present, events: snapshots.map(v => v.uiFamily) }));
  assert.equal(hostBlobStore.parseClientWallpaperUrl(current.customWallpaperUrl!)?.hash, await physical(2));
  assert.equal(getHostThemeAppearanceProjection(f.profile)?.uiFamily, 'FontB');
  assert.equal(ctx.projection()?.customWallpaperUrl, ctx.read().customWallpaperUrl);
  assert.ok((await ctx.hashes()).has(digestOf(2)));
  assert.ok(!(await ctx.hashes()).has(digestOf(1)));
  assert.equal(delivered.at(-1)?.uiFamily, 'FontB');
  assert.deepEqual(snapshots.map(e => e.uiFamily), ['FontA', 'FontB']);
  assert.equal(snapshots.at(-1)?.customWallpaperUrl, current.customWallpaperUrl);
  assert.equal(delivered.at(-1)?.customWallpaperUrl, current.customWallpaperUrl);
  assert.equal(overlap, false);
  assert.deepEqual(await fs.readFile(settings), before);
  await select(0);
  assert.equal(ctx.projection(), undefined);
  assert.equal(getHostThemeAppearanceProjection(f.profile), undefined);
  assert.ok(!(await ctx.hashes()).has(digestOf(2)));
  assert.equal(ctx.read().uiSize, 18);
});

for (const denyFirst of [true, false]) {
  test('a refused theme does not poison the queue or discard an accepted projection, first=' + denyFirst, async t => {
    const ctx = await attached(t);
    const a = ctx.select(1, denyFirst);
    await awaitEntry(a, ctx.entered.promise, ctx.release.resolve);
    const b = ctx.select(2, !denyFirst);
    const settled = Promise.allSettled([a, b]);
    ctx.release.resolve();
    const result = await settled;
    assert.deepEqual(result.map(x => x.status), denyFirst ? ['rejected', 'fulfilled'] : ['fulfilled', 'rejected']);
    assert.match(String((result[denyFirst ? 0 : 1] as PromiseRejectedResult).reason), /refused 403/);
    const expected = denyFirst ? 'FontB' : 'FontA';
    assert.equal(ctx.projection()?.uiFamily, expected, 'T222 ' + String(ctx.projection()?.uiFamily));
    assert.equal(ctx.read().uiFamily, expected);
    assert.deepEqual(ctx.delivered.map(x => x.uiFamily), [expected]);
    assert.ok((await ctx.hashes()).has(digestOf(denyFirst ? 2 : 1)));
  });
}

for (const boundary of ['owner', 'retire']) {
  test('queued theme rejected at ' + boundary + ' boundary', async t => {
    const ctx = await attached(t);
    const a = ctx.select(1);
    await awaitEntry(a, ctx.entered.promise, ctx.release.resolve);
    const b = ctx.select(2);
    const result = Promise.allSettled([a, b]);
    try {
      if (boundary === 'owner') ctx.f.switchOwner('synthetic-b');
      else await ctx.f.owners.retire();
    } finally { ctx.release.resolve(); }
    assert.deepEqual((await result).map(x => x.status), ['rejected', 'rejected']);
    assert.equal(ctx.delivered.length, 0);
    assert.equal(ctx.projection(), undefined);
    assert.equal(getHostThemeAppearanceProjection(ctx.f.profile), undefined);
    assert.equal((await ctx.hashes()).size, 0);
  });
}

test('synthetic wallpaper URLs leave unrelated overrides and real files intact until explicit reset', async t => {
  const f = await createHostFixture(t);
  const win = await f.openWindow();
  const input = inputFor(f.profile);
  const imported = await win.call('appearance-settings:import-wallpaper', [mediaWebp(7)]);
  assert.equal(imported.status, 200);
  const settings = path.join(f.profile, 'appearance-settings.json');
  const meta = path.join(f.profile, 'custom-wallpaper.json');
  const before = await fs.readFile(meta);
  await writeAppearanceSettingsPatch(input, { uiSize: 18, uiFamily: 'Inter', windowZoom: 1.2, wallpaperId: 'cindy-neon' });
  const original = await fs.readFile(settings);
  const saved = JSON.parse(original.toString('utf8'));
  const customWallpaperUrl = 'cindy-media://client-wallpaper/' + 'f'.repeat(64) + '.webp';
  await writeAppearanceSettingsPatch(input, { customWallpaperUrl });
  const kept = await fs.readFile(settings, 'utf8').catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') assert.fail('T260 ENOENT appearance-settings.json');
    throw error;
  });
  assert.deepEqual(JSON.parse(kept), saved);
  assert.deepEqual(Buffer.from(kept), original);
  await writeAppearanceSettingsPatch(input, { customWallpaperUrl, uiSize: 19 });
  assert.deepEqual(JSON.parse(await fs.readFile(settings, 'utf8')), { ...saved, uiSize: 19 });
  await f.owners.retire();
  await f.startOwnerEpoch();
  const next = await f.openWindow();
  const reopened = readProfileSettings(input).appearance;
  assert.equal(reopened.uiSize, 19);
  assert.equal(reopened.uiFamily, 'Inter');
  assert.equal(reopened.windowZoom, 1.2);
  assert.equal(reopened.wallpaperId, 'cindy-neon');
  assert.equal((await next.call('appearance-settings:reset-fields', [['uiSize']])).status, 200);
  assert.equal(readProfileSettings(input).appearance.uiSize, DEFAULT_APPEARANCE_SETTINGS.uiSize);
  assert.equal(readProfileSettings(input).appearance.uiFamily, 'Inter');
  assert.deepEqual(await fs.readFile(meta), before);
  assert.ok((await hostBlobStore.listBlobFiles('client-wallpaper')).entries.some(e => e.hash === digestOf(7)));
  await physical(7);
  await writeAppearanceSettingsPatch(input, JSON.parse(JSON.stringify(DEFAULT_APPEARANCE_SETTINGS)));
  await assert.rejects(fs.stat(settings), { code: 'ENOENT' });
  assert.deepEqual(await fs.readFile(meta), before);
  await physical(7);
});

for (const boundary of ['reset', 'owner', 'lease']) {
  test('a late reply cannot refresh a detached projection after ' + boundary, async t => {
    const ctx = await attached(t);
    ctx.release.resolve();
    ctx.pauseReply();
    const pending = ctx.select(1);
    await awaitEntry(pending, ctx.landed.promise, ctx.resume.resolve);
    try {
      assert.equal(ctx.read().uiFamily, 'FontA');
      await physical(1);
      if (boundary === 'reset') ctx.controller.reset();
      else if (boundary === 'owner') ctx.f.switchOwner('synthetic-b');
      else ctx.f.state.cutover = false;
    } finally { ctx.resume.resolve(); }
    const [status] = await Promise.allSettled([pending]);
    assert.equal(status.status, boundary === 'reset' ? 'fulfilled' : 'rejected');
    assert.deepEqual(ctx.delivered, []);
    assert.equal(ctx.projection(), undefined);
    await physical(1);
  });
}

test('an explicit clear follows an outstanding selection and publishes the disk result', async t => {
  const ctx = await attached(t);
  const first = ctx.select(1);
  await awaitEntry(first, ctx.entered.promise, ctx.release.resolve);
  const clear = ctx.select(0);
  ctx.release.resolve();
  await Promise.all([first, clear]);
  assert.deepEqual(ctx.calls, [1, 0]);
  assert.equal(ctx.projection(), undefined);
  assert.equal(getHostThemeAppearanceProjection(ctx.f.profile), undefined);
  assert.equal(ctx.delivered.at(-1)?.customWallpaperUrl, ctx.read().customWallpaperUrl);
  assert.ok(!(await ctx.hashes()).has(digestOf(1)));
});

test('withdrawn write authority prevents a pending dispatch from touching disk', async t => {
  const ctx = await attached(t);
  const pending = ctx.select(1);
  await awaitEntry(pending, ctx.entered.promise, ctx.release.resolve);
  ctx.f.state.cutover = false;
  ctx.release.resolve();
  await assert.rejects(pending);
  assert.equal((await ctx.hashes()).size, 0);
  assert.equal(ctx.projection(), undefined);
  assert.deepEqual(ctx.delivered, []);
  assert.equal(ctx.f.published.filter(e => e.type === 'settings_changed').length, 0);
});

test('a cancelled outstanding reply cannot publish over the next window or strand its request', async t => {
  const ctx = await attached(t);
  const cancel = new AbortController();
  ctx.pauseReply();
  ctx.release.resolve();
  const first = ctx.select(1, false, cancel.signal);
  await awaitEntry(first, ctx.landed.promise, ctx.resume.resolve);
  const second = ctx.select(2);
  const settled = Promise.allSettled([first, second]);
  cancel.abort(new Error('window closed'));
  ctx.resume.resolve();
  const [a, b] = await settled;
  assert.ok(a.status === 'rejected' && a.reason === cancel.signal.reason);
  assert.equal(b.status, 'fulfilled');
  assert.deepEqual(ctx.delivered.map(v => v.uiFamily), ['FontB']);
  const url = ctx.read().customWallpaperUrl;
  assert.equal(hostBlobStore.parseClientWallpaperUrl(url!)?.hash, await physical(2));
  assert.equal(ctx.projection()?.customWallpaperUrl, url);
  assert.equal(ctx.delivered[0].customWallpaperUrl, url);
  const events = ctx.f.published.filter(e => e.type === 'settings_changed' && e.domain === 'appearance');
  assert.deepEqual(events.map(e => (e.value as AppearanceSettings).uiFamily), ['FontA', 'FontB']);
  assert.equal((events.at(-1)?.value as AppearanceSettings).customWallpaperUrl, url);
  assert.ok(!(await ctx.hashes()).has(digestOf(1)));
});

test('a cancelled request at the Host entrance cannot replace an active wallpaper', async t => {
  const ctx = await attached(t);
  await ctx.select(2);
  const live = ctx.read();
  const cancel = new AbortController();
  const pending = ctx.select(1, false, cancel.signal);
  await awaitEntry(pending, ctx.entered.promise, ctx.release.resolve);
  cancel.abort();
  ctx.release.resolve();
  await assert.rejects(pending, /refused 499/);
  assert.deepEqual(ctx.read(), live);
  assert.deepEqual(ctx.delivered, [live]);
  assert.deepEqual([...await ctx.hashes()], [await physical(2)]);
});

test('a hold after a successful Host response keeps the committed projection', async t => {
  const ctx = await attached(t);
  ctx.release.resolve();
  ctx.pauseReply();
  const pending = ctx.select(1);
  await awaitEntry(pending, ctx.landed.promise, ctx.resume.resolve);
  ctx.f.hold();
  ctx.resume.resolve();
  await pending;
  assert.deepEqual(ctx.calls, [1]);
  assert.equal(ctx.projection()?.uiFamily, 'FontA');
  assert.equal(ctx.delivered.length, 1);
  assert.equal(hostBlobStore.parseClientWallpaperUrl(ctx.delivered[0].customWallpaperUrl!)?.hash, await physical(1));
});

test('a mixed synthetic URL patch changes only the requested override on disk', async t => {
  const f = await createHostFixture(t);
  const input = inputFor(f.profile);
  await writeAppearanceSettingsPatch(input, { uiFamily: 'Inter', uiSize: 18, windowZoom: 1.2 });
  const file = path.join(f.profile, 'appearance-settings.json');
  const original = JSON.parse(await fs.readFile(file, 'utf8'));
  await writeAppearanceSettingsPatch(input, { customWallpaperUrl: '', uiSize: 19 });
  assert.deepEqual(JSON.parse(await fs.readFile(file, 'utf8')), { ...original, uiSize: 19 });
  assert.equal(readProfileSettings(input).appearance.uiFamily, 'Inter');
});

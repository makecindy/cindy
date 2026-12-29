import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import * as schema from '../../../../desktop/src/main/localDb/schema.js';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../../desktop/src/main/localDb/client/current.js';
import { createDbClientForHandle } from '../../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { configureAppDataDir, configureUserDataDir } from '../../../../desktop/src/main/userDataPath.js';
import { commitVolatileAppSession, getActiveDataOwnerPushStamp, ownerScopedUserDataPath } from '../../../../desktop/src/main/appSessionState.js';
import { createRequestDocumentRegistry } from '../../assembly/request-document.js';
import type { HostIpcHandlerContext } from '../../ipc-bindings/index.js';
import { resolveHostRegion } from '../../profile-path.mjs';
import { admitHostProfile } from '../handover-admission.js';
import JSZip from 'jszip';
import { createDeviceLocalRuntime } from './deviceLocalRuntime.js';

async function fixture(t: TestContext) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'local-deviceLocal-')));
  const profile = path.join(root, 'CindyHost', resolveHostRegion());
  const importSource = path.join(root, 'source');
  fs.mkdirSync(profile, { recursive: true });
  fs.mkdirSync(importSource);
  const previous = process.env.CINDY_HOST_APP_DATA_DIR;
  process.env.CINDY_HOST_APP_DATA_DIR = root;
  const state = { held: false, generation: 0, authorized: true, current: true };
  const occupancy = await admitHostProfile(profile, root, {
    target: profile, importSource, assertCurrent() { assert.ok(state.current, 'cutover'); },
    verifyRetirement: async profile => ({ profile, inventory: 'complete', writerPids: [], telegram: 'unused', discord: 'unused', feishu: 'unused' }),
  }, () => state.held);
  const lease = occupancy.admission;
  assert.ok(lease);
  configureAppDataDir(root);
  configureUserDataDir(profile);
  commitVolatileAppSession('cloud', 'A', true);
  const owner = getActiveDataOwnerPushStamp();
  const ownerDir = ownerScopedUserDataPath();
  fs.mkdirSync(ownerDir, { recursive: true });
  const db = new Database(path.join(ownerDir, 'test.sqlite'));
  const client = createDbClientForHandle({ db, drizzle: drizzle(db, { schema }) });
  setCurrentDbClient(client, 'A');
  const cleanups: Array<() => unknown> = [];
  t.after(async () => {
    for (const cleanup of cleanups.reverse()) await cleanup();
    clearCurrentDbClient(client);
    db.close();
    occupancy.release();
    if (previous === undefined) delete process.env.CINDY_HOST_APP_DATA_DIR;
    else process.env.CINDY_HOST_APP_DATA_DIR = previous;
    await fs.promises.rm(root, { recursive: true, force: true });
  });
  const registry = createRequestDocumentRegistry();
  const ports = { profile, admission: () => lease, captureDocument: registry.capture,
    profileHoldGeneration: () => state.generation, assertWritable: () => lease.assertCurrent() };
  function window(document = 'main') {
    const lifetime = new AbortController();
    const registration = { owner, connection: Symbol(), document, signal: lifetime.signal };
    function call() {
      const request = new AbortController();
      const checks: Array<() => boolean> = [];
      const finished: Array<() => void> = [];
      const ctx: HostIpcHandlerContext = {
        caller: 'local', callerDocument: document, signal: request.signal, owner,
        assertCallerAuthorized: () => assert.ok(state.authorized, 'revoked'),
        registerReplyCheck: fn => checks.push(fn), onReplyFinished: fn => finished.push(fn),
      };
      registry.bindAuthenticatedRequest(ctx, registration);
      return { ctx, request, reply: () => checks.length > 0 && checks.every(fn => fn()), finish: () => finished.forEach(fn => fn()) };
    }
    return { call, retire: () => lifetime.abort() };
  }
  const primary = window();
  const ctx = () => primary.call().ctx;
  const hold = () => { state.held = true; state.generation++; };
  const adb = process.platform === 'win32' ? 'adb.exe' : 'adb';
  const events = { downloads: 0, probe(_file: string) {}, device: 'self', lease };
  const runtime = createDeviceLocalRuntime({
    ...ports, selfDeviceId: () => events.device, admission: () => events.lease,
    android: {
      resourcesPath: () => undefined, getAppPath: () => profile, getPath: () => profile,
      async outboundFetch(_url, _init, check) {
        check?.();
        events.downloads++;
        const zip = new JSZip().file('platform-tools/' + adb, 'controlled');
        return new Response(await zip.generateAsync({ type: 'arraybuffer' }));
      },
      async probe(file, args) {
        events.probe(file);
        const valid = file.startsWith(profile + path.sep) && fs.existsSync(file) && fs.readFileSync(file, 'utf8') === 'controlled';
        const stdout = args[0] === 'version' ? 'Android Debug Bridge version 1.0.41' : 'List of devices attached\nphone device transport_id:5\n';
        return { stdout, stdoutBuffer: Buffer.from(stdout), stderr: '', exitCode: valid ? 0 : 1 };
      },
    },
  });
  return { state, profile, ownerDir, runtime, window, primary, ctx, hold, events, lease, adb };
}

test('Android discovery survives the first reply only within the same registration and generation', async t => {
  const f = await fixture(t);
  const { runtime, ctx, primary, window, events } = f;
  const file = path.join(f.profile, f.adb);
  fs.writeFileSync(file, 'controlled', { mode: 0o755 });
  await runtime.setAdbPath(ctx(), { adbPathOverride: file });
  const read = primary.call();
  assert.equal((await runtime.status(read.ctx)).devices[0]?.device_serial, 'phone');
  assert.ok(read.reply());
  read.finish();
  const other = window('second');
  const clear = { defaultDeviceSerial: null };
  await assert.rejects(runtime.setDefaultDevice(other.call().ctx, clear), /Refresh/);
  await runtime.status(other.call().ctx);
  const selected = await runtime.setDefaultDevice(ctx(), { defaultDeviceSerial: 'phone' });
  assert.equal(selected.value.defaultDeviceSerial, 'phone');
  await assert.rejects(runtime.setDefaultDevice(other.call().ctx, clear), /Refresh/);
  await runtime.status(ctx());
  f.state.generation++;
  await assert.rejects(runtime.setDefaultDevice(ctx(), clear), /Refresh/);
  await runtime.status(ctx());
  primary.retire();
  await assert.rejects(runtime.setDefaultDevice(ctx(), clear));
  await assert.rejects(runtime.setDefaultDevice(window().call().ctx, clear), /Refresh/);
  assert.equal(JSON.parse(fs.readFileSync(path.join(f.profile, 'android-automation-settings.json'), 'utf8')).defaultDeviceSerial, 'phone');
  const call = other.call();
  events.probe = () => call.request.abort();
  await assert.rejects(runtime.status(call.ctx));
  assert.equal(call.reply(), false);
  events.lease = { ...f.lease };
  await assert.rejects(runtime.status(other.call().ctx));
});

test('two preparations share the install lock and retirement during validation cannot publish', async t => {
  const { runtime, ctx, profile, events, primary, window } = await fixture(t);
  events.probe = file => { if (file.includes('.adb-install-')) primary.retire(); };
  await assert.rejects(runtime.prepareAdb(ctx()));
  assert.deepEqual(fs.readdirSync(path.join(profile, 'android-platform-tools')), []);
  const next = window();
  const prepare = () => runtime.prepareAdb(next.call().ctx);
  const [a, b] = await Promise.all([prepare(), prepare()]);
  assert.ok(a.ready);
  assert.equal(a.path, b.path);
  assert.equal(events.downloads, 2);
  assert.equal(fs.readFileSync(a.path!, 'utf8'), 'controlled');
});

test('export reset checks write admission before unlink and delivery after unlink', async t => {
  const { runtime, ctx, ownerDir, state, primary, hold, lease } = await fixture(t);
  const file = path.join(ownerDir, 'task-export-settings.json');
  fs.writeFileSync(file, '{}');
  hold();
  await assert.rejects(runtime.resetExportDirectory(ctx()));
  assert.equal(fs.readFileSync(file, 'utf8'), '{}');
  state.held = false;
  const unlink = fs.unlinkSync;
  t.mock.method(fs, 'unlinkSync', (name: string) => {
    unlink(name);
    if (name === file) hold();
  });
  const request = primary.call();
  assert.deepEqual(await runtime.resetExportDirectory(request.ctx), { path: null, exists: false, unreadable: false });
  assert.ok(state.held && request.reply());
  lease.release();
  assert.equal(request.reply(), false);
});

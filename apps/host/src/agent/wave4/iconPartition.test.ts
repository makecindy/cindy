import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { ownerScopedPath } from '../../../../desktop/src/main/dataOwnerPath.js';
import { iconDigest } from '../../../../desktop/src/main/plugin-market/iconCacheSlotCore.js';
import { deriveLinuxOsCryptKey } from '../../credentials/oscrypt.mjs';
import { createPreparedLinuxCredentialStore } from '../../credentials/store.mjs';
import { resolveHostRegion } from '../../profile-path.mjs';
import { lifoCleanup } from '../../test-support/cleanup.mjs';
import { admitHostProfile } from '../handover-admission.js';
import { createIconPartitionRuntime, type HostGuardedOutboundFetch } from './iconPartition.js';

const png = Buffer.from('89504e470d0a1a0a121212', 'hex');
const other = Buffer.from('89504e470d0a1a0a343434', 'hex');
const cached = 'plugin-market:cached-server-icon';
const disk = { skip: process.platform === 'win32' };
const icon = (route = 'icon.png', fetch = true, bytes = png) =>
  ({ sha256: iconDigest(bytes), variant: 'full', url: 'https://icons.test/' + route, fetch });
const decoded = (value: string | null) => Buffer.from(value!.replace(/^data:image\/png;base64,/, ''), 'base64');

async function fixture(context: TestContext) {
  const t = lifoCleanup(context);
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'icon-partition-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const profile = path.join(root, 'CindyHost', resolveHostRegion());
  fs.mkdirSync(profile, { recursive: true });
  fs.mkdirSync(path.join(root, 'retired'));
  const previous = process.env.CINDY_HOST_APP_DATA_DIR;
  if (process.platform === 'linux') process.env.CINDY_HOST_APP_DATA_DIR = root;
  t.after(() => {
    if (previous === undefined) delete process.env.CINDY_HOST_APP_DATA_DIR;
    else process.env.CINDY_HOST_APP_DATA_DIR = previous;
  });
  const trace = Reflect.get(globalThis, Symbol.for('cindy.testSlowFs')) as { first: number[] } | undefined;
  if (trace) {
    trace.first.splice(0);
    fs.mkdirSync(path.join(root, 'probe'));
    assert.ok(trace.first[0]! > 0);
    context.diagnostic('positive fs delay ms=' + trace.first[0]);
  }
  const state = { owner: 'A' as string | null, ownerGeneration: 1, holdGeneration: 1, held: false, realm: 'global',
    onCurrent() {}, afterResponse() {} };
  const occupancy = await admitHostProfile(profile, root, {
    target: profile, importSource: path.join(root, 'retired'), assertCurrent() {},
    async verifyRetirement(profile) {
      return { profile, inventory: 'complete', telegram: 'unused', discord: 'unused', feishu: 'unused', writerPids: [] };
    },
  }, () => state.held);
  t.after(occupancy.release);
  const lease = occupancy.admission!;
  const hits: string[] = [];
  const server = http.createServer((request, response) => {
    hits.push(request.url!);
    const redirect = ({ '/redirect': 'https://cdn.test/icon.png', '/to-http': 'http://icons.test/icon.png',
      '/to-private': 'https://169.254.169.254/icon.png', '/loop': '/loop' } as Record<string, string>)[request.url!];
    if (redirect) return void response.writeHead(302, { location: redirect }).end();
    if (request.url === '/cut') {
      response.writeHead(200, { 'content-type': 'image/png', 'content-length': '64' });
      return void response.write(png.subarray(0, 4), () => response.destroy());
    }
    response.writeHead(200, { 'content-type': 'image/png' })
      .end(request.url === '/wrong' || request.url === '/other' ? other : png);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()); }));
  const port = (server.address() as AddressInfo).port;
  const outbound: HostGuardedOutboundFetch = async (url, init, beforeDispatch) => {
    const target = new URL(url);
    if (target.protocol !== 'https:' || !['icons.test', 'cdn.test'].includes(target.hostname))
      throw new Error('Blocked: resolves to private/internal IP address');
    beforeDispatch();
    const response = await fetch('http://127.0.0.1:' + port + target.pathname, { signal: init.signal, redirect: 'manual' });
    state.afterResponse();
    return { response, release: async () => {} };
  };
  const key = Promise.resolve(deriveLinuxOsCryptKey('icon-partition-fixture'));
  const opened: Array<{ close(): void }> = [];
  t.after(() => { for (const runtime of opened) runtime.close(); });
  async function open(platform?: NodeJS.Platform, lockWaitMs?: number) {
    const credentials = await createPreparedLinuxCredentialStore({ userDataDir: profile, keyPromise: key });
    const runtime = createIconPartitionRuntime({
      profile, realm: () => state.realm, credentials, outbound, platform, lockWaitMs,
      current() {
        state.onCurrent();
        return { owner: state.owner, ownerGeneration: state.ownerGeneration, holdGeneration: state.holdGeneration };
      },
    });
    opened.push(runtime);
    const checks: Array<() => boolean> = [];
    const bind = (assertCurrent = () => {}) => runtime.bind({ assertCurrent, registerReplyCheck(check) { checks.push(check); } }, lease);
    return { runtime, credentials, checks, bind, request: (input: unknown) => bind()[cached](input) };
  }
  const parent = (owner = 'A') => ownerScopedPath(profile, owner, 'plugin-market-icons');
  const slots = (owner = 'A') => {
    const directory = path.join(parent(owner), state.realm);
    return fs.existsSync(directory) ? fs.readdirSync(directory).sort() : null;
  };
  const tree = () => fs.existsSync(path.join(profile, 'owners')) ? fs.readdirSync(path.join(profile, 'owners'), { recursive: true }) : [];
  const records = () => fs.readdirSync(path.join(profile, 'safe-storage'), { withFileTypes: true, recursive: false })
    .map(entry => entry.name).filter(name => name.startsWith('plugin_market_icon_partition_'));
  return { state, hits, open, parent, slots, tree, records, profile };
}

test('a cold read misses without creating directories, keys or network requests', disk, async t => {
  const f = await fixture(t);
  const window = await f.open();
  assert.equal(await window.request(icon('icon.png', false)), null);
  assert.equal(await window.request({ ...icon(), url: null }), null);
  const { sha256, variant, url } = icon();
  for (const fields of [{}, { fetch: false }, { fetch: true }, { url }, { url: undefined, fetch: undefined }])
    assert.equal(await window.request({ sha256, variant, ...fields }), null);
  for (const fields of [{ url: ' ' }, { fetch: null }, { fetch: 0 }])
    await assert.rejects(window.request({ sha256, variant, ...fields }), /Invalid|invalid/);
  assert.deepEqual(f.tree(), []);
  assert.deepEqual(f.hits, []);
  assert.equal(fs.existsSync(path.join(f.profile, 'safe-storage')), false);
  await assert.rejects(window.request({ ...icon(), sha256: 'x' }), /Invalid|invalid/);
  assert.deepEqual(f.tree(), []);
});

for (const level of ['owners', 'account', 'icons']) {
  test('provisioning refuses a linked ' + level + ' ancestor without writing through it', disk, async t => {
    const f = await fixture(t);
    const window = await f.open();
    const outside = path.join(path.dirname(f.profile), 'outside');
    const link = level === 'owners' ? path.join(f.profile, 'owners') :
      level === 'account' ? path.dirname(f.parent()) : f.parent();
    fs.mkdirSync(outside);
    fs.mkdirSync(path.dirname(link), { recursive: true });
    fs.symlinkSync(outside, link);
    await assert.rejects(window.request(icon()), { code: 'PRECONDITION_FAILED' });
    assert.deepEqual(fs.readdirSync(outside), []);
    assert.deepEqual(f.hits, []);
    assert.equal(fs.existsSync(path.join(f.profile, 'safe-storage')), false);
  });
}

test('replacing the pinned parent before lock acquisition aborts provisioning', disk, async t => {
  const f = await fixture(t);
  const window = await f.open();
  const parent = f.parent();
  const moved = parent + '.old';
  f.state.onCurrent = () => {
    if (!fs.existsSync(parent) || fs.existsSync(moved)) return;
    fs.renameSync(parent, moved);
    fs.mkdirSync(parent, { mode: 0o700 });
  };
  await assert.rejects(window.request(icon()), { code: 'PRECONDITION_FAILED' });
  assert.deepEqual(fs.readdirSync(parent), []);
  assert.deepEqual(fs.readdirSync(moved), []);
  assert.deepEqual(f.hits, []);
  assert.equal(fs.existsSync(path.join(f.profile, 'safe-storage')), false);
});

test('a fetched icon is published once and read back after restart from the protected key', disk, async t => {
  const f = await fixture(t);
  const first = await f.open();
  assert.deepEqual(decoded(await first.request(icon())), png);
  assert.deepEqual(f.hits, ['/icon.png']);
  const files = f.slots()!;
  assert.equal(files.length, 1);
  assert.match(files[0]!, /^[0-9a-f]{64}\.icon$/);
  const directory = path.join(f.parent(), 'global');
  assert.equal(fs.statSync(directory).mode & 0o777, 0o700);
  const [record] = f.records();
  const stored = JSON.parse(first.credentials.read(record!.replace(/\.enc$/, ''))!);
  assert.equal(Buffer.from(stored.key, 'base64').length, 32);
  assert.equal(fs.readFileSync(path.join(f.profile, 'safe-storage', record!), 'utf8').includes(stored.key), false);
  first.runtime.close();

  const restarted = await f.open();
  assert.deepEqual(decoded(await restarted.request(icon('icon.png', false))), png);
  assert.deepEqual(decoded(await restarted.request(icon())), png);
  assert.deepEqual(f.hits, ['/icon.png']);
  assert.deepEqual(f.records(), [record]);
});

test('a replaced or foreign key record is refused inside the writer lock', disk, async t => {
  const f = await fixture(t);
  const window = await f.open();
  assert.deepEqual(decoded(await window.request(icon())), png);
  const name = f.records()[0]!.replace(/\.enc$/, '');
  const stored = JSON.parse(window.credentials.read(name)!);
  window.credentials.write(name, JSON.stringify({ ...stored, key: Buffer.alloc(32, 7).toString('base64') }));
  assert.equal(await window.request(icon('other', true, other)), null);
  assert.deepEqual(f.hits, ['/icon.png', '/other']);
  assert.equal(f.slots()!.length, 1);
  window.credentials.write(name, JSON.stringify({ ...stored, owner: 'f'.repeat(64) }));
  await assert.rejects((await f.open()).request(icon('icon.png', false)), /PRECONDITION_FAILED/);
});

test('two windows racing on a fresh account share one key and publish one slot', disk, async t => {
  const f = await fixture(t);
  const [left, right] = [await f.open(), await f.open()];
  const results = await Promise.all([left.request(icon()), right.request(icon()), left.request(icon()), right.request(icon())]);
  for (const result of results) assert.deepEqual(decoded(result), png);
  assert.equal(f.records().length, 1);
  assert.equal(Buffer.compare(Buffer.from(left.runtime.partition('A')!.secret), Buffer.from(right.runtime.partition('A')!.secret)), 0);
  assert.deepEqual(f.slots()!.filter(name => !name.endsWith('.icon')), []);
  assert.equal(f.slots()!.length, 1);
});

test('parallel requests in one Host acquire the cold partition writer only once before publication', disk, async t => {
  const f = await fixture(t);
  const host = await f.open();
  const left = host.bind(), right = host.bind();
  const open = fs.promises.open;
  const writerLocks: string[] = [];
  t.mock.method(fs.promises, 'open', async (...args: Parameters<typeof open>) => {
    const handle = await open(...args);
    const [file, flags] = args;
    if (typeof file === 'string' && path.basename(file) === 'global.lock' && flags === 'wx') {
      writerLocks.push(file);
    }
    return handle;
  });
  const icons = await Promise.all([left[cached](icon()), right[cached](icon()), left[cached](icon()), right[cached](icon())]);
  for (const value of icons) assert.deepEqual(decoded(value), png);
  assert.deepEqual(f.hits, ['/icon.png']);
  assert.equal(f.records().length, 1);
  assert.equal(f.slots()!.length, 1);
  assert.equal(writerLocks.length, 2, 'one partition setup lock and one publication lock');
});

test('closing the first document during partition setup still admits a live waiting document', disk, async t => {
  const f = await fixture(t);
  const host = await f.open();
  let closed = false;
  const old = host.bind(() => { if (closed) throw new Error('Document closed'); });
  const next = host.bind();
  const acquired = Promise.withResolvers<void>(), continueSetup = Promise.withResolvers<void>();
  const open = fs.promises.open;
  let acquisitions = 0;
  t.mock.method(fs.promises, 'open', async (...args: Parameters<typeof open>) => {
    const handle = await open(...args);
    const [file, flags] = args;
    if (typeof file === 'string' && path.basename(file) === 'global.lock' && flags === 'wx' && ++acquisitions === 1) {
      acquired.resolve();
      await continueSetup.promise;
    }
    return handle;
  });

  const refused = assert.rejects(old[cached](icon()), /Document closed/);
  await acquired.promise;
  closed = true;
  const accepted = next[cached](icon());
  continueSetup.resolve();
  await refused;
  assert.deepEqual(decoded(await accepted), png);
  assert.deepEqual(f.hits, ['/icon.png']);
  assert.equal(f.records().length, 1);
  assert.equal(acquisitions, 2);
});

test('a failed shared partition setup leaves the next request free to try again', disk, async t => {
  const f = await fixture(t);
  const host = await f.open();
  const left = host.bind(), right = host.bind();
  const open = fs.promises.open;
  let attempts = 0;
  t.mock.method(fs.promises, 'open', async (...args: Parameters<typeof open>) => {
    const [file, flags] = args;
    if (typeof file === 'string' && path.basename(file) === 'global.lock' && flags === 'wx' && ++attempts === 1) {
      throw Object.assign(new Error('Fixture could not open lock'), { code: 'EIO' });
    }
    return open(...args);
  });

  await Promise.all([
    assert.rejects(left[cached](icon()), { code: 'PRECONDITION_FAILED', message: /Icon cache writer is busy/ }),
    assert.rejects(right[cached](icon()), { code: 'PRECONDITION_FAILED', message: /Icon cache writer is busy/ }),
  ]);
  assert.deepEqual(f.hits, []);
  assert.deepEqual(decoded(await host.request(icon())), png);
  assert.deepEqual(f.hits, ['/icon.png']);
  assert.equal(f.records().length, 1);
  assert.equal(attempts, 3);
});

test('one failed lock open does not suppress a different concurrently requested icon', disk, async t => {
  const f = await fixture(t);
  const host = await f.open();
  const left = host.bind(), right = host.bind();
  const reached = Promise.withResolvers<void>(), failOpen = Promise.withResolvers<void>();
  const open = fs.promises.open;
  let first = true;
  t.mock.method(fs.promises, 'open', async (...args: Parameters<typeof open>) => {
    const [file, flags] = args;
    if (first && typeof file === 'string' && path.basename(file) === 'global.lock' && flags === 'wx') {
      first = false;
      reached.resolve();
      await failOpen.promise;
      throw Object.assign(new Error('Fixture could not open lock'), { code: 'EIO' });
    }
    return open(...args);
  });

  const failed = assert.rejects(left[cached](icon()), {
    code: 'PRECONDITION_FAILED', message: /Icon cache writer is busy/,
  });
  await reached.promise;
  const both = Promise.all([failed, right[cached](icon('other', true, other))]);
  failOpen.resolve();
  const [, value] = await both;
  assert.deepEqual(decoded(value), other);
  assert.deepEqual(f.hits, ['/other']);
  assert.equal(f.slots()!.length, 1);
});

for (const phase of ['failed recovery', 'after persistence', 'directory changed', 'owner generation changed'] as const) {
  test('shared setup refuses extra writes when ' + phase, disk, async t => {
    const f = await fixture(t);
    const host = await f.open();
    const left = host.bind(), right = host.bind();
    const reached = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
    const open = fs.promises.open;
    const write = host.credentials.write;
    let attempts = 0;
    t.mock.method(fs.promises, 'open', async (...args: Parameters<typeof open>) => {
      const [file, flags] = args;
      if (typeof file !== 'string' || path.basename(file) !== 'global.lock' || flags !== 'wx') return open(...args);
      if (++attempts === 1) {
        reached.resolve();
        await resume.promise;
      }
      if (phase !== 'after persistence') throw Object.assign(new Error('Fixture could not open lock'), { code: 'EIO' });
      return open(...args);
    });
    if (phase === 'after persistence') {
      t.mock.method(host.credentials, 'write', (...args: Parameters<typeof write>) => {
        write(...args);
        throw new Error('Fixture lost the receipt after writing');
      });
    }

    const results = [left[cached](icon())];
    await reached.promise;
    results.push(right[cached](icon('other', true, other)));
    if (phase === 'directory changed') {
      fs.renameSync(f.parent(), f.parent() + '.old');
      fs.mkdirSync(f.parent(), { mode: 0o700 });
    } else if (phase === 'owner generation changed') {
      f.state.ownerGeneration++;
    }
    const settled = Promise.allSettled(results);
    resume.resolve();
    assert.deepEqual((await settled).map(result => result.status), ['rejected', 'rejected']);
    assert.equal(attempts, phase === 'failed recovery' ? 2 : 1);
    assert.deepEqual(f.hits, []);
    if (phase === 'after persistence') {
      assert.equal(f.records().length, 1);
      assert.deepEqual(f.slots(), []);
    } else {
      assert.equal(f.slots(), null);
      assert.equal(fs.existsSync(path.join(f.profile, 'safe-storage')), false);
    }
  });
}

test('a busy external lock is only attempted once during shared cold setup', disk, async t => {
  const f = await fixture(t);
  const host = await f.open(undefined, 0);
  fs.mkdirSync(f.parent(), { recursive: true, mode: 0o700 });
  const holder = fork(new URL('../../test-support/owner-location-lock-holder.ts', import.meta.url),
    [path.join(f.parent(), 'global.lock')], { execArgv: ['--import', 'tsx'], stdio: ['ignore', 'ignore', 'inherit', 'ipc'], timeout: 60_000, killSignal: 'SIGKILL' });
  const exited = once(holder, 'exit');
  t.after(async () => {
    if (holder.connected) holder.disconnect();
    await exited;
  });
  const [ready] = await Promise.race([once(holder, 'message'), exited.then(() => assert.fail('lock holder exited'))]);
  assert.equal(ready, 'held');

  const left = host.bind(), right = host.bind();
  const open = fs.promises.open;
  let attempts = 0;
  t.mock.method(fs.promises, 'open', (...args: Parameters<typeof open>) => {
    const [file, flags] = args;
    if (typeof file === 'string' && path.basename(file) === 'global.lock' && flags === 'wx') attempts++;
    return open(...args);
  });
  const busy = { code: 'PRECONDITION_FAILED', message: /Icon cache writer is busy/ };
  await Promise.all([
    assert.rejects(left[cached](icon()), busy),
    assert.rejects(right[cached](icon('other', true, other)), busy),
  ]);
  assert.equal(attempts, 1);
  assert.deepEqual(f.hits, []);
  assert.equal(f.slots(), null);
  holder.disconnect();
  await exited;
  assert.deepEqual(decoded(await host.request(icon())), png);
});

test('generation change, account switch and same-path directory replacement retire the writer', disk, async t => {
  const f = await fixture(t);
  const window = await f.open();
  assert.deepEqual(decoded(await window.request(icon())), png);
  const slot = window.runtime.partition('A')!;
  f.state.ownerGeneration++;
  await assert.rejects(slot.writer!.runExclusive(() => 1), /PRECONDITION_FAILED/);
  const renewed = window.runtime.partition('A')!;
  assert.notEqual(renewed, slot);
  assert.equal(await renewed.writer!.runExclusive(() => 2), 2);
  f.state.owner = 'B';
  await assert.rejects(renewed.writer!.runExclusive(() => 3), /PRECONDITION_FAILED/);
  f.state.owner = 'A';

  const fresh = window.runtime.partition('A')!;
  assert.deepEqual(decoded(await window.request(icon('icon.png', false))), png);
  assert.equal(window.checks.at(-1)!(), true);
  const directory = path.join(f.parent(), 'global');
  fs.chmodSync(directory, 0o750);
  await assert.rejects(window.request(icon('icon.png', false)), /PRECONDITION_FAILED/);
  fs.chmodSync(directory, 0o700);
  fs.renameSync(directory, directory + '.old');
  fs.mkdirSync(directory, { mode: 0o700 });
  assert.equal(window.checks.at(-1)!(), false);
  await assert.rejects(fresh.writer!.runExclusive(() => 4), /PRECONDITION_FAILED/);
  await assert.rejects(window.request(icon()), /PRECONDITION_FAILED/);
  await assert.rejects(window.request(icon('icon.png', false)), /PRECONDITION_FAILED/);
  assert.deepEqual(fs.readdirSync(directory), []);
});

test('accounts with the same icon digest never read each other slots', disk, async t => {
  const f = await fixture(t);
  const window = await f.open();
  assert.deepEqual(decoded(await window.request(icon())), png);
  const secret = Buffer.from(window.runtime.partition('A')!.secret);
  f.state.owner = 'B';
  f.state.ownerGeneration++;
  assert.equal(await window.request(icon('icon.png', false)), null);
  assert.deepEqual(decoded(await window.request(icon('other', true, other))), other);
  const [a] = f.slots('A')!;
  const target = path.join(f.parent('B'), 'global');
  for (const name of f.slots('B')!) fs.copyFileSync(path.join(f.parent('A'), 'global', a!), path.join(target, name));
  fs.copyFileSync(path.join(f.parent('A'), 'global', a!), path.join(target, a!));
  assert.equal(await window.request(icon('icon.png', false)), null);
  assert.notDeepEqual(Buffer.from(window.runtime.partition('B')!.secret), secret);
  assert.equal(f.records().length, 2);
  assert.deepEqual(f.hits, ['/icon.png', '/other']);
});

test('wrong digests and redirects outside the public HTTPS boundary publish nothing', disk, async t => {
  const f = await fixture(t);
  for (const url of ['http://icons.test/icon.png', 'https://user:pass@icons.test/icon.png', 'not a url'])
    assert.equal(await (await f.open()).request({ ...icon(), url }), null);
  assert.deepEqual(f.tree(), []);
  for (const input of [icon('wrong'), icon('to-http'), icon('to-private'), icon('loop')])
    assert.equal(await (await f.open()).request(input), null);
  assert.deepEqual(f.slots(), []);
  assert.deepEqual(f.hits, ['/wrong', '/to-http', '/to-private', '/loop', '/loop', '/loop', '/loop']);
  assert.deepEqual(decoded(await (await f.open()).request(icon('redirect'))), png);
  assert.deepEqual(f.hits.slice(-2), ['/redirect', '/icon.png']);
  assert.equal(f.slots()!.length, 1);
});

test('a hold before the write publishes nothing and a hold before provisioning creates nothing', disk, async t => {
  const f = await fixture(t);
  const window = await f.open();
  f.state.held = true;
  f.state.holdGeneration++;
  await assert.rejects(async () => window.request(icon()), /WRITER_STILL_RUNNING/);
  assert.deepEqual(f.tree(), []);
  assert.deepEqual(f.hits, []);
  const late = await f.open();
  f.state.held = false;
  f.state.afterResponse = () => { f.state.held = true; f.state.holdGeneration++; };
  await assert.rejects(late.request(icon()), /WRITER_STILL_RUNNING/);
  assert.deepEqual(f.hits, ['/icon.png']);
  assert.deepEqual(f.slots(), []);
});

test('a hold that lands only after the commit still delivers the published icon', disk, async t => {
  const f = await fixture(t);
  const window = await f.open();
  f.state.onCurrent = () => {
    const files = f.slots() ?? [];
    if (!f.state.held && files.some(name => name.endsWith('.icon')) && !files.some(name => name.endsWith('.journal'))) {
      f.state.held = true;
      f.state.holdGeneration++;
    }
  };
  assert.deepEqual(decoded(await window.request(icon())), png);
  assert.equal(f.state.held, true);
  assert.equal(window.checks.at(-1)!(), true);
  f.state.ownerGeneration++;
  assert.equal(window.checks.at(-1)!(), false);
});

test('an interrupted download leaves no partial slot and a retry succeeds', disk, async t => {
  const f = await fixture(t);
  const window = await f.open();
  assert.equal(await window.request(icon('cut')), null);
  assert.deepEqual(f.hits, ['/cut']);
  assert.deepEqual(f.slots(), []);
  assert.deepEqual(decoded(await (await f.open()).request(icon())), png);
  assert.deepEqual(f.slots()!.filter(name => !name.endsWith('.icon')), []);
});

test('a writer still held by the old side refuses to publish until it is released', disk, async t => {
  const f = await fixture(t);
  const window = await f.open(undefined, 200);
  assert.deepEqual(decoded(await window.request(icon())), png);
  const holder = fork(new URL('../../test-support/owner-location-lock-holder.ts', import.meta.url),
    [path.join(f.parent(), 'global.lock')], { execArgv: ['--import', 'tsx'], stdio: ['ignore', 'ignore', 'inherit', 'ipc'], timeout: 60_000, killSignal: 'SIGKILL' });
  const exited = once(holder, 'exit');
  t.after(async () => {
    if (holder.connected) holder.disconnect();
    await exited;
  });
  const [ready] = await Promise.race([once(holder, 'message'), exited.then(() => assert.fail('lock holder exited'))]);
  assert.equal(ready, 'held');
  assert.equal(await window.request(icon('other', true, other)), null);
  assert.deepEqual(f.hits, ['/icon.png', '/other']);
  assert.equal(f.slots()!.length, 1);
  holder.disconnect();
  await exited;
  assert.deepEqual(decoded(await (await f.open(undefined, 200)).request(icon('other', true, other))), other);
  assert.equal(f.slots()!.length, 2);
});

test('Windows refuses private icon writes without creating directories or fetching', async t => {
  const f = await fixture(t);
  const window = await f.open('win32');
  await assert.rejects(window.request(icon()), /UNSUPPORTED_CAPABILITY/);
  assert.equal(await window.request(icon('icon.png', false)), null);
  assert.deepEqual(f.tree(), []);
  assert.deepEqual(f.hits, []);
});

import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import fs, {
  chmodSync, closeSync, cpSync, ftruncateSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import { syncBuiltinESMExports } from 'node:module';
import { hostname, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { inspect } from 'node:util';
import { AdmissionError, isHostProfileAdopted } from '@cindy/maker-core/handover-gate';
import { prepareAttachedClientDataDir } from '../../../desktop/src/main/attachedClientDataCore.js';
import {
  cutoverProof, cutoverScope, cutoverSocket, proofMatches, retireDesktopTransports,
} from '../../../desktop/src/main/host-cutover-launch.js';
import { linuxCutoverPaths } from '../../../desktop/src/main/linuxCutoverBinding.js';
import { prepareMigrationRuntimeManifest } from '../../../desktop/src/main/localDb/migrationRunner.js';
import { managedBinding, managedRoute, runManagedCoordinator } from '../../../desktop/src/main/profileHandoverLauncher.js';
import { retiredWriterPath } from '../../../desktop/src/main/sharedTaskRetirementProofCore.js';
import { admitHostProfile } from './handover-admission.js';
import { openLinuxCutover } from './linux-production-cutover.js';
import { capturePluginTaskWriter } from './m7/pluginTaskRetirementCore.js';
import { captureCutoverStartup, openProductionCutover } from './production-cutover.js';
import { localWriterBoot } from './retirement-coordinator.js';

const requested = process.env.CINDY_DISK_IMAGE_CHECK;
const disposable = process.env.GITHUB_ACTIONS === 'true' && process.env.RUNNER_ENVIRONMENT === 'github-hosted';
const options = {
  skip: process.platform === 'win32' && 'a Windows volume keeps its serial number',
  timeout: 180_000,
};
const mac = process.platform === 'darwin';
const account = { dataOwnerId: 'local-v1', generation: 1 };

type MountedVolume = {
  image: string;
  directory: string;
  device?: string;
};

type SystemEntity = {
  'dev-entry'?: unknown;
  'content-hint'?: unknown;
  'mount-point'?: unknown;
};

function run(file: string, ...args: string[]) {
  try {
    return execFileSync(file, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 60_000 });
  } catch (error) {
    const failed = error as {
      status?: number | null;
      signal?: string | null;
      stdout?: string | Buffer;
      stderr?: string | Buffer;
      message?: string;
    };
    const detail = [failed.stderr, failed.stdout]
      .map(part => (typeof part === 'string' ? part : part?.toString('utf8') ?? '').trim())
      .filter(Boolean)
      .join('\n');
    const exit = failed.status !== undefined && failed.status !== null
      ? `exit ${failed.status}`
      : failed.signal
        ? `signal ${failed.signal}`
        : (failed.message ?? String(error));
    throw new Error(detail ? `${file} ${args.join(' ')} (${exit}): ${detail}` : `${file} ${args.join(' ')} (${exit})`, { cause: error });
  }
}

function decodeXml(value: string) {
  return value.replace(/&(?:#(\d+)|#x([0-9a-f]+)|([a-z]+));/gi, (entity, dec, hex, name) => {
    if (dec) return String.fromCodePoint(Number.parseInt(dec, 10));
    if (hex) return String.fromCodePoint(Number.parseInt(hex, 16));
    if (name === 'lt') return '<';
    if (name === 'gt') return '>';
    if (name === 'quot') return '"';
    if (name === 'apos') return "'";
    if (name === 'amp') return '&';
    return entity;
  });
}

function parsePlist(xml: string): unknown {
  const start = xml.indexOf('<plist');
  if (start < 0) return undefined;
  const openEnd = xml.indexOf('>', start);
  if (openEnd < 0) return undefined;
  const token = /<!--[\s\S]*?-->|<(\/?)([a-z]+)(?:\s[^>]*?)?(\/?)>|([^<]+)/g;
  token.lastIndex = openEnd + 1;
  const next = () => {
    for (let match = token.exec(xml); match; match = token.exec(xml)) {
      if (match[2]) return { close: match[1] === '/', name: match[2], empty: match[3] === '/' };
    }
    return undefined;
  };
  const readText = (tag: string) => {
    let text = '';
    for (let match = token.exec(xml); match; match = token.exec(xml)) {
      if (match[1] === '/' && match[2] === tag) return decodeXml(text);
      if (match[4]) text += match[4];
    }
    return decodeXml(text);
  };
  const readValue = (first = next()): unknown => {
    if (!first || first.close) return undefined;
    if (first.name === 'true') return true;
    if (first.name === 'false') return false;
    if (first.name === 'dict') {
      const record: Record<string, unknown> = {};
      if (first.empty) return record;
      for (let item = next(); item && !(item.close && item.name === 'dict'); item = next()) {
        if (item.name === 'key') record[readText('key')] = readValue();
      }
      return record;
    }
    if (first.name === 'array') {
      const list: unknown[] = [];
      if (first.empty) return list;
      for (let item = next(); item && !(item.close && item.name === 'array'); item = next()) {
        list.push(readValue(item));
      }
      return list;
    }
    if (first.empty) return '';
    return readText(first.name);
  };
  return readValue();
}

function backingDevice(entities: unknown): string | undefined {
  if (!Array.isArray(entities)) return undefined;
  const items = entities.filter((item): item is SystemEntity => typeof item === 'object' && item !== null);
  const whole = items.filter(item => typeof item['dev-entry'] === 'string' && /^\/dev\/disk\d+$/.test(item['dev-entry'].trim()));
  const partitionScheme = whole.find(item => typeof item['content-hint'] === 'string' && item['content-hint'].endsWith('_partition_scheme'));
  const physical = partitionScheme ?? whole.find(item => item['content-hint'] !== 'EF57347C-0000-11AA-AA11-00306543ECAC');
  const chosen = physical ?? whole[0];
  if (chosen) return (chosen['dev-entry'] as string).trim();
  for (const item of items) {
    if (typeof item['dev-entry'] !== 'string') continue;
    const match = /^(\/dev\/disk\d+)/.exec(item['dev-entry'].trim());
    if (match) return match[1];
  }
  return undefined;
}

function canonicalPath(path: string) {
  try {
    return realpathSync.native(path);
  } catch {
    return path;
  }
}

function isMounted(directory: string) {
  const entry = lstatSync(directory, { bigint: true, throwIfNoEntry: false });
  if (!entry) return false;
  const parent = lstatSync(dirname(directory), { bigint: true, throwIfNoEntry: false });
  return parent !== undefined && entry.dev !== parent.dev;
}

function attachedDeviceState(entry: MountedVolume): { known: true; device: string | undefined } | { known: false } {
  let parsed: unknown;
  try {
    parsed = parsePlist(run('/usr/bin/hdiutil', 'info', '-plist'));
  } catch {
    return { known: false };
  }
  const images = (parsed as { images?: unknown } | undefined)?.images;
  if (!Array.isArray(images)) return { known: false };
  const expectedImage = canonicalPath(entry.image);
  const expectedDir = canonicalPath(entry.directory);
  for (const image of images) {
    if (typeof image !== 'object' || image === null) continue;
    const record = image as { 'image-path'?: unknown; 'system-entities'?: unknown };
    const imagePath = typeof record['image-path'] === 'string' ? record['image-path'] : undefined;
    const entities = Array.isArray(record['system-entities']) ? record['system-entities'] : [];
    const matchesImage = imagePath !== undefined && (imagePath === expectedImage || canonicalPath(imagePath) === expectedImage);
    const matchesMount = entities.some(item => {
      if (typeof item !== 'object' || item === null) return false;
      const mountPoint = (item as SystemEntity)['mount-point'];
      return typeof mountPoint === 'string' && (mountPoint === expectedDir || canonicalPath(mountPoint) === expectedDir);
    });
    if (matchesImage || matchesMount) {
      return { known: true, device: backingDevice(entities) ?? entry.device };
    }
  }
  return { known: true, device: undefined };
}

function isDetached(entry: MountedVolume) {
  if (!mac) return !isMounted(entry.directory);
  const state = attachedDeviceState(entry);
  return state.known && !state.device && !isMounted(entry.directory);
}

function createImage(image: string) {
  if (mac) return run('/usr/bin/hdiutil', 'create', '-size', '64m', '-fs', 'APFS', '-volname', 'CindyDiskCheck', image);
  const fd = openSync(image, 'wx', 0o600);
  try { ftruncateSync(fd, 64 * 1024 * 1024); } finally { closeSync(fd); }
  run('mkfs.ext4', '-q', '-F', '-I', '256', '-E', `root_owner=${process.getuid!()}:${process.getgid!()}`, image);
}

function attach(image: string, directory: string): MountedVolume {
  if (!mac) {
    run('sudo', '-n', 'mount', '-o', 'loop', image, directory);
    return { image, directory };
  }
  const output = run('/usr/bin/hdiutil', 'attach', '-plist', '-nobrowse', '-noautoopen', '-mountpoint', directory, image);
  const parsed = parsePlist(output) as { 'system-entities'?: unknown } | undefined;
  const device = backingDevice(parsed?.['system-entities']);
  assert.ok(device, `hdiutil attach did not report a device for ${image}: ${output.trim()}`);
  return { image, directory, device };
}

async function detach(entry: MountedVolume, discard = false) {
  for (let left = 40; ; left--) {
    const live = discard && mac ? attachedDeviceState(entry) : { known: false as const };
    if (discard && (!mac ? !isMounted(entry.directory) : live.known && !live.device && !isMounted(entry.directory))) return;
    try {
      if (mac) {
        const target = (live.known ? live.device : undefined) ?? entry.device;
        assert.ok(target, `missing attached device for ${entry.image}`);
        if (discard && left < 40 && isMounted(entry.directory)) {
          spawnSync('/usr/bin/hdiutil', ['unmount', '-force', entry.directory], { stdio: 'ignore', timeout: 60_000 });
        }
        run('/usr/bin/hdiutil', 'detach', ...(discard ? ['-force'] : []), target);
      } else {
        run('sudo', '-n', 'umount', entry.directory);
      }
      return;
    } catch (error) {
      if (discard && isDetached(entry)) return;
      if (!left) throw error;
      // real-wait: the system can keep a real disk image busy for a moment before it lets go.
      await delay(500);
    }
  }
}

function imageDisk(t: TestContext, root: string) {
  assert.ok(disposable || requested === hostname(), 'refusing to mount disk images on a machine that was not named');
  const mounted = new Map<string, MountedVolume>();
  t.after(async () => {
    let failure: unknown;
    for (const entry of [...mounted.values()].reverse()) {
      try {
        await detach(entry, true);
      } catch (error) {
        failure ??= error;
      }
    }
    if (failure) throw failure;
    rmSync(root, { recursive: true, force: true });
  });
  const mount = (name: string) => {
    const directory = join(root, name);
    const image = directory + (mac ? '.dmg' : '.img');
    if (!lstatSync(image, { bigint: true, throwIfNoEntry: false })) createImage(image);
    mkdirSync(directory, { recursive: true });
    const entry = attach(image, directory);
    mounted.set(directory, entry);
    return directory;
  };
  const path = mount('profile');
  let spares = 0;
  return { path, async renumber() {
    const current = mounted.get(path);
    assert.ok(current, `missing mounted volume record for ${path}`);
    await detach(current);
    mounted.delete(path);
    mount('spare-' + ++spares);
    assert.equal(mount('profile'), path);
  } };
}

async function renumberedStats(t: TestContext, root: string) {
  let shift = 0;
  const moved = <T>(stat: T) => {
    const entry = stat as { dev: bigint | number } | undefined;
    if (entry) entry.dev = typeof entry.dev === 'bigint' ? entry.dev + BigInt(shift) : entry.dev + shift;
    return stat;
  };
  const handle = await fs.promises.open(root);
  const targets: Array<[object, string]> = [
    [fs, 'lstatSync'], [fs, 'statSync'], [fs, 'fstatSync'], [fs.promises, 'lstat'], [fs.promises, 'stat'],
    [Object.getPrototypeOf(handle), 'stat'],
  ];
  await handle.close();
  const originals = targets.map(([owner, name]) => [owner, name, Reflect.get(owner, name)] as const);
  for (const [owner, name, original] of originals) {
    Reflect.set(owner, name, function (this: unknown, ...args: unknown[]) {
      const result = Reflect.apply(original, this, args);
      return result instanceof Promise ? result.then(moved) : moved(result);
    });
  }
  syncBuiltinESMExports();
  t.after(() => {
    for (const [owner, name, original] of originals) Reflect.set(owner, name, original);
    syncBuiltinESMExports();
    rmSync(root, { recursive: true, force: true });
  });
  return { path: root, async renumber() { shift += 3; } };
}

async function disk(t: TestContext) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'disk-number-')));
  const closing: Array<() => Promise<void>> = [];
  t.after(async () => { for (const close of closing) await close(); });
  const volume = requested ? imageDisk(t, root) : await renumberedStats(t, root);
  return { path: volume.path, closing, async restart(files: string[]) {
    const read = () => files.map(file => lstatSync(file, { bigint: true }));
    const before = read();
    await volume.renumber();
    for (const [index, stat] of read().entries()) {
      assert.notEqual(stat.dev, before[index].dev);
      assert.deepEqual([stat.ino, stat.birthtimeNs], [before[index].ino, before[index].birthtimeNs]);
    }
  } };
}

async function fixture(t: TestContext) {
  const volume = await disk(t);
  const appData = join(volume.path, 'app-data');
  const paths = linuxCutoverPaths(appData, 'global');
  const registry = join(paths.source, '.dev-instances');
  const target = mac ? paths.source : paths.target;
  const receipt = mac ? join(paths.source, 'handover-reboot.sqlite') : join(paths.receipt, 'record.json');
  const drizzle = join(volume.path, 'drizzle');
  mkdirSync(appData, { mode: 0o700 });
  mkdirSync(registry, { recursive: true, mode: 0o700 });
  mkdirSync(drizzle);
  writeFileSync(join(drizzle, '0000_init.sql'), 'SELECT 1');
  writeFileSync(join(paths.source, 'settings.json'), '{"theme":"dark"}');
  const history = join(paths.source, 'cindy-local-v1.db');
  const db = new DatabaseSync(history);
  db.exec("CREATE TABLE migration_meta(key,value); INSERT INTO migration_meta VALUES('schema_version','0'); CREATE TABLE messages(text); INSERT INTO messages VALUES('ok')");
  db.close();
  prepareMigrationRuntimeManifest(history, drizzle, 0);
  new DatabaseSync(retiredWriterPath(paths.source, account.dataOwnerId)).close();
  const env = { CINDY_HOST_APP_DATA_DIR: appData, CINDY_HOST_REGION: 'global' };
  const previous = Object.keys(env).map(name => [name, process.env[name]] as const);
  Object.assign(process.env, env);
  t.after(() => {
    for (const [name, value] of previous) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });
  const { machine, boot } = await localWriterBoot();
  const exited = spawn(process.execPath, ['-e', ''], { stdio: 'ignore' });
  await once(exited, 'exit');
  const state = { boot, version: '1.2.3' };
  const context = () => ({
    packaged: true, managed: true, platform: process.platform, version: state.version, region: 'global' as const,
    appData, source: paths.source, boot: state.boot, machine,
  });
  const original = { profile: paths.source, owner: account.dataOwnerId, ownerGeneration: account.generation,
    deviceId: 'device-a', realm: 'global' as const, dbEpoch: 3 };
  await retireDesktopTransports(paths.source, () => account, () => true, async () => ({
    original, drained: true, disconnected: true, writerReleased: true, assertSurrendered() {},
  }), mac ? undefined : paths);

  async function open() {
    const startup = await captureCutoverStartup(target, true);
    if (!startup) throw new Error('missing Desktop receipt');
    if ('linux' in startup) {
      const startNs = BigInt(Date.now()) * 1_000_000n;
      return openLinuxCutover(paths, async () => ({ boot: state.boot, startNs }), startup.linux!.receipt);
    }
    const lock = new AbortController();
    const runtime = await openProductionCutover(target, {
      ...startup, boot: { machine, boot: state.boot }, quietSinceBoot: state.boot !== boot,
    }, async () => ({
      signal: lock.signal, assertCurrent() { lock.signal.throwIfAborted(); }, async release() { lock.abort(); },
    }), async () => new Map());
    return runtime!;
  }

  async function launchHost() {
    const runtime = await open();
    try {
      const occupancy = await admitHostProfile(target, drizzle, runtime.cutover);
      return { runtime, occupancy };
    } catch (error) {
      await runtime.release();
      throw error;
    }
  }

  async function serve(host: Awaited<ReturnType<typeof launchHost>>) {
    const { runtime, occupancy } = host;
    const lease = occupancy.admission!;
    lease.assertCurrent();
    runtime.bindPluginTaskRetirement(lease);
    capturePluginTaskWriter(lease, () => ({ dataOwnerId: account.dataOwnerId, ownerGeneration: 1 }))!();
    assert.ok('bindSharedTaskRetirement' in runtime);
    runtime.bindSharedTaskRetirement!(lease, () => ({ ...original, profile: target })).assertCurrent();
    const endpoint = { instanceId: randomUUID(), pid: process.pid + 43_001, baseUrl: 'http://127.0.0.1:43001' };
    const token = randomUUID();
    const scope = cutoverScope(target);
    writeFileSync(join(target, 'host-api-token'), token);
    const server = createServer((req, res) => {
      const nonce = String(req.headers['x-cindy-challenge']);
      if (!proofMatches(req.headers['x-cindy-proof'], cutoverProof(token, 'client', scope, endpoint, nonce))) res.writeHead(403).end();
      else res.writeHead(204, { 'x-cindy-proof': cutoverProof(token, 'host', scope, endpoint, nonce) }).end();
    });
    const socket = cutoverSocket(scope, endpoint.instanceId);
    server.listen(socket);
    await once(server, 'listening');
    writeFileSync(join(target, 'host-endpoint.json'), JSON.stringify(endpoint));
    let stopped: Promise<void> | undefined;
    const stop = () => stopped ??= (async () => {
      server.close();
      server.closeAllConnections();
      await once(server, 'close');
      rmSync(socket, { force: true });
      rmSync(join(target, 'host-endpoint.json'));
      try {
        if ('checkpoint' in runtime) {
          await runtime.checkpoint();
          await runtime.finishClean(() => occupancy.release());
        }
      } finally {
        occupancy.release();
        await runtime.release();
      }
    })();
    volume.closing.push(stop);
    return { pid: endpoint.pid, stop };
  }

  let running: Awaited<ReturnType<typeof serve>> | undefined;
  let refusal: unknown;
  const coordinate = (binding = managedBinding(context())) => runManagedCoordinator(context(), exited.pid!, binding, {
    async preflight() {
      try { await launchHost(); return 1; }
      catch (error) { return error instanceof AdmissionError && error.code === 'WRITER_RESTART_REQUIRED' ? 75 : 1; }
    },
    async start() {
      try { running = await serve(await launchHost()); }
      catch (error) { refusal = error; throw error; }
      return { pid: running.pid, exitCode: null, signalCode: null };
    },
  });
  const binding = managedBinding(context());
  assert.equal(await coordinate(), 'REBOOT');
  return {
    appData, paths, target, receipt, binding, context, coordinate, open, drizzle,
    running: () => running,
    refusal: () => inspect(refusal),
    async stop() { await running!.stop(); running = undefined; },
    async restart() {
      state.boot = process.platform + ':' + randomUUID();
      state.version = state.version === '1.2.3' ? '1.2.4' : '1.2.2';
      await volume.restart([paths.source, target, receipt]);
    },
    windowData: () => prepareAttachedClientDataDir({
      appDataDir: appData, profileDir: target, region: 'global', platform: process.platform, sameDirectoryCutover: true,
    }),
  };
}

test('a restart that gives the disk another number while Cindy changes version neither blocks the switch nor a Host that already took over', options, async t => {
  const f = await fixture(t);
  const preferences = mac ? join(f.windowData()!.root, 'Preferences') : undefined;
  if (preferences) writeFileSync(preferences, '{"signedIn":true}');
  for (const round of ['switch', 'after the switch']) {
    await f.restart();
    assert.equal(await managedRoute(f.context()), 'coordinate', round);
    assert.notEqual(managedBinding(f.context()), f.binding, round);
    assert.equal(managedBinding({ ...f.context(), version: '1.2.3' }), f.binding, round);
    const outcome = await f.coordinate();
    assert.equal(outcome, 'CLIENT', round + ': ' + f.refusal());
    assert.equal(await managedRoute(f.context()), 'attach', round);
    assert.equal(isHostProfileAdopted(f.target), true);
    if (preferences) {
      assert.equal(join(f.windowData()!.root, 'Preferences'), preferences);
      assert.equal(readFileSync(preferences, 'utf8'), '{"signedIn":true}');
    }
    await f.stop();
  }
});

for (const replaced of ['profile', mac ? 'receipt' : 'target'] as const) {
  test('a replaced ' + replaced + ' is still refused after the disk gets another number', options, async t => {
    const f = await fixture(t);
    await f.restart();
    const binding = managedBinding(f.context());
    const path = { profile: f.paths.source, target: f.target, receipt: f.receipt }[replaced];
    const original = join(f.appData, 'original');
    renameSync(path, original);
    cpSync(original, path, { recursive: true, preserveTimestamps: true });
    chmodSync(path, replaced === 'receipt' ? 0o600 : 0o700);
    assert.throws(() => managedBinding(f.context()));
    assert.equal(await f.coordinate(binding), 'VERIFY');
    assert.equal(f.running(), undefined);
    assert.equal(isHostProfileAdopted(f.target), false);
    await assert.rejects(captureCutoverStartup(f.target, true), { code: 'HANDOVER_UNVERIFIED' });
  });
}

test('an import cut short before the restart resumes after the disk gets another number', {
  ...options, skip: options.skip || (mac && 'macOS keeps using the same directory'),
}, async t => {
  const f = await fixture(t);
  await f.restart();
  const first = await f.open();
  try {
    await assert.rejects(admitHostProfile(f.target, f.drizzle, { ...first.cutover, async prepareProfile(target) {
      await first.cutover.prepareProfile!(target);
      throw Object.assign(new Error('interrupted after publication'), { code: 'ENOSPC' });
    } }), { code: 'HANDOVER_UNVERIFIED' });
  } finally { await first.release(); }
  const imported = lstatSync(join(f.target, 'settings.json'), { bigint: true }).ino;
  await f.restart();
  const outcome = await f.coordinate();
  assert.equal(outcome, 'CLIENT', f.refusal());
  assert.equal(lstatSync(join(f.target, 'settings.json'), { bigint: true }).ino, imported);
  await f.stop();
});

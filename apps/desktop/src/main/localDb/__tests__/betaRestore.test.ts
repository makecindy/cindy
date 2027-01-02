import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { BetaRestore } from '../betaRestore';
import { planBetaOwner, type BetaOwnerPlan } from '../betaPlan';
import { stageBetaDatabase } from '../betaStage';
import { configureMigrationRuntime } from '../migrationRuntime';
import { createMigrationRuntimeManifest } from '../migrationRunner';
import { ownerScopedPath } from '../../dataOwnerPath';
import { createNetworkRecoveryStore, NETWORK_RECOVERY_WAITS_FILENAME } from '../../maker-ipc/networkRecoveryStore';
import { createUsageLimitRecoveryStore, USAGE_LIMIT_WAITS_FILENAME } from '../../maker-ipc/usageLimitRecoveryStore';

vi.mock('../betaPlan', () => ({ planBetaOwner: vi.fn() }));
vi.mock('../betaStage', () => ({ stageBetaDatabase: vi.fn() }));
vi.mock('../../betaRecoveryAdmission', () => ({ assertBetaRecoveryAdmission: vi.fn() }));
vi.mock('../betaMaintenance', async importOriginal => ({
  ...await importOriginal<typeof import('../betaMaintenance')>(),
  assertNoBetaSlimming: vi.fn(),
  withBetaMaintenance: (_file: string, work: () => Promise<void>) => work(),
}));

const drizzleDir = path.resolve(__dirname, '../../../../drizzle');
const schema = createMigrationRuntimeManifest(drizzleDir).migrations.at(-1)!.seq;
const database = 'cindy-test.db';
const backup = database + '.bak.2026-12-01T10-00-00-000Z';
const version = '0.1.184';
const plan: BetaOwnerPlan = { database, backup, mode: 'backup', restoredAt: 1 };
const store = new BetaRestore({ seal: v => v, open: v => v });
let root: string;
let file: string;
let snapshot: string;
const arm = () => store.arm(root, version, schema, [plan]);
const run = () => store.apply(file, version, true);

beforeEach(() => {
  root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'beta-swap-')));
  file = path.join(root, database);
  snapshot = path.join(root, backup);
  fs.writeFileSync(file, 'latest messages');
  fs.writeFileSync(snapshot, 'earlier messages');
  configureMigrationRuntime({ drizzleDir, isPackaged: false });
  vi.mocked(planBetaOwner).mockReset().mockResolvedValue(plan);
  vi.mocked(stageBetaDatabase).mockReset().mockImplementation(async (target, source) => {
    fs.writeFileSync(target, source ? fs.readFileSync(source) : 'empty', { flag: 'wx' });
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(root, { recursive: true, force: true });
});

it('does nothing for an ordinary launch, current data or a cancelled install', async () => {
  await run();
  store.arm(root, version, schema, [{ database, mode: 'current', restoredAt: null }]);
  await run();
  arm()();
  await run();
  expect(planBetaOwner).not.toHaveBeenCalled();
  expect(fs.readdirSync(root).sort()).toEqual([database, backup]);
  expect(fs.readFileSync(file, 'utf8')).toBe('latest messages');
});

it('requires an exclusive lease and revalidates both the selected plan and the snapshot', async () => {
  arm();
  await expect(store.apply(file, version, false)).rejects.toThrow();
  vi.mocked(planBetaOwner).mockResolvedValueOnce({ database, mode: 'empty', restoredAt: null });
  await expect(run()).rejects.toThrow();
  fs.writeFileSync(snapshot, 'other');
  await expect(run()).rejects.toThrow();
  expect(stageBetaDatabase).not.toHaveBeenCalled();
  expect(fs.readFileSync(file, 'utf8')).toBe('latest messages');
});

it('never rolls back a newer or different application by accident', async () => {
  arm();
  await store.apply(file, '0.1.185', true);
  await run();
  expect(stageBetaDatabase).not.toHaveBeenCalled();
  expect(fs.readFileSync(file, 'utf8')).toBe('latest messages');
});

it('preserves both source files through a staging failure and retries once', async () => {
  arm();
  vi.mocked(stageBetaDatabase).mockImplementationOnce(async target => {
    fs.writeFileSync(target, 'partial');
    throw new Error('ENOSPC');
  });
  await expect(run()).rejects.toThrow('ENOSPC');
  expect(fs.readFileSync(file, 'utf8')).toBe('latest messages');
  expect(fs.readFileSync(snapshot, 'utf8')).toBe('earlier messages');
  await run();
  fs.appendFileSync(file, ' new stable data');
  await run();
  expect(fs.readFileSync(file, 'utf8')).toBe('earlier messages new stable data');
  expect(fs.readFileSync(store.history(file)!.saved, 'utf8')).toBe('latest messages');
  expect(store.history(file)?.prompt).toBe(true);
  store.dismiss(file);
  expect(store.history(file)?.prompt).toBe(false);
  store.discard(file);
  expect(store.history(file)).toBeUndefined();
  expect(fs.readdirSync(root).sort()).toEqual([database, backup]);
});

it('allows repeated recovery without overwriting any previous archive', async () => {
  arm();
  await run();
  const previous = store.history(file)!.saved;
  fs.writeFileSync(file, 'second beta');
  arm();
  await run();
  expect(fs.readFileSync(previous, 'utf8')).toBe('latest messages');
  expect(fs.readFileSync(store.history(file)!.saved, 'utf8')).toBe('second beta');
  store.discard(file);
  expect(store.history(file)?.saved).toBe(previous);
});

it('can apply an approved plan when a second owner signs in days later on a later stable patch', async () => {
  vi.spyOn(Date, 'now').mockReturnValueOnce(Date.now() - 3 * 86400_000);
  arm();
  await store.apply(file, '0.1.185', true, true);
  expect(fs.readFileSync(file, 'utf8')).toBe('earlier messages');
  expect(fs.readFileSync(store.history(file)!.saved, 'utf8')).toBe('latest messages');
});

it('retries an interrupted private staging transaction without touching live journals', async () => {
  arm();
  vi.mocked(stageBetaDatabase).mockImplementationOnce(async target => {
    fs.writeFileSync(target, 'partial');
    fs.writeFileSync(target + '-journal', 'unfinished');
    throw new Error('crash');
  });
  await expect(run()).rejects.toThrow('crash');
  await run();
  expect(fs.readFileSync(file, 'utf8')).toBe('earlier messages');
  expect(fs.readdirSync(root).filter(name => name.includes('.beta-stage-'))).toEqual([]);
});

it.each(['before', 'after'])('recovers an interruption %s the atomic database switch', async when => {
  arm();
  const rename = fs.renameSync;
  const fault = vi.spyOn(fs, 'renameSync').mockImplementation((src, dst) => {
    if (dst === file && when === 'before') throw new Error('simulated interruption');
    rename(src, dst);
    if (dst === file && when === 'after') throw new Error('simulated interruption');
  });
  await expect(run()).rejects.toThrow('simulated interruption');
  fault.mockRestore();
  if (when === 'after') fs.appendFileSync(file, ' retained');
  await run();
  expect(fs.readFileSync(file, 'utf8')).toBe('earlier messages' + (when === 'after' ? ' retained' : ''));
  expect(fs.readFileSync(store.history(file)!.saved, 'utf8')).toBe('latest messages');
  expect(fs.readFileSync(snapshot, 'utf8')).toBe('earlier messages');
});

it('refuses a hot journal or unexpected links without modifying either file', async () => {
  arm();
  fs.writeFileSync(file + '-journal', 'pending');
  await expect(run()).rejects.toThrow();
  expect(fs.readFileSync(file + '-journal', 'utf8')).toBe('pending');
  fs.unlinkSync(file + '-journal');
  fs.linkSync(file, file + '.other');
  await expect(run()).rejects.toThrow();
  expect(fs.readFileSync(file, 'utf8')).toBe('latest messages');
});

it('aborts all armed owners when a later owner cannot be protected', async () => {
  expect(() => store.arm(root, version, schema, [plan, { database: 'cindy-other.db', mode: 'empty', restoredAt: null }])).toThrow();
  await run();
  expect(stageBetaDatabase).not.toHaveBeenCalled();
  expect(fs.readdirSync(root).sort()).toEqual([database, backup]);
});

it('preserves a pending login for another account if the next install fails', async () => {
  arm();
  const cancel = store.arm(root, '0.1.185', schema, [plan]);
  cancel();
  await run();
  expect(fs.readFileSync(store.history(file)!.saved, 'utf8')).toBe('latest messages');
});

it('refuses to commit on a volume without room or support for a safe archive', () => {
  const space = vi.spyOn(fs, 'statfsSync').mockReturnValueOnce({ bsize: 4096n, bavail: 0n } as fs.BigIntStatsFs);
  expect(arm).toThrow();
  space.mockRestore();
  vi.spyOn(fs, 'linkSync').mockImplementationOnce(() => { throw new Error('unsupported'); });
  expect(arm).toThrow('unsupported');
  expect(fs.readdirSync(root).sort()).toEqual([database, backup]);
  expect(fs.readFileSync(file, 'utf8')).toBe('latest messages');
  expect(fs.readFileSync(snapshot, 'utf8')).toBe('earlier messages');
});

it('does not substitute an empty database without the explicit empty plan', async () => {
  const empty = { database, mode: 'empty' as const, restoredAt: null };
  store.arm(root, version, schema, [empty]);
  vi.mocked(planBetaOwner).mockResolvedValueOnce(empty);
  await run();
  expect(fs.readFileSync(file, 'utf8')).toBe('empty');
  expect(fs.readFileSync(store.history(file)!.saved, 'utf8')).toBe('latest messages');
  expect(store.history(file)?.restoredAt).toBeNull();
});

function savedWaits() {
  const dir = ownerScopedPath(root, 'test');
  const network = path.join(dir, NETWORK_RECOVERY_WAITS_FILENAME);
  const quota = path.join(dir, USAGE_LIMIT_WAITS_FILENAME);
  const other = ownerScopedPath(root, 'another', NETWORK_RECOVERY_WAITS_FILENAME);
  const record = JSON.stringify({ waits: { first: {
    sessionId: 'first', id: 'wait-id', kind: 'active-turn', error: 'offline', reason: 'network',
    firstFailedAt: 10, savedAt: 20, expiresAt: 100, resumeAt: 100, attempts: 0, onlineAttempts: 0, route: 'route',
    item: { clientId: 'question', text: 'question', persistedContent: 'question',
      chatMessage: { role: 'user', content: 'question' }, createOpts: { agentKind: 'codex' } },
  } } });
  fs.mkdirSync(dir, { recursive: true });
  fs.mkdirSync(path.dirname(other), { recursive: true });
  for (const target of [network, quota, other]) fs.writeFileSync(target, record);
  const options = { scopeKey: () => 'owner', log: { info: vi.fn(), warn: vi.fn() } };
  const networks = createNetworkRecoveryStore({ ...options, filePath: () => network });
  const quotas = createUsageLimitRecoveryStore({ ...options, filePath: () => quota });
  expect(networks.readAll()).toHaveLength(1);
  expect(quotas.readAll()).toHaveLength(1);
  return { dir, network, quota, other, record, networks, quotas };
}

it('leaves network and quota waits in place after cancellation or when the database is compatible', async () => {
  const { network, quota, record } = savedWaits();
  arm()();
  await run();
  arm();
  vi.mocked(planBetaOwner).mockResolvedValueOnce({ mode: 'current', database, restoredAt: null });
  await run();
  expect(fs.readFileSync(network, 'utf8')).toBe(record);
  expect(fs.readFileSync(quota, 'utf8')).toBe(record);
});

it('archives only the affected owner’s network and quota waits, including after a partial switch', async () => {
  const { dir, network, other, record, networks, quotas } = savedWaits();
  arm();
  const rename = fs.renameSync;
  const fault = vi.spyOn(fs, 'renameSync').mockImplementation((source, destination) => {
    if (path.basename(String(source)) === USAGE_LIMIT_WAITS_FILENAME) throw new Error('interrupted');
    rename(source, destination);
  });
  await expect(run()).rejects.toThrow('interrupted');
  expect(store.history(file)).toBeUndefined();
  fault.mockRestore();
  await run();
  expect(stageBetaDatabase).toHaveBeenCalledTimes(1);
  expect(networks.readAll()).toEqual([]);
  expect(quotas.readAll()).toEqual([]);
  expect(fs.readFileSync(other, 'utf8')).toBe(record);
  const files = fs.readdirSync(dir);
  expect(files).toHaveLength(2);
  for (const name of files) {
    expect(name).toContain('.beta-archive-');
    expect(fs.readFileSync(path.join(dir, name), 'utf8')).toBe(record);
  }
  fs.writeFileSync(network, 'new stable wait', { flag: 'wx' });
  await run();
  store.discard(file);
  expect(fs.readFileSync(network, 'utf8')).toBe('new stable wait');
  expect(fs.readdirSync(dir)).toEqual([NETWORK_RECOVERY_WAITS_FILENAME]);
});

it('rejects linked retry files before swapping the database', async () => {
  const { network, quota, record } = savedWaits();
  fs.linkSync(network, path.join(root, 'linked'));
  arm();
  await expect(run()).rejects.toThrow();
  expect(fs.readFileSync(file, 'utf8')).toBe('latest messages');
  expect(fs.readFileSync(network, 'utf8')).toBe(record);
  expect(fs.readFileSync(quota, 'utf8')).toBe(record);
});

function installDevRenumbering(targetRoot: string) {
  const realDev = fs.lstatSync(targetRoot, { bigint: true }).dev;
  let shift = 0n;
  const translatePath = (value: unknown): unknown => {
    if (shift === 0n || process.platform !== 'darwin') return value;
    const shiftedPrefix = `/.vol/${realDev + shift}/`;
    const realPrefix = `/.vol/${realDev}/`;
    if (typeof value === 'string' && value.startsWith(shiftedPrefix)) {
      return realPrefix + value.slice(shiftedPrefix.length);
    }
    if (Buffer.isBuffer(value)) {
      const text = value.toString('utf8');
      if (text.startsWith(shiftedPrefix)) {
        return Buffer.from(realPrefix + text.slice(shiftedPrefix.length), 'utf8');
      }
    }
    return value;
  };
  const rewriteStat = <T>(stat: T): T => {
    if (shift === 0n || !stat || typeof stat !== 'object' || !('dev' in stat)) return stat;
    const entry = stat as { dev: bigint | number };
    if (BigInt(entry.dev) !== realDev) return stat;
    entry.dev = typeof entry.dev === 'bigint' ? realDev + shift : Number(realDev + shift);
    return stat;
  };
  const originals: Array<[object, string, unknown]> = [];
  const patch = (owner: object, name: string, wrap: (orig: (...args: unknown[]) => unknown) => (...args: unknown[]) => unknown) => {
    const orig = Reflect.get(owner, name) as (...args: unknown[]) => unknown;
    originals.push([owner, name, orig]);
    Reflect.set(owner, name, wrap(orig));
  };
  for (const name of ['lstatSync', 'statSync'] as const) {
    patch(fs, name, orig => function (this: unknown, ...args: unknown[]) {
      if (args.length > 0) args[0] = translatePath(args[0]);
      return rewriteStat(Reflect.apply(orig, this, args));
    });
  }
  patch(fs, 'fstatSync', orig => function (this: unknown, ...args: unknown[]) {
    return rewriteStat(Reflect.apply(orig, this, args));
  });
  const origRealpath = fs.realpathSync;
  const origRealpathNative = fs.realpathSync.native;
  originals.push([fs, 'realpathSync', origRealpath]);
  Reflect.set(fs, 'realpathSync', Object.assign(
    function (this: unknown, ...args: unknown[]) {
      if (args.length > 0) args[0] = translatePath(args[0]);
      return Reflect.apply(origRealpath, this, args);
    },
    {
      native(this: unknown, ...args: unknown[]) {
        if (args.length > 0) args[0] = translatePath(args[0]);
        return Reflect.apply(origRealpathNative, this, args);
      },
    },
  ));
  for (const name of [
    'openSync', 'mkdirSync', 'readdirSync', 'unlinkSync', 'rmSync',
    'renameSync', 'linkSync', 'writeFileSync', 'readFileSync',
  ] as const) {
    patch(fs, name, orig => function (this: unknown, ...args: unknown[]) {
      if (args.length > 0) args[0] = translatePath(args[0]);
      if ((name === 'renameSync' || name === 'linkSync') && args.length > 1) args[1] = translatePath(args[1]);
      return Reflect.apply(orig, this, args);
    });
  }
  syncBuiltinESMExports();
  return {
    restore() {
      for (const [owner, name, orig] of originals.reverse()) Reflect.set(owner, name, orig);
      syncBuiltinESMExports();
    },
    bump(files: readonly string[]) {
      const before = files.map(target => fs.lstatSync(target, { bigint: true }));
      shift += 3n;
      for (const [index, target] of files.entries()) {
        const after = fs.lstatSync(target, { bigint: true });
        expect(after.dev).not.toBe(before[index]!.dev);
        expect([after.ino, after.birthtimeNs]).toEqual([before[index]!.ino, before[index]!.birthtimeNs]);
      }
    },
  };
}

it.skipIf(process.platform === 'win32')('applies armed recovery, re-arms, and manages history across repeated reboot st_dev changes', async () => {
  const { dir, network, quota, record } = savedWaits();
  arm();
  const dev = installDevRenumbering(root);
  try {
    dev.bump([file, snapshot, network, quota]);
    const cancel = store.arm(root, '0.1.185', schema, [plan]);
    cancel();
    dev.bump([file, snapshot, network, quota]);
    await run();
    expect(fs.readFileSync(file, 'utf8')).toBe('earlier messages');
    const saved = store.history(file)!.saved;
    expect(fs.readFileSync(saved, 'utf8')).toBe('latest messages');

    dev.bump([file, saved]);
    expect(store.history(file)?.prompt).toBe(true);
    store.dismiss(file);
    expect(store.history(file)?.prompt).toBe(false);

    dev.bump([file, saved]);
    store.discard(file);
    expect(store.history(file)).toBeUndefined();
    expect(fs.readdirSync(dir)).toEqual([]);
    expect(fs.readFileSync(snapshot, 'utf8')).toBe('earlier messages');
    expect(record.length).toBeGreaterThan(0);
  } finally {
    dev.restore();
  }
});

it.skipIf(process.platform === 'win32').each(['before', 'after'] as const)('recovers interruption %s atomic switch across reboot st_dev change', async when => {
  const { dir, network, record } = savedWaits();
  arm();
  const rename = fs.renameSync;
  const fault = vi.spyOn(fs, 'renameSync').mockImplementation((src, dst) => {
    if (dst === file && when === 'before') throw new Error('simulated interruption');
    rename(src, dst);
    if (dst === file && when === 'after') throw new Error('simulated interruption');
  });
  await expect(run()).rejects.toThrow('simulated interruption');
  fault.mockRestore();
  if (when === 'after') fs.appendFileSync(file, ' retained');

  const dev = installDevRenumbering(root);
  try {
    dev.bump([file, snapshot, network]);
    await run();
    expect(fs.readFileSync(file, 'utf8')).toBe('earlier messages' + (when === 'after' ? ' retained' : ''));
    const saved = store.history(file)!.saved;
    expect(fs.readFileSync(saved, 'utf8')).toBe('latest messages');
    const archivedFiles = fs.readdirSync(dir);
    expect(archivedFiles).toHaveLength(2);
    for (const name of archivedFiles) expect(fs.readFileSync(path.join(dir, name), 'utf8')).toBe(record);
  } finally {
    dev.restore();
  }
});

it.skipIf(process.platform === 'win32')('still rejects replaced files after reboot and same-run st_dev drift during apply', async () => {
  const dev = installDevRenumbering(root);
  try {
    arm();
    dev.bump([file, snapshot]);
    vi.mocked(stageBetaDatabase).mockImplementationOnce(async (target, source) => {
      fs.writeFileSync(target, source ? fs.readFileSync(source) : 'empty', { flag: 'wx' });
      dev.bump([file, snapshot]);
    });
    await expect(run()).rejects.toThrow('BETA_RECOVERY_UNVERIFIED');
    expect(fs.readFileSync(file, 'utf8')).toBe('latest messages');

    fs.renameSync(file, `${file}.orig`);
    fs.writeFileSync(file, 'replaced-db');
    await expect(run()).rejects.toThrow('BETA_RECOVERY_UNVERIFIED');
    fs.unlinkSync(file);
    fs.renameSync(`${file}.orig`, file);

    fs.renameSync(snapshot, `${snapshot}.orig`);
    fs.writeFileSync(snapshot, 'earlier messages');
    await expect(run()).rejects.toThrow('BETA_RECOVERY_UNVERIFIED');
    fs.unlinkSync(snapshot);
    fs.renameSync(`${snapshot}.orig`, snapshot);

    await run();
    const saved = store.history(file)!.saved;
    dev.bump([file, saved]);
    fs.renameSync(saved, `${saved}.orig`);
    fs.writeFileSync(saved, 'latest messages');
    expect(() => store.history(file)).toThrow('BETA_RECOVERY_UNVERIFIED');
    expect(() => store.discard(file)).toThrow('BETA_RECOVERY_UNVERIFIED');
  } finally {
    dev.restore();
  }
});

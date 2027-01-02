import assert from 'node:assert/strict';
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { AdmissionError } from '@cindy/maker-core/handover-gate';
import { DeviceLinkOwnershipArbiter, createSqliteExclusiveFileLock } from '../../../desktop/src/main/device-link/ownership.js';
import { createSharedTaskRetirement } from '../../../desktop/src/main/device-link/sharedTaskClientHandoff.js';
import { retireDesktopTransports } from '../../../desktop/src/main/host-cutover-launch.js';
import { linuxCutoverPaths, readLinuxCutover } from '../../../desktop/src/main/linuxCutoverBinding.js';
import { readSchemaMigrationBootIdentity } from '../../../desktop/src/main/localDb/schemaMigrationBootIdentity.js';
import { recoveryStage } from '../../../desktop/src/main/profileHandoverRecovery.js';
import {
  retiredWriterPath, sharedRetirementBinder, withSharedRetirement,
} from '../../../desktop/src/main/sharedTaskRetirementProofCore.js';
import { captureCutoverStartup, openProductionCutover } from './production-cutover.js';
import { bootNamed } from '../test-support/boot-identity.js';
import { admitHostProfile } from './handover-admission.js';
import { openLinuxCutover } from './linux-production-cutover.js';

const linux = process.platform === 'linux';
const account = { dataOwnerId: 'alice', generation: 7 };
const identity = (profile: string) => ({ profile, owner: 'alice', deviceId: 'device-a', realm: 'global' as const,
  ownerGeneration: 7, dbEpoch: 3 });

async function publish(root: string, legacy: boolean) {
  const paths = linuxCutoverPaths(root, 'global');
  const profile = paths.source;
  const lock = createSqliteExclusiveFileLock(retiredWriterPath(profile, 'alice'), file => new Database(file));
  let active = false;
  const arbiter = new DeviceLinkOwnershipArbiter({
    getLock: () => lock, onAcquire() { active = true; }, onDemote() { active = false; },
  });
  arbiter.start();
  let stopped = false;
  let closed = false;
  const client = createSharedTaskRetirement(arbiter, {
    identity: () => identity(profile),
    assertCurrent() { assert.ok(active && lock.isHeld()); },
    captureRuntime: () => ({
      async stopAndDrain() { assert.ok(active); stopped = true; },
      assertStopped() { assert.ok(stopped); },
    }),
    async disconnect(check) { check(); closed = true; },
    disconnected: () => closed,
  });
  const destination = linux ? paths.receipt : join(profile, 'handover-reboot.sqlite');
  const events: string[] = [];
  for (const method of ['linkSync', 'renameSync'] as const) {
    const original = fs[method];
    fs[method] = (from, to) => {
      if (String(to) === destination) events.push(method);
      original(from, to);
    };
  }
  syncBuiltinESMExports();
  const retiring = retireDesktopTransports(profile, () => account, () => active, async () => {
    const result = await client.retire(() => assert.ok(active), async () => { assert.ok(lock.isHeld()); });
    if (process.argv[4] === 'stale') {
      let checked = false;
      return { ...result, assertSurrendered() {
        result.assertSurrendered();
        if (checked) throw Error('stale at publish');
        checked = true;
      } };
    }
    if (!legacy) return result;
  }, linux ? paths : undefined);
  if (process.argv[4] === 'stale') {
    await assert.rejects(retiring);
    assert.deepEqual(events, []);
    assert.equal(fs.existsSync(destination), false);
    return;
  }
  await retiring;
  assert.deepEqual(events, [linux ? 'renameSync' : 'linkSync']);
  assert.ok(closed && !lock.isHeld());
}

function fixture(t: TestContext, legacy: boolean | 'stale' = false) {
  const root = fs.realpathSync.native(fs.mkdtempSync(join(tmpdir(), 's403-')));
  const paths = linuxCutoverPaths(root, 'global');
  const registry = join(paths.source, '.dev-instances');
  const profile = linux ? paths.target : paths.source;
  const previous = process.env.CINDY_HOST_APP_DATA_DIR;
  process.env.CINDY_HOST_APP_DATA_DIR = root;
  fs.mkdirSync(registry, { recursive: true, mode: 0o700 });
  t.after(() => {
    if (previous === undefined) delete process.env.CINDY_HOST_APP_DATA_DIR;
    else process.env.CINDY_HOST_APP_DATA_DIR = previous;
    fs.chmodSync(registry, 0o700);
    fs.rmSync(root, { recursive: true, force: true });
  });
  fs.writeFileSync(join(paths.source, 'settings.json'), '{"fixture":1}');
  execFileSync(process.execPath, ['--import', 'tsx', fileURLToPath(import.meta.url), 'publish', root, legacy === 'stale' ? 'stale' : legacy ? 'old' : 'new'],
    { timeout: 20000, stdio: ['ignore', 'pipe', 'pipe'] });
  const target = { ...identity(profile), ownerGeneration: 1, dbEpoch: 12 };
  return { paths, registry, profile, target };
}

async function open(f: ReturnType<typeof fixture>) {
  if (linux) {
    const startNs = fs.lstatSync(f.registry, { bigint: true }).mtimeNs + 1n;
    const prior = readLinuxCutover(f.paths);
    await assert.rejects(openLinuxCutover(f.paths, async () => ({ startNs, boot: prior.boot })), { code: 'WRITER_RESTART_REQUIRED' });
    return openLinuxCutover(f.paths, async () => ({ startNs, boot: 'linux:next' }));
  }
  const first = await captureCutoverStartup(f.profile, true);
  assert.ok(first && !('linux' in first));
  const barrier = async () => {
    const life = new AbortController();
    return { signal: life.signal, assertCurrent() { life.signal.throwIfAborted(); }, async release() { life.abort(); } };
  };
  const boot = async (snapshot: typeof first) => {
    const runtime = await openProductionCutover(f.profile, snapshot, barrier, async () => new Map());
    assert.ok(runtime && 'bindSharedTaskRetirement' in runtime);
    return runtime;
  };
  const initial = await boot(first);
  try { await assert.rejects(admitHostProfile(f.profile, f.profile, initial.cutover), { code: 'WRITER_RESTART_REQUIRED' }); }
  finally { await initial.release(); }
  return boot({ ...first, boot: { ...first.boot, boot: bootNamed('next-boot') }, quietSinceBoot: true });
}

function readReceipt(paths: ReturnType<typeof linuxCutoverPaths>) {
  if (linux) return readLinuxCutover(paths);
  const db = new DatabaseSync(join(paths.source, 'handover-reboot.sqlite'), { readOnly: true });
  try {
    const rows = db.prepare('SELECT * FROM transport_close').all();
    assert.equal(rows.length, 1);
    const r = rows[0];
    return { owner: String(r.owner), boot: String(r.boot), generation: Number(r.generation), id: String(r.id), shared: r.shared };
  } finally { db.close(); }
}

function contend(profile: string) {
  const db = new Database(retiredWriterPath(profile, 'alice'), { timeout: 0, fileMustExist: true });
  try { db.exec('BEGIN EXCLUSIVE'); } finally { db.close(); }
}

if (process.argv[2] === 'publish') {
  await publish(process.argv[3], process.argv[4] === 'old');
} else {
  const unsupported = !['darwin', 'linux'].includes(process.platform) || process.getuid?.() === 0;
  test('loss of the original binding at final publication leaves no receipt', { skip: unsupported }, t => {
    fixture(t, 'stale');
  });

  for (const legacy of [true, false]) {
    test('cold adoption publishes exactly once and binds only a verified retirement: ' + (legacy ? 'legacy' : 'v1'),
      { skip: unsupported, timeout: 30000 }, async t => {
        const f = fixture(t, legacy);
        const receipt = readReceipt(f.paths);
        assert.equal(receipt.owner, 'alice');
        assert.equal(receipt.generation, 7);
        if (legacy) assert.equal(receipt.shared, undefined);
        else assert.equal(JSON.parse(String(receipt.shared)).version, 1);
        const runtime = await open(f);
        let held = false;
        try {
          const occupancy = await admitHostProfile(f.profile, f.profile, runtime.cutover, () => held);
          try {
            const lease = occupancy.admission!;
            lease.assertCurrent();
            assert.equal(fs.readFileSync(join(f.profile, 'settings.json'), 'utf8'), '{"fixture":1}');
            const bind = runtime.bindSharedTaskRetirement;
            if (legacy) {
              assert.equal(bind, undefined);
              return;
            }
            assert.ok(bind);
            const current = () => f.target;
            if (linux) {
              const file = join(f.profile, '.host-profile-import');
              const text = fs.readFileSync(file, 'utf8');
              const manifest = JSON.parse(text);
              for (const key of ['source', 'target']) {
                fs.writeFileSync(file, JSON.stringify({ ...manifest, [key]: 'different' }));
                assert.throws(() => bind(lease, current));
              }
              fs.writeFileSync(file, text);
            }
            for (const changed of [{ owner: 'bob' }, { deviceId: 'another' }, { realm: 'cn' as const }, { profile: f.registry }])
              assert.throws(() => bind(lease, () => ({ ...current(), ...changed })));
            held = true;
            assert.throws(() => bind(lease, current));
            held = false;
            const proof = bind(lease, current);
            assert.ok(Object.isFrozen(proof) && Object.isFrozen(proof.original) && Object.isFrozen(proof.target));
            assert.deepEqual(proof.original, identity(f.paths.source));
            assert.deepEqual(proof.target, f.target);
            assert.throws(() => bind(lease, current));
            held = true;
            assert.throws(proof.assertCurrent);
            proof.assertDeliveryCurrent();
            held = false;
            if (linux) assert.throws(() => contend(f.paths.source), { code: 'SQLITE_BUSY' });
            contend(f.profile);
            for (const key of ['ownerGeneration', 'dbEpoch'] as const) {
              f.target[key]++;
              assert.throws(proof.assertDeliveryCurrent);
              f.target[key]--;
            }
            f.target.deviceId = 'changed';
            assert.throws(proof.assertDeliveryCurrent);
            f.target.deviceId = 'device-a';
            proof.assertCurrent();
            const lock = retiredWriterPath(f.profile, 'alice');
            fs.renameSync(lock, lock + '.saved');
            fs.copyFileSync(lock + '.saved', lock);
            assert.throws(proof.assertDeliveryCurrent);
            fs.renameSync(lock + '.saved', lock);
            proof.assertCurrent();
            if (linux) {
              const file = join(f.paths.receipt, 'record.json');
              const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
              fs.writeFileSync(file, JSON.stringify({ ...raw, shared: undefined }));
              assert.throws(proof.assertCurrent);
            } else {
              const file = new DatabaseSync(join(f.profile, 'handover-reboot.sqlite'));
              try {
                file.exec('UPDATE transport_close SET shared=NULL');
                assert.throws(proof.assertCurrent);
                file.prepare('UPDATE transport_close SET shared=?').run(String(receipt.shared));
              } finally { file.close(); }
              proof.assertCurrent();
            }
            occupancy.release();
            assert.throws(proof.assertDeliveryCurrent);
          } finally { occupancy.release(); }
        } finally { await runtime.release(); }
        contend(f.paths.source);
      });
  }

  test('a live source writer prevents adoption even when the transfer carries a valid receipt',
    { skip: unsupported, timeout: 30000 }, async t => {
      const f = fixture(t);
      const runtime = await open(f);
      try {
        const occupancy = await admitHostProfile(f.profile, f.profile, runtime.cutover);
        const writer = new Database(retiredWriterPath(f.paths.source, 'alice'), { fileMustExist: true, timeout: 0 });
        try {
          writer.exec('BEGIN EXCLUSIVE');
          if (linux) contend(f.paths.target);
          assert.ok(runtime.bindSharedTaskRetirement);
          assert.throws(() => runtime.bindSharedTaskRetirement!(occupancy.admission!, () => f.target), { code: 'SQLITE_BUSY' });
        } finally { writer.close(); occupancy.release(); }
      } finally { await runtime.release(); }
    });

  test('the receipt is bound to the original exit, profile pair, device, version and epochs',
    { skip: unsupported }, async t => {
      const f = fixture(t);
      const receipt = readReceipt(f.paths);
      const runtime = await open(f);
      try {
        const occupancy = await admitHostProfile(f.profile, f.profile, runtime.cutover);
        try {
          const lease = occupancy.admission!;
          const value = JSON.parse(String(receipt.shared));
          let claims = 0;
          const attempt = (r: typeof receipt, source = f.paths.source, target = f.profile) =>
            sharedRetirementBinder(source, target, r, runtime.cutover.assertCurrent, () => { claims++; })!(lease, () => f.target);
          for (const field of ['version', 'owner', 'deviceId', 'ownerGeneration', 'dbEpoch', 'realm', 'boot',
            'source', 'target', 'lock', 'writerReleased', 'drained', 'disconnected']) {
            const shared = JSON.stringify({ ...value, [field]: field === 'version' ? 2 : null });
            assert.throws(() => attempt({ ...receipt, shared }), field);
          }
          for (const change of [{ boot: 'foreign' }, { owner: 'bob' }, { generation: 8 }, { id: 'old-receipt' }])
            assert.throws(() => attempt({ ...receipt, ...change }));
          const copy = join(f.registry, '..', 'other-profile');
          fs.mkdirSync(copy);
          fs.copyFileSync(retiredWriterPath(f.paths.source, 'alice'), retiredWriterPath(copy, 'alice'));
          assert.throws(() => attempt(receipt, copy));
          assert.throws(() => attempt(receipt, f.paths.source, copy));
          assert.equal(claims, 0);
          if (linux) {
            const verified = runtime.bindSharedTaskRetirement!(lease, () => f.target);
            fs.chmodSync(f.registry, 0o700);
            assert.throws(verified.assertCurrent);
          }
          const stale = { original: identity(f.paths.source), drained: true, disconnected: true, writerReleased: true,
            assertSurrendered() { throw Error('binding changed'); } } as const;
          assert.throws(() => withSharedRetirement(f.paths.source, f.profile, receipt, stale), /binding changed/);
          const current = { ...stale, assertSurrendered() { lease.assertCurrent(); } };
          for (const field of ['drained', 'disconnected', 'writerReleased'])
            assert.throws(() => withSharedRetirement(f.paths.source, f.profile, receipt, { ...current, [field]: false }));
        } finally { occupancy.release(); }
      } finally { await runtime.release(); }
    });

  test('retireDesktopTransports snapshots mutable owner state before closing transports',
    { skip: unsupported }, async t => {
      const root = fs.realpathSync.native(fs.mkdtempSync(join(tmpdir(), 's403-retire-')));
      t.after(() => fs.rmSync(root, { recursive: true, force: true }));
      const boot = await readSchemaMigrationBootIdentity();
      assert.ok(boot);
      for (const mutate of [
        (state: { dataOwnerId: string | null; generation: number }) => { state.dataOwnerId = 'bob'; },
        (state: { dataOwnerId: string | null; generation: number }) => { state.generation++; },
      ]) {
        const state = { dataOwnerId: 'alice' as string | null, generation: 7 };
        let closes = 0;
        await assert.rejects(
          retireDesktopTransports(root, () => state, () => true, async () => { closes++; mutate(state); }),
          error => error instanceof AdmissionError && error.code === 'HANDOVER_UNVERIFIED',
        );
        assert.equal(closes, 1);
        assert.deepEqual(fs.readdirSync(root), []);
      }
    });

  test('retireDesktopTransports rejects a POSIX path before closing managed Windows transports',
    { skip: unsupported }, async t => {
      const root = fs.realpathSync.native(fs.mkdtempSync(join(tmpdir(), 'retire-posix-')));
      t.after(() => fs.rmSync(root, { recursive: true, force: true }));
      assert.ok(await readSchemaMigrationBootIdentity());
      const originalPlatform = process.platform;
      Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
      try {
        let ownerReads = 0;
        let closes = 0;
        await assert.rejects(
          retireDesktopTransports(root, () => { ownerReads++; return account; }, () => true, async () => { closes++; }, undefined, true),
          error => error instanceof AdmissionError && error.code === 'HANDOVER_UNVERIFIED' && recoveryStage(error) === undefined,
        );
        assert.equal(ownerReads, 1);
        assert.equal(closes, 0);
        assert.deepEqual(fs.readdirSync(root), []);
      } finally {
        Object.defineProperty(process, 'platform', { value: originalPlatform, configurable: true });
      }
    });

  test('retireDesktopTransports refuses non-empty proof after closing transports on managed Windows',
    { skip: process.platform !== 'win32' }, async t => {
      const root = fs.realpathSync.native(fs.mkdtempSync(join(tmpdir(), 'retire-windows-')));
      t.after(() => fs.rmSync(root, { recursive: true, force: true }));
      const proof = {
        original: identity(root), drained: true, disconnected: true, writerReleased: true,
        assertSurrendered() {},
      } as const;
      let ownerReads = 0;
      let closes = 0;
      const retire = (result: typeof proof | undefined) => retireDesktopTransports(
        root,
        () => { ownerReads++; return account; },
        () => true,
        async () => { closes++; return result; },
        undefined,
        true,
      );
      await assert.rejects(
        retire(proof),
        error => error instanceof AdmissionError && error.code === 'HANDOVER_UNVERIFIED' && recoveryStage(error) === undefined,
      );
      assert.equal(closes, 1);
      assert.equal(ownerReads, 2);
      assert.deepEqual(fs.readdirSync(root), []);

      await retire(undefined);
      assert.equal(closes, 2);
      assert.deepEqual(fs.readdirSync(root), ['handover-reboot.sqlite']);
    });
}

import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import {
  acquireHostAdmission,
  AdmissionError,
  WRITER_ADMISSION_LEDGER_FILE,
} from '@cindy/maker-core/handover-gate';
import {
  cutoverScope,
  publishWindowsTransportClose,
  retirementFileIdentity,
} from '../../../desktop/src/main/host-cutover-launch.js';
import {
  linuxCutoverPaths,
  linuxDesktopTarget,
  publishLinuxRetirement,
  readLinuxCutover,
} from '../../../desktop/src/main/linuxCutoverBinding.js';
import { readSchemaMigrationBootIdentity } from '../../../desktop/src/main/localDb/schemaMigrationBootIdentity.js';
import { managedRoute } from '../../../desktop/src/main/profileHandoverLauncher.js';
import { recoveryStage } from '../../../desktop/src/main/profileHandoverRecovery.js';
import { sharedProfileFingerprint } from './retirement-coordinator.js';

function createTempProfile(t: test.TestContext, platform: 'darwin' | 'win32' | 'linux') {
  const appData = realpathSync.native(mkdtempSync(join(tmpdir(), 'cutover-custom-ver-')));
  const region = platform === 'linux' ? 'cn' : 'global';
  const paths = linuxCutoverPaths(appData, region);
  const { source } = paths;
  const registry = join(source, '.dev-instances');
  mkdirSync(registry, { recursive: true, mode: 0o700 });
  t.after(() => {
    if (platform === 'linux') {
      try { chmodSync(registry, 0o700); } catch {}
    }
    rmSync(appData, { recursive: true, force: true });
  });
  return {
    appData,
    paths,
    source,
    target: platform === 'linux' ? paths.target : source,
    receiptFile: join(source, 'handover-reboot.sqlite'),
    input: { platform: platform as NodeJS.Platform, version: '1.2.3', region, appData, source } as const,
  };
}

function writeDarwinReceipt(source: string, boot: string) {
  const file = join(source, 'handover-reboot.sqlite');
  const id = randomBytes(24).toString('hex');
  writeFileSync(file, '', { mode: 0o600 });
  const db = new DatabaseSync(file);
  try {
    db.exec('PRAGMA journal_mode=PERSIST; CREATE TABLE transport_close(id TEXT PRIMARY KEY, boot TEXT, scope TEXT, identity TEXT, owner TEXT, generation INTEGER)');
    db.prepare('INSERT INTO transport_close VALUES(?,?,?,?,?,?)').run(
      id, boot, cutoverScope(source), retirementFileIdentity(file, 1n, false), 'test-owner', 1,
    );
    db.exec('CREATE TABLE IF NOT EXISTS clean_exit(id INTEGER PRIMARY KEY CHECK(id=1), boot TEXT, receipt TEXT, ledger TEXT, fingerprint TEXT, cohort TEXT, close_id TEXT, revision TEXT)');
  } finally {
    db.close();
  }
  return { file, id };
}

test('custom-version profiles stay legacy before handover and recover unadopted receipts under slow-fs across macOS, Windows, and Linux', async t => {
  const darwinBoot = process.platform === 'darwin'
    ? (await readSchemaMigrationBootIdentity())!
    : `darwin:${randomUUID()}`;

  {
    const mac = createTempProfile(t, 'darwin');
    mkdirSync(join(mac.source, 'cindy-versions'), { recursive: true });
    writeFileSync(join(mac.source, 'cindy-versions', 'selected.json'), '{"id":"original"}');
    await assert.rejects(sharedProfileFingerprint(mac.source), { code: 'HANDOVER_UNVERIFIED' });
    assert.equal(await managedRoute(mac.input), 'legacy');
    assert.equal(lstatSync(mac.receiptFile, { throwIfNoEntry: false }), undefined);

    writeDarwinReceipt(mac.source, darwinBoot);
    assert.equal(await managedRoute(mac.input), 'legacy');
    assert.equal(lstatSync(mac.receiptFile, { throwIfNoEntry: false }), undefined);
    assert.equal(lstatSync(`${mac.receiptFile}-journal`, { throwIfNoEntry: false }), undefined);
  }

  {
    const win = createTempProfile(t, 'win32');
    const winBoot = `win32:${randomUUID()}`;
    mkdirSync(join(win.source, 'cindy-versions', 'versions'), { recursive: true });
    assert.equal(await managedRoute(win.input), 'legacy');
    publishWindowsTransportClose(win.source, winBoot, 'test-owner', 1, () => {});
    assert.equal(await managedRoute(win.input), 'legacy');
    assert.equal(lstatSync(win.receiptFile, { throwIfNoEntry: false }), undefined);

    publishWindowsTransportClose(win.source, winBoot, 'test-owner', 2, () => {});
    const lease = await acquireHostAdmission(win.source, {
      async verifyRetirement() {},
      async fenceDatabases() {},
    }, true);
    lease.release();
    assert.equal(await managedRoute(win.input), 'coordinate');
    assert.equal(lstatSync(win.receiptFile, { throwIfNoEntry: false })?.isFile(), true);
  }

  if (process.platform !== 'win32') {
    const lin = createTempProfile(t, 'linux');
    const linBoot = `linux:${randomUUID()}`;
    mkdirSync(join(lin.source, 'cindy-versions', 'launches'), { recursive: true });
    writeFileSync(join(lin.source, 'cindy-versions', 'launches', `${randomUUID()}.json`), '{}');
    await assert.rejects(sharedProfileFingerprint(lin.source), { code: 'HANDOVER_UNVERIFIED' });
    assert.equal(await managedRoute(lin.input), 'legacy');

    publishLinuxRetirement(lin.paths, lin.source, linBoot, 'test-owner', 1);
    const receipt = readLinuxCutover(lin.paths);
    const cpDigest = createHash('sha256').update(JSON.stringify([receipt.id])).digest('hex');
    const cpPath = join(lin.appData, `.cindy-handover-cn-${cpDigest}.json`);
    writeFileSync(cpPath, JSON.stringify({
      id: receipt.id, boot: receipt.boot, owner: receipt.owner, generation: receipt.generation,
      binding: 'b'.repeat(64), fingerprint: null, started: true,
    }), { mode: 0o600 });
    const lockDb = new DatabaseSync(join(lin.paths.target, 'cindy-host-service.lock.db'));
    lockDb.exec('CREATE TABLE IF NOT EXISTS ownership_lock(id INTEGER PRIMARY KEY CHECK(id=1))');
    lockDb.close();

    assert.equal(await managedRoute(lin.input), 'legacy');
    assert.equal(lstatSync(lin.paths.receipt, { throwIfNoEntry: false }), undefined);
    assert.equal(lstatSync(cpPath, { throwIfNoEntry: false }), undefined);
    assert.equal(linuxDesktopTarget(lin.paths, lin.source), undefined);

    const linDirty = createTempProfile(t, 'linux');
    mkdirSync(join(linDirty.source, 'cindy-versions', 'versions'), { recursive: true });
    publishLinuxRetirement(linDirty.paths, linDirty.source, linBoot, 'test-owner', 1);
    writeFileSync(join(linDirty.paths.target, 'cindy-account.db'), 'host-data');
    const err = await managedRoute(linDirty.input).catch(e => e);
    assert.ok(err instanceof AdmissionError);
    assert.equal(recoveryStage(err), 'VERIFY');
    assert.equal(lstatSync(linDirty.paths.receipt, { throwIfNoEntry: false })?.isDirectory(), true);
  }

  {
    const pending = createTempProfile(t, 'darwin');
    mkdirSync(join(pending.source, 'cindy-versions', 'versions'), { recursive: true });
    writeDarwinReceipt(pending.source, darwinBoot);
    const db = new DatabaseSync(join(pending.source, WRITER_ADMISSION_LEDGER_FILE));
    try {
      db.exec('CREATE TABLE handover(minimum INTEGER NOT NULL, state TEXT NOT NULL, profile TEXT NOT NULL)');
      db.prepare("INSERT INTO handover VALUES(1, 'pending', ?)").run(pending.source);
    } finally {
      db.close();
    }
    assert.equal(await managedRoute(pending.input), 'coordinate');
    assert.equal(lstatSync(pending.receiptFile, { throwIfNoEntry: false })?.isFile(), true);
  }
});

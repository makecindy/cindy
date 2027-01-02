import { createHash } from 'node:crypto';
import fs, { appendFileSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { createRegionalOwnership, type RegionalEvidence, type RegionalGuard } from '../regionalOwnershipCore.js';
import { heldRegionalLocks } from './regionalLockProbe.js';

const roots: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  const dirs = roots.splice(0);
  expect(heldRegionalLocks(dirs), 'regional lock still held at teardown').toEqual([]);
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

function fixture() {
  const profile = mkdtempSync(join(tmpdir(), 'regional-ledger-'));
  roots.push(profile);
  const state = { held: false, live: true, ready: true, drained: false, closed: false, recover: true };
  const assert = (ok: boolean) => { if (!ok) throw Error('retired'); };
  const guard: RegionalGuard = {
    assertCurrent() { assert(state.live && !state.held); },
    assertDeliveryCurrent() { assert(state.live); },
  };
  const proof: RegionalEvidence = { preflight() { assert(state.ready); }, assertDrained() { assert(state.drained); },
    assertActive() { assert(state.ready); }, assertRecovery() { assert(state.recover); } };
  const identity = { dataOwnerId: 'account', realm: 'global', ownerGeneration: 1, profile, instance: 'desktop' };
  const desktop = createRegionalOwnership('desktop', identity, guard, proof);
  const host = createRegionalOwnership('host', { ...identity, instance: 'host' }, guard, proof);
  const d = { ...guard, assertConnectionCurrent: guard.assertDeliveryCurrent!, peerInstance: 'host', connectionId: 'private-connection-token' };
  const h = { ...guard, assertConnectionCurrent: guard.assertDeliveryCurrent!, peerInstance: 'desktop', connectionId: d.connectionId };
  return { profile, state, guard, proof, identity, desktop, host, d, h, assert };
}

it('keeps the regional term and both credential slots fenced until every original connection is closed', async () => {
  const { desktop, host, d, h, state, profile, assert } = fixture();
  const boot = desktop.recover(d, 'boot', 0);
  const lease = boot.lease!;
  lease.claimStartup()();
  expect(() => lease.claimStartup()).toThrow();
  const closed = () => assert(state.closed);
  const old = lease.reserveCredential('wecom', 'private-app-id', closed);
  const next = lease.reserveCredential('wecom', 'replacement-id', closed);
  expect(() => lease.reserveCredential('wecom', 'private-app-id', closed)).toThrow();
  desktop.active(d, 'boot', 1);
  state.ready = false;
  expect(() => desktop.prepare(d, 'handoff', 1)).toThrow();
  old.assertCurrent();
  state.ready = true;
  vi.spyOn(fs, 'fsyncSync').mockImplementationOnce(() => { throw Error('sync receipt lost'); });
  expect(() => desktop.prepare(d, 'handoff', 1)).toThrow('sync receipt lost');
  expect(() => old.assertCurrent()).toThrow();
  const prep = desktop.prepare(d, 'handoff', 1);
  expect(lease.signal.aborted).toBe(true);
  expect(() => old.assertCurrent()).toThrow();
  await expect(host.take(h, 'handoff', prep.epoch)).rejects.toThrow();
  expect(() => desktop.drained(d, 'handoff', prep.epoch)).toThrow();
  state.drained = true;
  expect(() => desktop.drained(d, 'handoff', prep.epoch)).toThrow();
  expect(() => old.releaseAfterClose()).toThrow();
  state.closed = true;
  old.releaseAfterClose(); old.releaseAfterClose(); next.releaseAfterClose();
  desktop.drained(d, 'handoff', prep.epoch);
  await expect(host.take({ ...h, connectionId: 'other' }, 'handoff', prep.epoch)).rejects.toThrow();
  await expect(host.take(h, 'handoff', 1)).rejects.toThrow();
  const taken = await host.take(h, 'handoff', prep.epoch);
  taken.lease!.claimStartup()();
  expect((await host.take(h, 'handoff', prep.epoch)).lease).toBeUndefined();
  host.active(h, 'handoff', prep.epoch);
  const replacement = taken.lease!.reserveCredential('wecom', 'private-app-id', closed);
  replacement.releaseAfterClose();
  host.abort(h, 'handoff', prep.epoch);
  expect((await host.take(h, 'handoff', prep.epoch)).lease).toBeUndefined();
  expect(desktop.query(d, 'handoff')?.phase).toBe('abort');
  for (const file of readdirSync(profile)) {
    expect(file + readFileSync(join(profile, file)).toString('latin1')).not.toMatch(/private-app-id|private-connection-token/);
  }
});

it('fences a partial start before waiting for closure and refuses an unproven recovery', () => {
  const { desktop, host, d, h, state, profile } = fixture();
  const lease = desktop.recover(d, 'boot', 0).lease!;
  const start = lease.claimStartup();
  expect(() => desktop.abort(d, 'boot', 1)).toThrow();
  expect(start).toThrow();
  expect(() => host.recover(h, 'recover', 1)).toThrow();
  state.drained = true;
  desktop.abort(d, 'boot', 1);
  const log = join(profile, readdirSync(profile).find(file => file.endsWith('.receipts'))!);
  appendFileSync(log, '{"incomplete"');
  state.recover = false;
  expect(() => host.recover(h, 'recover', 1)).toThrow();
  expect(host.query(h, 'recover')).toBeNull(); expect(readFileSync(log, 'utf8')).toContain('incomplete');
  state.recover = true;
  const recovered = host.recover(h, 'recover', 1);
  expect(recovered.receipt.epoch).toBe(2);
  expect(readFileSync(log, 'utf8')).not.toContain('incomplete');
  expect(host.recover(h, 'recover', 1).lease).toBeUndefined();
  host.abort(h, 'recover', 2);
});

it('checks write admission at commit, preserves committed receipts across hold and rejects a replaced ledger', async () => {
  const { desktop, d, state, profile, identity, guard, proof } = fixture();
  state.held = true;
  expect(() => desktop.recover(d, 'boot', 0)).toThrow();
  expect(readdirSync(profile)).toEqual([]);
  state.held = false;
  desktop.recover(d, 'boot', 0);
  const committing = { ...d, assertDeliveryCurrent() { if (desktop.query(d, 'boot')?.phase === 'active') state.held = true; } };
  expect(desktop.active(committing, 'boot', 1).phase).toBe('active');
  expect(desktop.query(d, 'boot')?.phase).toBe('active');
  expect(() => desktop.prepare(d, 'blocked', 1)).toThrow();
  expect(desktop.query(d, 'blocked')).toBeNull();
  state.held = false;
  const losesWrite = createRegionalOwnership('host', { ...identity, instance: 'host' }, guard, {
    ...proof, assertActive() { state.held = true; },
  });
  const h = { ...d, peerInstance: 'desktop' };
  desktop.prepare(d, 'handoff', 1);
  state.drained = true;
  desktop.drained(d, 'handoff', 2);
  await losesWrite.take(h, 'handoff', 2);
  expect(() => losesWrite.active(h, 'handoff', 2)).toThrow();
  expect(losesWrite.query(h, 'handoff')?.phase).toBe('take');
  state.held = false;
  state.live = false;
  expect(() => losesWrite.query(h, 'handoff')).toThrow();
  state.live = true;
  const ledger = readdirSync(profile).find(f => f.endsWith('.receipts'))!;
  const file = join(profile, ledger);
  renameSync(file, file + '.old');
  try { expect(() => losesWrite.active(h, 'handoff', 2)).toThrow(); }
  finally { renameSync(file + '.old', file); losesWrite.releaseRetired(); }
});

it('shares credential locks across accounts and realms on the same profile until the original connection closes', () => {
  const { desktop, d, state, profile, identity, guard, proof, assert } = fixture();
  const leaseA = desktop.recover(d, 'boot-a', 0).lease!;
  desktop.active(d, 'boot-a', 1);
  const closedA = () => assert(state.closed);
  const credA = leaseA.reserveCredential('wecom', 'shared-bot-id', closedA);

  const otherAccount = createRegionalOwnership('desktop', { ...identity, dataOwnerId: 'other-account' }, guard, proof);
  const leaseB = otherAccount.recover(d, 'boot-b', 0).lease!;
  otherAccount.active(d, 'boot-b', 1);

  const otherRealm = createRegionalOwnership('desktop', { ...identity, realm: 'cn' }, guard, proof);
  const leaseC = otherRealm.recover(d, 'boot-c', 0).lease!;
  otherRealm.active(d, 'boot-c', 1);

  expect(() => leaseB.reserveCredential('wecom', 'shared-bot-id', () => {})).toThrow(/occupied/i);
  expect(() => leaseC.reserveCredential('wecom', 'shared-bot-id', () => {})).toThrow(/occupied/i);

  const otherBot = leaseB.reserveCredential('wecom', 'distinct-bot-id', () => {});
  const otherPlatform = leaseC.reserveCredential('dingtalk', 'shared-bot-id', () => {});

  desktop.prepare(d, 'handoff-a', 1);
  expect(() => credA.releaseAfterClose()).toThrow();
  expect(() => leaseB.reserveCredential('wecom', 'shared-bot-id', () => {})).toThrow(/occupied/i);

  state.closed = true;
  credA.releaseAfterClose();
  state.drained = true;
  desktop.drained(d, 'handoff-a', 2);

  const takenByAccount = leaseB.reserveCredential('wecom', 'shared-bot-id', () => {});
  expect(() => leaseC.reserveCredential('wecom', 'shared-bot-id', () => {})).toThrow(/occupied/i);
  takenByAccount.releaseAfterClose();

  const takenByRealm = leaseC.reserveCredential('wecom', 'shared-bot-id', () => {});
  takenByRealm.releaseAfterClose();
  otherBot.releaseAfterClose();
  otherPlatform.releaseAfterClose();
  otherAccount.releaseRetired();
  otherRealm.releaseRetired();

  for (const file of readdirSync(profile)) {
    expect(file + readFileSync(join(profile, file)).toString('latin1')).not.toMatch(/shared-bot-id|distinct-bot-id/);
  }
});

it('verifies the full hash-chained ledger history on inspectRecovery and writes abort on retireCleanly', async () => {
  const { desktop, host, d, h, state, profile, identity, guard, proof } = fixture();
  expect(desktop.inspectRecovery(d)).toEqual({ epoch: 0, previous: null });

  desktop.recover(d, 'boot', 0);
  desktop.active(d, 'boot', 1);
  desktop.prepare(d, 'move', 1);
  state.drained = true;
  desktop.drained(d, 'move', 2);
  await host.take(h, 'move', 2);
  host.active(h, 'move', 2);

  state.drained = false;
  expect(() => host.retireCleanly()).toThrow();
  state.drained = true;
  const retired = host.retireCleanly();
  expect(retired).toMatchObject({ operationId: 'move', epoch: 2, phase: 'abort', holder: 'host' });

  const inspected = desktop.inspectRecovery(d);
  expect(inspected.epoch).toBe(2);
  expect(inspected.previous).toMatchObject({ operationId: 'move', epoch: 2, phase: 'abort', holder: 'host' });

  const ledgerFile = join(profile, readdirSync(profile).find(f => f.endsWith('.receipts'))!);
  const originalContent = readFileSync(ledgerFile, 'utf8');
  const lines = originalContent.trim().split('\n');
  const [firstRow, firstHash] = JSON.parse(lines[0]) as [Record<string, unknown>, string];
  lines[0] = JSON.stringify([{ ...firstRow, operationId: 'tampered' }, firstHash]);
  fs.writeFileSync(ledgerFile, lines.join('\n') + '\n', 'utf8');
  expect(() => desktop.inspectRecovery(d)).toThrow(/Regional IM ownership could not be verified/);

  fs.writeFileSync(ledgerFile, originalContent, 'utf8');
  const desktopRestart = createRegionalOwnership('desktop', { ...identity, instance: 'desktop-2' }, guard, proof);
  const d2 = { ...d, peerInstance: 'host-2', connectionId: 'conn-2' };
  expect(desktopRestart.inspectRecovery(d2).epoch).toBe(2);
  const next = desktopRestart.recover(d2, 'boot-2', 2);
  expect(next.receipt).toMatchObject({ operationId: 'boot-2', epoch: 3, phase: 'take', holder: 'desktop' });
  desktopRestart.active(d2, 'boot-2', 3);
  desktopRestart.releaseRetired();
});

it('retires a previously drained host receipt via retireCleanly(previous) without stealing an occupied lock', async () => {
  const { desktop, host, d, h, state } = fixture();
  desktop.recover(d, 'boot', 0);
  desktop.active(d, 'boot', 1);
  desktop.prepare(d, 'move', 1);
  state.drained = true;
  desktop.drained(d, 'move', 2);
  await host.take(h, 'move', 2);
  const active = host.active(h, 'move', 2);

  host.releaseRetired();
  expect(host.retireCleanly(active)).toMatchObject({ operationId: 'move', epoch: 2, phase: 'abort', holder: 'host' });
  expect(desktop.inspectRecovery(d).epoch).toBe(2);
  expect(desktop.inspectRecovery(d).previous?.phase).toBe('abort');
});

it.skipIf(process.platform === 'win32')('keeps the regional ledger readable after a reboot changes st_dev, still rejects replaced files or same-run dev drift, and accepts legacy dev-seeded ledgers', () => {
  const { desktop, d, state, profile, identity, guard, proof } = fixture();
  const realDev = fs.lstatSync(profile, { bigint: true }).dev;
  let shift = 0n;
  const rewrite = <T>(stat: T): T => {
    if (shift === 0n || !stat || typeof stat !== 'object' || !('dev' in stat)) return stat;
    const entry = stat as { dev: bigint | number };
    if (BigInt(entry.dev) === realDev) {
      entry.dev = typeof entry.dev === 'bigint' ? realDev + shift : Number(realDev + shift);
    }
    return stat;
  };
  const realLstat = fs.lstatSync.bind(fs);
  const realFstat = fs.fstatSync.bind(fs);
  vi.spyOn(fs, 'lstatSync').mockImplementation((...args: Parameters<typeof fs.lstatSync>) =>
    rewrite(realLstat(...args)));
  vi.spyOn(fs, 'fstatSync').mockImplementation((...args: Parameters<typeof fs.fstatSync>) =>
    rewrite(realFstat(...args)));

  desktop.recover(d, 'boot-1', 0);
  desktop.active(d, 'boot-1', 1);
  state.drained = true;
  desktop.retireCleanly();

  const ledgerFile = join(profile, readdirSync(profile).find(f => f.endsWith('.receipts'))!);
  const beforeStat = fs.lstatSync(ledgerFile, { bigint: true });

  shift += 3n;
  const afterStat = fs.lstatSync(ledgerFile, { bigint: true });
  expect(afterStat.dev).not.toBe(beforeStat.dev);
  expect(afterStat.ino).toBe(beforeStat.ino);
  expect(afterStat.birthtimeNs).toBe(beforeStat.birthtimeNs);

  expect(() => desktop.tail()).toThrow(/Regional IM ownership could not be verified/);

  const desktopAfterReboot = createRegionalOwnership('desktop', { ...identity, instance: 'desktop-2' }, guard, proof);
  const d2 = { ...d, peerInstance: 'host-2', connectionId: 'conn-after-reboot' };
  expect(desktopAfterReboot.tail()).toMatchObject({ operationId: 'boot-1', epoch: 1, phase: 'abort' });
  expect(desktopAfterReboot.inspectRecovery(d2).epoch).toBe(1);
  const next = desktopAfterReboot.recover(d2, 'boot-2', 1);
  expect(next.receipt).toMatchObject({ operationId: 'boot-2', epoch: 2, phase: 'take', holder: 'desktop' });
  desktopAfterReboot.active(d2, 'boot-2', 2);
  desktopAfterReboot.retireCleanly();

  const anchorFile = join(profile, readdirSync(profile).find(f => f.endsWith('.binding'))!);
  const savedContent = readFileSync(ledgerFile);
  fs.unlinkSync(ledgerFile);
  fs.unlinkSync(anchorFile);
  fs.writeFileSync(ledgerFile, savedContent, { mode: 0o600 });
  fs.linkSync(ledgerFile, anchorFile);
  const desktopReplaced = createRegionalOwnership('desktop', { ...identity, instance: 'desktop-3' }, guard, proof);
  expect(() => desktopReplaced.inspectRecovery(d2)).toThrow(/Regional IM ownership could not be verified/);
});

it.skipIf(process.platform === 'win32')('migrates a legacy dev-seeded regional ledger to restart-stable chaining on first locked write and survives a later st_dev change', () => {
  const { desktop, d, state, profile, identity, guard, proof } = fixture();
  const realDev = fs.lstatSync(profile, { bigint: true }).dev;
  let shift = 0n;
  const rewrite = <T>(stat: T): T => {
    if (shift === 0n || !stat || typeof stat !== 'object' || !('dev' in stat)) return stat;
    const entry = stat as { dev: bigint | number };
    if (BigInt(entry.dev) === realDev) {
      entry.dev = typeof entry.dev === 'bigint' ? realDev + shift : Number(realDev + shift);
    }
    return stat;
  };
  const realLstat = fs.lstatSync.bind(fs);
  const realFstat = fs.fstatSync.bind(fs);
  vi.spyOn(fs, 'lstatSync').mockImplementation((...args: Parameters<typeof fs.lstatSync>) =>
    rewrite(realLstat(...args)));
  vi.spyOn(fs, 'fstatSync').mockImplementation((...args: Parameters<typeof fs.fstatSync>) =>
    rewrite(realFstat(...args)));

  const hash = (...values: string[]) => createHash('sha256').update(JSON.stringify(values)).digest('hex');
  const partition = hash(identity.realm, identity.dataOwnerId);
  const root = fs.realpathSync.native(profile);
  const prefix = join(root, `regional-im-${partition}`);
  const lockFile = `${prefix}.lock.sqlite`;
  const journal = `${prefix}.receipts`;
  const anchor = `${prefix}.binding`;
  fs.writeFileSync(lockFile, '', { mode: 0o600 });
  fs.writeFileSync(journal, '', { mode: 0o600 });
  fs.linkSync(journal, anchor);
  const legacyKey = (s: fs.BigIntStats) => [s.dev, s.ino, s.birthtimeNs].join('/');
  const seed = hash(
    partition,
    legacyKey(fs.lstatSync(root, { bigint: true })),
    legacyKey(fs.lstatSync(lockFile, { bigint: true })),
    legacyKey(fs.lstatSync(journal, { bigint: true })),
  );
  const row1 = {
    operationId: 'legacy-boot',
    epoch: 1,
    phase: 'take',
    generation: identity.ownerGeneration,
    source: d.peerInstance,
    target: identity.instance,
    holder: 'desktop',
    connection: hash(d.connectionId),
  };
  const h1 = hash(seed, JSON.stringify(row1));
  const row2 = { ...row1, phase: 'abort' };
  const h2 = hash(h1, JSON.stringify(row2));
  fs.writeFileSync(journal, `${JSON.stringify([row1, h1])}\n${JSON.stringify([row2, h2])}\n`, 'utf8');

  expect(desktop.tail()).toMatchObject({ operationId: 'legacy-boot', epoch: 1, phase: 'abort' });
  expect(desktop.inspectRecovery(d).epoch).toBe(1);
  const next = desktop.recover(d, 'after-upgrade', 1);
  expect(next.receipt).toMatchObject({ operationId: 'after-upgrade', epoch: 2, phase: 'take', holder: 'desktop' });
  desktop.active(d, 'after-upgrade', 2);
  state.drained = true;
  desktop.retireCleanly();
  expect(desktop.tail()).toMatchObject({ operationId: 'after-upgrade', epoch: 2, phase: 'abort' });

  shift += 3n;
  const afterReboot = createRegionalOwnership('desktop', { ...identity, instance: 'desktop-after-reboot' }, guard, proof);
  const d2 = { ...d, peerInstance: 'host-2', connectionId: 'conn-after-upgrade-reboot' };
  expect(afterReboot.tail()).toMatchObject({ operationId: 'after-upgrade', epoch: 2, phase: 'abort' });
  expect(afterReboot.inspectRecovery(d2).epoch).toBe(2);
  const epoch3 = afterReboot.recover(d2, 'after-reboot-write', 2);
  expect(epoch3.receipt).toMatchObject({ operationId: 'after-reboot-write', epoch: 3, phase: 'take', holder: 'desktop' });
  afterReboot.active(d2, 'after-reboot-write', 3);
  afterReboot.retireCleanly();
});

it.skipIf(process.platform === 'win32')('recovers cleanly when legacy regional ledger migration is interrupted before or between hardlink swaps', () => {
  const { desktop, d, state, profile, identity, guard, proof } = fixture();
  const realDev = fs.lstatSync(profile, { bigint: true }).dev;
  let shift = 0n;
  const rewrite = <T>(stat: T): T => {
    if (shift === 0n || !stat || typeof stat !== 'object' || !('dev' in stat)) return stat;
    const entry = stat as { dev: bigint | number };
    if (BigInt(entry.dev) === realDev) {
      entry.dev = typeof entry.dev === 'bigint' ? realDev + shift : Number(realDev + shift);
    }
    return stat;
  };
  const realLstat = fs.lstatSync.bind(fs);
  const realFstat = fs.fstatSync.bind(fs);
  const realRename = fs.renameSync.bind(fs);
  vi.spyOn(fs, 'lstatSync').mockImplementation((...args: Parameters<typeof fs.lstatSync>) =>
    rewrite(realLstat(...args)));
  vi.spyOn(fs, 'fstatSync').mockImplementation((...args: Parameters<typeof fs.fstatSync>) =>
    rewrite(realFstat(...args)));

  const hash = (...values: string[]) => createHash('sha256').update(JSON.stringify(values)).digest('hex');
  const partition = hash(identity.realm, identity.dataOwnerId);
  const root = fs.realpathSync.native(profile);
  const prefix = join(root, `regional-im-${partition}`);
  const lockFile = `${prefix}.lock.sqlite`;
  const journal = `${prefix}.receipts`;
  const anchor = `${prefix}.binding`;
  fs.writeFileSync(lockFile, '', { mode: 0o600 });
  fs.writeFileSync(journal, '', { mode: 0o600 });
  fs.linkSync(journal, anchor);
  const legacyKey = (s: fs.BigIntStats) => [s.dev, s.ino, s.birthtimeNs].join('/');
  const seed = hash(
    partition,
    legacyKey(fs.lstatSync(root, { bigint: true })),
    legacyKey(fs.lstatSync(lockFile, { bigint: true })),
    legacyKey(fs.lstatSync(journal, { bigint: true })),
  );
  const row1 = {
    operationId: 'legacy-boot',
    epoch: 1,
    phase: 'take',
    generation: identity.ownerGeneration,
    source: d.peerInstance,
    target: identity.instance,
    holder: 'desktop',
    connection: hash(d.connectionId),
  };
  const h1 = hash(seed, JSON.stringify(row1));
  const row2 = { ...row1, phase: 'abort' };
  const h2 = hash(h1, JSON.stringify(row2));
  fs.writeFileSync(journal, `${JSON.stringify([row1, h1])}\n${JSON.stringify([row2, h2])}\n`, 'utf8');

  let failRenameTarget: string | null = journal;
  vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
    if (failRenameTarget && String(to) === failRenameTarget) {
      failRenameTarget = null;
      throw new Error('simulated crash during ledger upgrade');
    }
    return realRename(from, to);
  });

  expect(() => desktop.recover(d, 'crash-before-journal-swap', 1)).toThrow(/simulated crash during ledger upgrade/);
  expect(desktop.tail()).toMatchObject({ operationId: 'legacy-boot', epoch: 1, phase: 'abort' });

  failRenameTarget = anchor;
  expect(() => desktop.recover(d, 'crash-between-swaps', 1)).toThrow(/simulated crash during ledger upgrade/);

  shift += 3n;
  const afterCrashReboot = createRegionalOwnership('desktop', { ...identity, instance: 'desktop-recovered' }, guard, proof);
  const d2 = { ...d, peerInstance: 'host-2', connectionId: 'conn-after-crash-reboot' };
  expect(afterCrashReboot.tail()).toMatchObject({ operationId: 'crash-between-swaps', epoch: 2, phase: 'take' });
  expect(afterCrashReboot.inspectRecovery(d2).epoch).toBe(2);
  const epoch3 = afterCrashReboot.recover(d2, 'continue-after-crash', 2);
  expect(epoch3.receipt).toMatchObject({ operationId: 'continue-after-crash', epoch: 3, phase: 'take' });
  afterCrashReboot.active(d2, 'continue-after-crash', 3);
  state.drained = true;
  afterCrashReboot.retireCleanly();

  expect(readdirSync(profile).filter(f => f.includes('.upgrade'))).toEqual([]);
  const finalJournal = fs.lstatSync(journal, { bigint: true });
  const finalAnchor = fs.lstatSync(anchor, { bigint: true });
  expect(finalJournal.nlink).toBe(2n);
  expect(finalAnchor.nlink).toBe(2n);
  expect(finalJournal.ino).toBe(finalAnchor.ino);
});

it.skipIf(process.platform === 'win32')('acquires the lock cleanly when another owner completes legacy ledger migration before lock acquisition', () => {
  const { desktop, d, state, profile, identity, guard, proof } = fixture();
  const hash = (...values: string[]) => createHash('sha256').update(JSON.stringify(values)).digest('hex');
  const partition = hash(identity.realm, identity.dataOwnerId);
  const root = fs.realpathSync.native(profile);
  const prefix = join(root, `regional-im-${partition}`);
  const lockFile = `${prefix}.lock.sqlite`;
  const journal = `${prefix}.receipts`;
  const anchor = `${prefix}.binding`;
  fs.writeFileSync(lockFile, '', { mode: 0o600 });
  fs.writeFileSync(journal, '', { mode: 0o600 });
  fs.linkSync(journal, anchor);
  const legacyKey = (s: fs.BigIntStats) => [s.dev, s.ino, s.birthtimeNs].join('/');
  const seed = hash(
    partition,
    legacyKey(fs.lstatSync(root, { bigint: true })),
    legacyKey(fs.lstatSync(lockFile, { bigint: true })),
    legacyKey(fs.lstatSync(journal, { bigint: true })),
  );
  const row1 = {
    operationId: 'legacy-boot',
    epoch: 1,
    phase: 'take',
    generation: identity.ownerGeneration,
    source: d.peerInstance,
    target: identity.instance,
    holder: 'desktop',
    connection: hash(d.connectionId),
  };
  const h1 = hash(seed, JSON.stringify(row1));
  const row2 = { ...row1, phase: 'abort' };
  const h2 = hash(h1, JSON.stringify(row2));
  fs.writeFileSync(journal, `${JSON.stringify([row1, h1])}\n${JSON.stringify([row2, h2])}\n`, 'utf8');

  const contender = createRegionalOwnership('desktop', { ...identity, instance: 'desktop-contender' }, guard, proof);
  const preUpgradeIno = fs.lstatSync(journal, { bigint: true }).ino;
  let migratedBeforeLock = false;
  let assertCount = 0;
  const contenderControl = {
    peerInstance: 'host-contender',
    connectionId: 'conn-contender',
    assertCurrent() {
      assertCount += 1;
      if (!migratedBeforeLock && assertCount === 6) {
        migratedBeforeLock = true;
        desktop.recover(d, 'winner-upgrades', 1);
        desktop.active(d, 'winner-upgrades', 2);
        state.drained = true;
        desktop.retireCleanly();
        expect(fs.lstatSync(journal, { bigint: true }).ino).not.toBe(preUpgradeIno);
      }
    },
    assertConnectionCurrent() {},
  };

  const result = contender.recover(contenderControl, 'contender-after-upgrade', 2);
  expect(migratedBeforeLock).toBe(true);
  expect(result.receipt).toMatchObject({ operationId: 'contender-after-upgrade', epoch: 3, phase: 'take', holder: 'desktop' });
  contender.active(contenderControl, 'contender-after-upgrade', 3);
  state.drained = true;
  contender.retireCleanly();
});

it.skipIf(process.platform === 'win32')('retries unlocked reads once across both legacy migration renames without repeating evidence checks and still rejects corrupt ledgers', () => {
  const hash = (...values: string[]) => createHash('sha256').update(JSON.stringify(values)).digest('hex');

  const setupLegacyAndStage = () => {
    const ctx = fixture();
    const { d, profile, identity } = ctx;
    const partition = hash(identity.realm, identity.dataOwnerId);
    const root = fs.realpathSync.native(profile);
    const prefix = join(root, `regional-im-${partition}`);
    const lockFile = `${prefix}.lock.sqlite`;
    const journal = `${prefix}.receipts`;
    const anchor = `${prefix}.binding`;
    const stage = `${prefix}.receipts.upgrade`;
    const stageAnchor = `${prefix}.binding.upgrade`;
    fs.writeFileSync(lockFile, '', { mode: 0o600 });
    fs.writeFileSync(journal, '', { mode: 0o600 });
    fs.linkSync(journal, anchor);
    const legacyKey = (s: fs.BigIntStats) => [s.dev, s.ino, s.birthtimeNs].join('/');
    const seed = hash(
      partition,
      legacyKey(fs.lstatSync(root, { bigint: true })),
      legacyKey(fs.lstatSync(lockFile, { bigint: true })),
      legacyKey(fs.lstatSync(journal, { bigint: true })),
    );
    const row1 = {
      operationId: 'legacy-op',
      epoch: 1,
      phase: 'take',
      generation: identity.ownerGeneration,
      source: d.peerInstance,
      target: identity.instance,
      holder: 'desktop',
      connection: hash(d.connectionId),
    };
    const h1 = hash(seed, JSON.stringify(row1));
    const row2 = { ...row1, phase: 'abort' };
    const h2 = hash(h1, JSON.stringify(row2));
    fs.writeFileSync(journal, `${JSON.stringify([row1, h1])}\n${JSON.stringify([row2, h2])}\n`, 'utf8');

    const realRename = fs.renameSync.bind(fs);
    const stopBeforeJournalSwap = vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      if (String(to) === journal) throw new Error('pause-before-rename-1');
      return realRename(from, to);
    });
    const fakeUnlink = vi.spyOn(fs, 'unlinkSync').mockImplementation(() => {});
    expect(() => ctx.desktop.recover(d, 'upgraded-op', 1)).toThrow('pause-before-rename-1');
    stopBeforeJournalSwap.mockRestore();
    fakeUnlink.mockRestore();
    return { ...ctx, journal, anchor, stage, stageAnchor, realRename };
  };

  for (const method of ['tail', 'query', 'inspectRecovery'] as const) {
    for (const hitRename of [1, 2] as const) {
      const { d, profile, identity, guard, journal, anchor, stage, stageAnchor, realRename } = setupLegacyAndStage();
      if (hitRename === 2) {
        realRename(stage, journal);
      }
      const preflight = vi.fn();
      const assertRecovery = vi.fn();
      const reader = createRegionalOwnership('desktop', { ...identity, profile }, guard, {
        preflight,
        assertDrained() {},
        assertActive() {},
        assertRecovery,
      });

      let triggered = false;
      if (hitRename === 1) {
        const realOpen = fs.openSync.bind(fs);
        vi.spyOn(fs, 'openSync').mockImplementation((file, flags, mode) => {
          const fd = realOpen(file, flags, mode);
          if (!triggered && String(file) === journal) {
            triggered = true;
            realRename(stage, journal);
          }
          return fd;
        });
      } else {
        const realLstat = fs.lstatSync.bind(fs);
        vi.spyOn(fs, 'lstatSync').mockImplementation((...args: Parameters<typeof fs.lstatSync>) => {
          if (!triggered && String(args[0]) === stageAnchor) {
            triggered = true;
            realRename(stageAnchor, anchor);
          }
          return realLstat(...args);
        });
      }

      if (method === 'tail') {
        expect(reader.tail()).toMatchObject({ operationId: 'upgraded-op', epoch: 2, phase: 'take' });
      } else if (method === 'query') {
        expect(reader.query(d, 'upgraded-op')).toMatchObject({ operationId: 'upgraded-op', epoch: 2, phase: 'take' });
      } else {
        expect(reader.inspectRecovery(d).epoch).toBe(2);
        expect(preflight).toHaveBeenCalledTimes(1);
        expect(assertRecovery).toHaveBeenCalledTimes(1);
      }
      expect(triggered).toBe(true);
      vi.restoreAllMocks();
    }
  }

  const { desktop, d, journal } = setupLegacyAndStage();
  fs.writeFileSync(journal, 'corrupted-json-line\n', 'utf8');
  expect(() => desktop.tail()).toThrow(/Regional IM ownership could not be verified/);
  expect(() => desktop.query(d, 'legacy-op')).toThrow(/Regional IM ownership could not be verified/);
  expect(() => desktop.inspectRecovery(d)).toThrow(/Regional IM ownership could not be verified/);
});

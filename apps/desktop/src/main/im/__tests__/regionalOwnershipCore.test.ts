import fs, { appendFileSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { createRegionalOwnership, type RegionalEvidence, type RegionalGuard } from '../regionalOwnershipCore.js';

const roots: string[] = [];
afterEach(() => { vi.restoreAllMocks(); for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true }); });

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

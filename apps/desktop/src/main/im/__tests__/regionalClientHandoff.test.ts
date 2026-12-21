import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createSqliteExclusiveFileLock } from '@cindy/maker-core/runtime-owner-lock';
import Database from 'better-sqlite3';
import { afterEach, expect, it } from 'vitest';
import { createSerializedConnectionLifecycle } from '../connectionLifecycle.js';
import { createRegionalClientGate, quiesceRegionalSessions, type RegionalPlatform, type RegionalProxy } from '../regionalClientHandoff.js';
import { createRegionalOwnership, type RegionalEvidence } from '../regionalOwnershipCore.js';

const roots: string[] = [];
afterEach(() => {
  for (const dir of roots.splice(0)) {
    try {
      for (const file of readdirSync(dir).filter(name => name.endsWith('.sqlite'))) {
        const probe = createSqliteExclusiveFileLock(join(dir, file), path =>
          new Database(path, { fileMustExist: true, timeout: 0 }));
        try {
          expect(probe.tryAcquire(), 'regional lock still held at teardown').toBe(true);
        } finally {
          probe.release();
        }
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

const deferred = () => Promise.withResolvers<void>();
const settle = () => new Promise(resolve => setImmediate(resolve));

function fixture(options: { proxy?: boolean } = {}) {
  const profile = mkdtempSync(join(tmpdir(), 'regional-client-'));
  roots.push(profile);
  const hostState = { drained: false };
  const guard = { assertCurrent() {}, assertDeliveryCurrent() {} };
  const identity = { dataOwnerId: 'account', realm: 'cn', ownerGeneration: 3, profile, instance: 'desktop' };
  const hostEvidence: RegionalEvidence = {
    preflight() {}, assertActive() {}, assertRecovery() {},
    assertDrained() { if (!hostState.drained) throw new Error('host still running'); },
  };
  const host = createRegionalOwnership('host', { ...identity, instance: 'host' }, guard, hostEvidence);
  const control = { ...guard, assertConnectionCurrent() {}, peerInstance: 'host', connectionId: 'secret-connection' };
  const h = { ...control, peerInstance: 'desktop' };
  const net = { live: new Map<string, number>(), peak: 0, starts: [] as string[], quiesced: 0 };
  function link(platform: RegionalPlatform, id: string | null) {
    const state = { hold: undefined as Promise<void> | undefined, fail: 0, startError: false };
    return Object.assign(state, {
      platform,
      identity: () => id,
      async start() {
        if (state.startError) throw new Error('start failed');
        const n = (net.live.get(id!) ?? 0) + 1;
        net.live.set(id!, n);
        net.peak = Math.max(net.peak, n);
        net.starts.push(`${platform}:${id}`);
      },
      async close() {
        await state.hold;
        if (state.fail > 0) { state.fail -= 1; throw new Error('close unconfirmed'); }
        if (net.live.get(id!)) net.live.set(id!, net.live.get(id!)! - 1);
      },
    });
  }
  const personal = { dingtalk: link('dingtalk', 'ding-private-key'), wecom: link('wecom', 'wecom-private-bot'), wechat: link('wechat', 'personal') };
  const calls: string[] = [];
  const proxy: RegionalProxy = {
    async authorize() { calls.push('authorize'); return { started: true }; },
    async cancelAuthorization() { calls.push('cancel'); return undefined; },
    async chooseDirectory(_document, selected) { calls.push(`choose:${selected}`); return { workingDir: selected }; },
  };
  const lifecycle = createSerializedConnectionLifecycle({
    startConnection: async () => undefined, stopConnection: async () => undefined, onStartError: () => undefined,
  });
  lifecycle.start();
  const gate = createRegionalClientGate();
  gate.enable({
    identity, lifetime: guard, control, ...(options.proxy === false ? {} : { proxy }),
    personal: Object.values(personal),
    imStarted: () => lifecycle.isStarted(),
    serialize: operation => lifecycle.exclusive(operation),
    quiesce: async () => { net.quiesced += 1; },
  });
  return { profile, gate, host, h, net, personal, link, calls, proxy, hostState, lifecycle };
}

it('is transparent when regional handoff is not enabled', async () => {
  const gate = createRegionalClientGate();
  const teammate = { im: { init: async () => undefined, dispose: async () => undefined } };
  expect(gate.run('wechatBot:get-state', () => 42)).toBe(42);
  expect(gate.admits('wechat')).toBe(true);
  expect(() => gate.assert('wecom')).not.toThrow();
  expect(gate.authorization('authorize', undefined, () => 'local')).toBe('local');
  expect(gate.chooseDirectory({ isDestroyed: () => true }, async () => 'x', () => 'local')).toBe('local');
  expect(gate.wrapTeammate('wecom', teammate, () => 'id')).toBe(teammate);
  await expect(gate.startLocal()).resolves.toBeUndefined();
  await expect(gate.closeLocal()).resolves.toBeUndefined();
  await expect(gate.handover('op', 1)).rejects.toThrow('REGIONAL_HANDOFF_DISABLED');
});

it('reserves one credential identity across personal and teammate connections and keeps it out of the profile', async () => {
  const { gate, net, profile } = fixture();
  const inits: string[] = [];
  const teammate = (channel: string, id: string) => gate.wrapTeammate(channel, {
    im: { init: async () => { inits.push(id); }, dispose: async (strict?: boolean) => { inits.push(`dispose:${strict}`); } },
  }, () => id);
  const duplicate = teammate('wecom', 'wecom-private-bot');
  teammate('dingtalk', 'ding-teammate-key');
  expect(gate.wrapTeammate('feishu', duplicate, () => 'x')).toBe(duplicate);
  expect(gate.admits('wecom')).toBe(false);
  expect(() => gate.run('wecomBot:set-config', () => 1)).toThrow('REGIONAL_IM_NOT_HELD');
  await gate.reclaim('boot', 0);
  expect(gate.phase()).toBe('local');
  expect(net.starts).toEqual(['dingtalk:ding-private-key', 'wecom:wecom-private-bot', 'wechat:personal']);
  expect(inits).toEqual(['ding-teammate-key']);
  expect(gate.counts().conflicts).toBe(1);
  await duplicate.im.init();
  expect(inits).toEqual(['ding-teammate-key']);
  expect(net.peak).toBe(1);
  for (const file of readdirSync(profile)) {
    expect(file + readFileSync(join(profile, file)).toString('latin1')).not.toMatch(/private|secret-connection/);
  }
  expect((await gate.handover('finish', 1)).phase).toBe('drained');
});

it('closes regional admission synchronously and releases only after every original connection proves closed', async () => {
  const { gate, host, h, hostState, net, personal, lifecycle } = fixture();
  await gate.reclaim('boot', 0);
  let stale: (() => void) | undefined;
  gate.run('wecom', check => { stale = check; });
  const write = deferred();
  const inflight = gate.run('wecomBot:set-config', () => write.promise);
  const closing = deferred();
  personal.wecom.hold = closing.promise;
  const busy = deferred();
  void lifecycle.exclusive(() => busy.promise);
  const job = gate.handover('handoff', 1);
  expect(gate.phase()).toBe('draining');
  expect(gate.admits('wechat')).toBe(false);
  expect(() => gate.run('wechatBot:unbind', () => 1)).toThrow('REGIONAL_IM_NOT_HELD');
  expect(() => gate.authorization('authorize', { isDestroyed: () => false }, () => 'local')).toThrow();
  expect(stale).toThrow();
  await expect(gate.reclaim('other', 2)).rejects.toThrow();
  await settle();
  expect(net.quiesced).toBe(1);
  busy.resolve();
  await settle();
  expect(gate.counts()).toMatchObject({ closes: 0, inflight: 1, live: 3 });
  write.resolve();
  await inflight;
  await settle();
  expect(gate.counts().closes).toBe(2);
  await expect(host.take(h, 'handoff', 2)).rejects.toThrow();
  closing.resolve();
  expect((await job).phase).toBe('drained');
  expect(gate.phase()).toBe('remote');
  expect(gate.counts()).toMatchObject({ live: 0, inflight: 0, closes: 3 });
  expect([...net.live.values()].every(n => n === 0)).toBe(true);
  expect((await host.take(h, 'handoff', 2)).lease).toBeDefined();
  hostState.drained = true;
  expect(host.abort(h, 'handoff', 2).phase).toBe('abort');
});

it('quarantines an unconfirmed close, keeps the lock and retries through the same handle', async () => {
  const { gate, host, h, hostState, personal, lifecycle } = fixture();
  await gate.reclaim('boot', 0);
  personal.dingtalk.fail = 1;
  await expect(gate.handover('handoff', 1)).rejects.toThrow('IM_TRANSPORT_CLOSE_UNCONFIRMED');
  expect(gate.phase()).toBe('quarantined');
  expect(gate.counts().live).toBe(1);
  await expect(host.take(h, 'handoff', 2)).rejects.toThrow();
  expect(() => gate.run('dingtalkBot:save', () => 1)).toThrow();
  await expect(gate.handover('another', 1)).rejects.toThrow();
  await expect(gate.handover('handoff', 0)).rejects.toThrow();
  expect(gate.phase()).toBe('quarantined');
  await expect(gate.reclaim('boot-again', 1)).rejects.toThrow();
  const busy = deferred();
  void lifecycle.exclusive(() => busy.promise);
  const retried = gate.handover('handoff', 1);
  await settle();
  expect(gate.counts().live).toBe(1);
  busy.resolve();
  expect((await retried).phase).toBe('drained');
  expect(gate.counts().live).toBe(0);
  expect((await host.take(h, 'handoff', 2)).receipt.phase).toBe('take');
  hostState.drained = true;
  expect(host.abort(h, 'handoff', 2).phase).toBe('abort');
});

it('keeps the old end running when a required port is missing', async () => {
  const { gate, proxy, net } = fixture();
  await gate.reclaim('boot', 0);
  const authorize = proxy.authorize;
  Reflect.deleteProperty(proxy, 'authorize');
  await expect(gate.handover('handoff', 1)).rejects.toThrow('REGIONAL_PROXY_UNAVAILABLE');
  expect(gate.phase()).toBe('local');
  expect(gate.counts()).toMatchObject({ closes: 0, live: 3 });
  expect(gate.run('wechatBot:get-state', () => 'still-local')).toBe('still-local');
  proxy.authorize = authorize;
  expect((await gate.handover('handoff', 1)).phase).toBe('drained');
  expect(net.peak).toBe(1);
  const bare = fixture({ proxy: false });
  await expect(bare.gate.reclaim('boot', 0)).rejects.toThrow('REGIONAL_PROXY_UNAVAILABLE');
  expect(bare.net.starts).toEqual([]);
  expect(bare.gate.phase()).toBe('idle');
});

it('routes authorization and directory selection from the original window to the holder without a local scan', async () => {
  const { gate, calls } = fixture();
  await gate.reclaim('boot', 0);
  await gate.handover('handoff', 1);
  let local = 0;
  const run = () => { local += 1; return 'local'; };
  const window = { destroyed: false, isDestroyed() { return this.destroyed; } };
  expect(await gate.authorization('authorize', window, run)).toEqual({ started: true });
  await gate.authorization('cancel', window, run);
  expect(() => gate.authorization('authorize', undefined, run)).toThrow('REGIONAL_DOCUMENT_UNAVAILABLE');
  expect(() => gate.run('wechatBot:get-state', run)).toThrow('REGIONAL_IM_NOT_HELD');
  expect(await gate.chooseDirectory(window, async () => '/chosen', run)).toEqual({ canceled: false, state: { workingDir: '/chosen' } });
  expect(await gate.chooseDirectory(window, async () => null, run)).toEqual({ canceled: true });
  const picking = deferred();
  const late = gate.chooseDirectory(window, async () => { await picking.promise; return '/late'; }, run);
  window.destroyed = true;
  picking.resolve();
  await expect(late).rejects.toThrow('REGIONAL_DOCUMENT_UNAVAILABLE');
  expect(calls).toEqual(['authorize', 'cancel', 'choose:/chosen']);
  expect(local).toBe(0);
});

it('reclaims under a new generation only after the host aborts and releases the lock', async () => {
  const { gate, host, h, net, hostState } = fixture();
  await gate.reclaim('boot', 0);
  let stale: (() => void) | undefined;
  gate.run('wechat', check => { stale = check; });
  await gate.handover('handoff', 1);
  await expect(gate.reclaim('early', 2)).rejects.toThrow();
  expect(gate.phase()).toBe('remote');
  const taken = await host.take(h, 'handoff', 2);
  host.active(h, 'handoff', 2);
  await expect(gate.reclaim('back', 2)).rejects.toThrow();
  expect(gate.phase()).toBe('remote');
  hostState.drained = true;
  taken.lease!.signal.throwIfAborted();
  host.abort(h, 'handoff', 2);
  const receipt = await gate.reclaim('back', 2);
  expect(receipt).toMatchObject({ phase: 'active', epoch: 3, holder: 'desktop' });
  expect(net.starts.length).toBe(6);
  expect(stale).toThrow();
  expect(gate.run('wechat', check => { check(); return 'fresh'; })).toBe('fresh');
  await expect(gate.reclaim('back', 2)).rejects.toThrow();
  expect(net.peak).toBe(1);
  expect((await gate.handover('finish', receipt.epoch)).phase).toBe('drained');
});

it('rejects stale handovers without draining the reclaimed lease or its connections', async () => {
  const { gate, host, h, hostState, net } = fixture();
  await gate.reclaim('boot', 0);
  await gate.handover('old', 1);
  await host.take(h, 'old', 2);
  hostState.drained = true;
  host.abort(h, 'old', 2);
  const current = await gate.reclaim('back', 2);
  const before = gate.counts();
  const quiesced = net.quiesced;
  const check = gate.run('wecom', assertCurrent => assertCurrent);
  await expect(gate.handover('old', 1)).rejects.toThrow();
  await expect(gate.handover('old', current.epoch)).rejects.toThrow();
  await expect(gate.handover('back', current.epoch)).rejects.toThrow();
  await expect(gate.handover('next', 1)).rejects.toThrow();
  expect(gate.phase()).toBe('local');
  expect(check).not.toThrow();
  expect(net.quiesced).toBe(quiesced);
  expect(gate.counts()).toEqual(before);
  expect((await gate.handover('next', current.epoch)).phase).toBe('drained');
  expect((await host.take(h, 'next', current.epoch + 1)).lease).toBeDefined();
  host.releaseRetired();
});

it('fences a failed reclaim, closes what started and returns to the prior holder state', async () => {
  const { gate, personal, net } = fixture();
  personal.wechat.startError = true;
  await expect(gate.reclaim('boot', 0)).rejects.toThrow('start failed');
  await settle(); await settle();
  expect(gate.phase()).toBe('idle');
  expect(gate.counts()).toMatchObject({ live: 0, inflight: 0 });
  expect([...net.live.values()].every(n => n === 0)).toBe(true);
  personal.wechat.startError = false;
  expect((await gate.reclaim('retry', 1)).epoch).toBe(2);
  expect(gate.phase()).toBe('local');
  expect((await gate.handover('finish', 2)).phase).toBe('drained');
});

it('lets inbound work queued during close finish and stops late sessions before releasing', async () => {
  const { gate, personal, lifecycle, net } = fixture();
  await gate.reclaim('boot', 0);
  const close = personal.dingtalk.close;
  let inbound = false;
  personal.dingtalk.close = async () => {
    await lifecycle.runWhileStarted(async () => { inbound = true; });
    await close();
  };
  const transfer = gate.handover('handoff', 1);
  await settle();
  expect(inbound).toBe(true);
  expect((await transfer).phase).toBe('drained');
  expect(net.quiesced).toBe(2);
});

it('awaits both personal and teammate sessions and leaves unrelated channels running', async () => {
  const done = deferred();
  const stopped: string[] = [];
  const jobs = ['wecom', 'wecom', 'dingtalk', 'wechat', 'feishu'].map((channel, i) => ({
    channel, async disposeAllSessions() {
      if (i === 1) await done.promise;
      stopped.push(channel);
    },
  }));
  let released = false;
  const drain = quiesceRegionalSessions(jobs).then(() => { released = true; });
  await settle();
  expect(released).toBe(false);
  expect(stopped).toEqual(['wecom', 'dingtalk', 'wechat']);
  done.resolve();
  await drain;
  expect(stopped.at(-1)).toBe('wecom');
});

it('requires confirmed teammate startup during reclaim and aborts on failure', async () => {
  const { gate } = fixture();
  gate.wrapTeammate('wecom', { im: {
    async init(strict?: boolean) { if (strict) throw new Error('not ready'); },
    async dispose() {},
  } }, () => 'teammate');
  await expect(gate.reclaim('boot', 0)).rejects.toThrow('not ready');
  await settle();
  expect(gate.phase()).toBe('idle');
  expect(gate.counts().live).toBe(0);
});

it.each(['wecom', 'dingtalk'] as const)('guards %s adds, personal replacements and reconnects until confirmed close', async platform => {
  const { gate, personal } = fixture();
  const calls: string[] = [];
  const teammate = () => gate.wrapTeammate(platform, { im: {
    async init() {}, async dispose() {},
    async setConfig({ botId }: { botId: string }) { calls.push(botId); },
    async saveCredentials({ appKey }: { appKey: string }) { calls.push(appKey); },
  } }, () => null);
  const add = (item: ReturnType<typeof teammate>, id: string) => platform === 'wecom'
    ? item.im.setConfig({ botId: id }) : item.im.saveCredentials({ appKey: id });
  const first = teammate();
  const other = teammate();
  await gate.reclaim('boot', 0);
  const old = personal[platform].identity()!;
  await expect(add(first, old)).rejects.toThrow();
  await add(first, 'taken');
  const owner = gate.personalOwnership(platform)!();
  expect(() => owner.reserveCredential('taken')).toThrow();
  owner.reserveCredential(old)();
  const confirm = owner.reserveCredential('new');
  await expect(add(other, old)).rejects.toThrow();
  await expect(add(other, 'new')).rejects.toThrow();
  confirm();
  await add(other, old);
  expect(calls).toEqual(['taken', old]);
  await first.im.dispose();
  owner.reserveCredential('taken')();
  expect((await gate.handover('handoff', 1)).phase).toBe('drained');
  expect(() => owner.reserveCredential('late')).toThrow();
});

it('drains admitted regional callbacks and fences late work while unrelated channels stay live', async () => {
  const { gate, host, h } = fixture();
  await gate.reclaim('boot', 0);
  const release = deferred();
  const seen: string[] = [];
  const checks: Array<() => void> = [];
  for (const channel of ['wecom', 'dingtalk', 'wechat']) {
    void gate.runInbound(channel, async check => {
      checks.push(check!);
      await release.promise;
      seen.push(channel);
    });
  }
  const transfer = gate.handover('handoff', 1);
  await settle();
  for (const check of checks) expect(check).toThrow();
  gate.runInbound('wecom', () => { seen.push('late'); });
  gate.runInbound('feishu', () => { seen.push('unrelated'); });
  expect(seen).toEqual(['unrelated']);
  expect(gate.counts()).toMatchObject({ inflight: 3, closes: 0 });
  await expect(host.take(h, 'handoff', 2)).rejects.toThrow();
  release.resolve();
  expect((await transfer).phase).toBe('drained');
  gate.runInbound('dingtalk', () => { seen.push('remote'); });
  expect(seen).toEqual(['unrelated', 'wecom', 'dingtalk', 'wechat']);
  expect(gate.counts().inflight).toBe(0);
});

it('retires local lease cleanly with abort receipt and retries through quarantine on unconfirmed close', async () => {
  const { gate, personal, host, h, hostState } = fixture();
  expect(gate.inspectBootEpoch()).toBe(0);
  await gate.reclaim('boot', 0);
  expect(gate.phase()).toBe('local');

  personal.wecom.fail = 1;
  await expect(gate.retireLocal()).rejects.toThrow('IM_TRANSPORT_CLOSE_UNCONFIRMED');
  expect(gate.phase()).toBe('quarantined');
  expect(gate.counts().live).toBe(1);

  await gate.retireLocal();
  expect(gate.phase()).toBe('idle');
  expect(gate.counts().live).toBe(0);
  expect(gate.inspectBootEpoch()).toBe(1);

  const next = await gate.reclaim('boot-2', 1);
  expect(next).toMatchObject({ epoch: 2, phase: 'active', holder: 'desktop' });
  expect((await gate.handover('handoff-2', 2)).phase).toBe('drained');
  await host.take(h, 'handoff-2', 3);
  host.active(h, 'handoff-2', 3);
  hostState.drained = true;
  host.retireCleanly();
});

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createSerializedConnectionLifecycle } from '../connectionLifecycle.js';
import { createHostWechatAuthorizationDelivery } from '../hostWechatAuthorization.js';
import { createRegionalClientProxy } from '../regionalClientBridge.js';
import { createRegionalClientGate, type RegionalPlatform } from '../regionalClientHandoff.js';
import { WECHAT_AUTHORIZATION_PUSH_CHANNEL } from '../regionalPushDelivery.js';

const roots: string[] = [];
afterEach(() => {
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('regionalClientBridge attached-mode yield and WeChat authorization proxy', () => {
  it('yields local WeCom/WeChat ownership on handover, proxies authorize/cancel via hostWechatAuthorization, and blocks reclaim on close failure', async () => {
    const profile = mkdtempSync(join(tmpdir(), 'regional-bridge-'));
    roots.push(profile);
    const streamAbort = new AbortController();
    const stream = { id: 'stream-bridge-1', signal: streamAbort.signal };
    const owner = { dataOwnerId: 'acct-bridge', ownerGeneration: 1 };
    const opened: string[] = [];
    const hostInvokes: string[] = [];
    const localCalls: string[] = [];
    let failWecomClose = false;

    const wechatAuth = createHostWechatAuthorizationDelivery({
      currentStream: () => stream,
      owner: () => owner,
      boundaryPending: () => false,
      isTrustedWindow: contents => (contents as { trusted?: boolean }).trusted !== false,
      async openExternal(url) {
        opened.push(url);
      },
    });

    const docAbort = new AbortController();
    const frame = {
      detached: false,
      destroyed: false,
      isDestroyed() { return this.destroyed; },
      send() { throw new Error('renderer frame must never receive auth URL'); },
    };
    const webContents = {
      trusted: true,
      destroyed: false,
      mainFrame: frame,
      isDestroyed() { return this.destroyed; },
    };

    const proxy = createRegionalClientProxy({
      captureDocument: doc => (doc === webContents ? { id: 'doc-bridge-1', signal: docAbort.signal } : null),
      openWindow: async () => ({ control: { assertCurrent() {} } }),
      isTrusted: doc => (doc as { trusted?: boolean }).trusted === true,
      frameOf: doc => (doc as { mainFrame?: typeof frame }).mainFrame ?? null,
      wechatAuthorization: wechatAuth,
      async invokeHost(channel, args, doc) {
        hostInvokes.push(`${channel}:${doc.id}:${JSON.stringify(args)}`);
        if (channel === 'wechatBot:authorize') {
          expect(wechatAuth.receive(WECHAT_AUTHORIZATION_PUSH_CHANNEL, {
            streamId: stream.id,
            document: doc.id,
            value: { url: 'https://ilinkai.weixin.qq.com/qr/bridge-1', attemptId: 'bridge-att-1', refreshed: false },
          }, owner)).toBe(true);
          return { started: true };
        }
        if (channel === 'wechatBot:cancel-authorization') return { ok: true };
        return { version: 1, workingDir: args[0], workingDirAvailable: true };
      },
    });

    const lifecycle = createSerializedConnectionLifecycle({
      startConnection: async () => undefined,
      stopConnection: async () => undefined,
      onStartError: () => undefined,
    });
    lifecycle.start();

    const makeTransport = (platform: RegionalPlatform, id: string) => ({
      platform,
      identity: () => id,
      async start() { localCalls.push(`start:${platform}`); },
      async close() {
        if (platform === 'wecom' && failWecomClose) throw new Error('wecom close refused');
        localCalls.push(`close:${platform}`);
      },
    });

    const gate = createRegionalClientGate();
    const guard = { assertCurrent() {}, assertDeliveryCurrent() {} };
    gate.enable({
      identity: { dataOwnerId: owner.dataOwnerId, realm: 'cn', ownerGeneration: owner.ownerGeneration, profile, instance: 'desktop' },
      lifetime: guard,
      control: { ...guard, assertConnectionCurrent() {}, peerInstance: 'host', connectionId: 'bridge-conn' },
      proxy,
      personal: [
        makeTransport('dingtalk', 'ding-1'),
        makeTransport('wecom', 'wecom-1'),
        makeTransport('wechat', 'personal'),
      ],
      imStarted: () => lifecycle.isStarted(),
      serialize: op => lifecycle.exclusive(op),
      quiesce: async () => { localCalls.push('quiesce'); },
    });

    const boot = await gate.reclaim('boot-1', 0);
    expect(gate.phase()).toBe('local');
    expect(gate.admits('wecom')).toBe(true);
    expect(gate.run('wecom', () => 'local-wecom-ok')).toBe('local-wecom-ok');

    failWecomClose = true;
    await expect(gate.handover('handoff-1', boot.epoch)).rejects.toThrow('IM_TRANSPORT_CLOSE_UNCONFIRMED');
    expect(gate.phase()).toBe('quarantined');
    expect(gate.admits('wecom')).toBe(false);
    expect(() => gate.assert('wecom')).toThrow('REGIONAL_IM_NOT_HELD');

    failWecomClose = false;
    const drained = await gate.handover('handoff-1', boot.epoch);
    expect(drained.phase).toBe('drained');
    expect(gate.phase()).toBe('remote');
    expect(gate.admits('wecom')).toBe(false);
    expect(() => gate.run('wecom', () => 'should-fail')).toThrow('REGIONAL_IM_NOT_HELD');

    const authResult = await gate.authorization('authorize', webContents, () => {
      throw new Error('local authorize must yield in remote phase');
    });
    expect(authResult).toEqual({ started: true });
    expect(opened).toEqual(['https://ilinkai.weixin.qq.com/qr/bridge-1']);
    expect(wechatAuth.size()).toBe(1);

    const cancelResult = await gate.authorization('cancel', webContents, () => {
      throw new Error('local cancel must yield in remote phase');
    });
    expect(cancelResult).toEqual({ ok: true });
    expect(wechatAuth.size()).toBe(0);

    const untrusted = { trusted: false, isDestroyed: () => false, mainFrame: frame };
    await expect(gate.authorization('authorize', untrusted, () => 'never')).rejects.toThrow('Regional IM window unavailable');
    expect(hostInvokes).toEqual([
      'wechatBot:authorize:doc-bridge-1:[]',
      'wechatBot:cancel-authorization:doc-bridge-1:[]',
    ]);
  });
});

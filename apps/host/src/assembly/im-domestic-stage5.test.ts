import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { createWecomIM, type IMHost } from '@cindy/im';
import { createDomesticImBindings } from './im-domestic-stage5.js';
import { createDomesticProviderCommands, type DomesticImChannel, type DomesticImPorts } from '../../../desktop/src/main/im/domesticImOperationsCore.js';
import type { DomesticProcess } from '../../../desktop/src/main/im/domesticImOwnershipCore.js';
import type { HostIpcBinding } from '../ipc-bindings/index.js';

function fixture(root?: string) {
  let owner = 'A';
  let hold = 1;
  let holder: DomesticProcess = 'desktop';
  const abort = new AbortController();
  const disk = new Map<string, string>();
  const cleaned: string[] = [];
  const screens: string[] = [];
  let connects = 0;
  let conflicts = 0;
  let closeDuringClear = false;
  const host: IMHost = {
    secrets: { read: key => disk.get(key) ?? null, write: (key, v) => { disk.set(key, v); return true; },
      remove: key => { disk.delete(key); }, isAvailable: () => true },
    ipc: { handle() {}, broadcast() {}, throwIpcError(code, msg): never { throw new Error(code + msg); } },
    paths: { feishuMediaDir: '' }, httpPostForm: async () => { throw new Error('unexpected HTTP'); },
  };
  const wecom = createDomesticProviderCommands('wecom', host, (ports, captureOwnership) => createWecomIM(ports, {
    captureOwnership, clientFactory: () => {
      const events = Object.assign(new EventEmitter(), { connect() {
        connects++;
        if (holder === 'desktop') conflicts++;
        queueMicrotask(() => events.emit('connected'));
      }, disconnect() {} });
      return events as never;
    },
  }));
  const runtime = {
    wecom, dingtalk: () => { if (closeDuringClear) owner = 'B'; return { ok: true }; },
    clearPersonalChannel: async (_platform, original, check) => {
      check();
      if (root) fs.writeFileSync(path.join(root, original, 'im-personal-channels.json'), '{}');
      cleaned.push(original);
    },
    wechat: { state: () => ({ bound: true }), authorize: async (_scope, opener) => {
      await opener('fixture-qr'); return { started: true };
    }, cancel() {}, unbind: async () => {}, setCompanion: async () => ({}), setSyncDesktopReplies: () => ({}),
      setLongTaskProcessingNotice: () => ({}), resetWorkingDirectory: () => ({}),
      setWorkingDirectory: () => ({}) },
    notifications: { getState: () => ({ configured: false, enabled: false }),
      test: async () => {}, saveAndTest: async () => ({ configured: true, enabled: true }),
      setEnabled: enabled => ({ configured: true, enabled }), clear: () => ({ configured: false, enabled: false }) },
  } satisfies DomesticImPorts;
  const routes = createDomesticImBindings({
    authority: { owner: () => owner, profileHoldGeneration: () => hold, captureLease: instance => ({
      ...instance, holder, signal: abort.signal, assertCurrent() { assert.equal(holder, 'host'); },
    }) },
    botFor: () => 'fixture', runtime: () => runtime,
    originalScreen: ctx => ctx ? async url => { screens.push(url); } : undefined,
  });
  const invoke = (channel: DomesticImChannel, args: unknown[] = [], screen = true) =>
    Promise.resolve(routes[channel](args, (screen ? {} : undefined) as Parameters<HostIpcBinding>[1]));
  return { routes, invoke, disk, cleaned, screens, count: () => [connects, conflicts],
    handoff: () => { holder = 'host'; hold++; }, switchDuringClear: () => { closeDuringClear = true; } };
}

test('all 25 bindings stay closed while Desktop owns the instance and do not kick its socket', async () => {
  const f = fixture();
  assert.equal(Object.keys(f.routes).length, 25);
  for (const key of Object.keys(f.routes) as DomesticImChannel[]) await assert.rejects(f.invoke(key), /UNSUPPORTED_CAPABILITY/);
  assert.deepEqual(f.count(), [0, 0]);
  assert.equal(f.disk.size, 0);
  f.handoff();
  const result = await f.invoke('wecomBot:set-config', [{ botId: 'fixture', secret: 'fixture-secret' }]);
  assert.equal((result as { botId: string }).botId, 'fixture');
  assert.deepEqual(f.count(), [1, 0]);
  assert.equal(f.disk.size, 2);
});

test('uses only the captured opener and sends no stale personal channel cleanup', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'domestic-clear-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const config = (owner: string) => path.join(root, owner, 'im-personal-channels.json');
  for (const owner of ['A', 'B']) {
    fs.mkdirSync(path.join(root, owner));
    fs.writeFileSync(config(owner), owner);
  }
  const f = fixture(root);
  f.handoff();
  await assert.rejects(f.invoke('wechatBot:authorize', [], false), /UNSUPPORTED_CAPABILITY/);
  assert.deepEqual(await f.invoke('wechatBot:authorize'), { started: true });
  assert.deepEqual(f.screens, ['fixture-qr']);
  assert.deepEqual(await f.invoke('dingtalkBot:clear'), { ok: true });
  f.switchDuringClear();
  await assert.rejects(f.invoke('dingtalkBot:clear'), /PRECONDITION_FAILED/);
  assert.deepEqual(f.cleaned, ['A']);
  assert.equal(fs.readFileSync(config('A'), 'utf8'), '{}');
  assert.equal(fs.readFileSync(config('B'), 'utf8'), 'B');
});

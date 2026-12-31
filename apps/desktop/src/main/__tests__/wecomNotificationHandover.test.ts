import { afterEach, expect, it, vi } from 'vitest';
import { ipcMain } from 'electron';
import { activateImAccountBoundary, deactivateImAccountBoundary } from '../im/accountBoundary';
import { callCloudManagement } from '../host-settings/managementCalls';
import { WecomGroupNotificationCore } from '../wecomGroupNotificationCore';
import {
  handoverWecomNotifications, initWecomGroupNotificationIpc, wecomNotificationPreferences,
  wecomNotificationPublisher, type NotificationDelegate,
} from '../wecomGroupNotification';

const local = vi.hoisted(() => ({ read: vi.fn(), write: vi.fn(), remove: vi.fn() }));
vi.mock('electron', () => ({ ipcMain: { handle: vi.fn() }, net: { fetch: vi.fn() } }));
vi.mock('../im/ownerScopedStorage', () => ({ ownerScopedImSecrets: local }));
vi.mock('../security/trustedAppRenderer', () => ({ assertTrustedAppRendererEvent: vi.fn() }));
vi.mock('../logger', () => ({ createLogger: () => ({ warn: vi.fn() }) }));

const url = 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=invalid-sample';
const key = 'wecom-group-webhook-url', flag = 'wecom-group-notification-enabled';
const response = () => Response.json({ errcode: 0 });
const signal = new AbortController().signal;

function service(fetch: () => Promise<Response>, initial = true) {
  const store = new Map<string, string>(initial ? [[key, url], [flag, 'true']] : []);
  const secrets = {
    read: (name: string) => store.get(name) ?? null,
    write(name: string, value: string) { store.set(name, value); return true; },
    remove: (name: string) => store.delete(name),
    removeConfirmed: (name: string) => { store.delete(name); return true; },
  };
  return { core: new WecomGroupNotificationCore(fetch, secrets), store, secrets };
}

afterEach(async () => {
  activateImAccountBoundary();
  await handoverWecomNotifications(undefined);
  vi.clearAllMocks();
});

it('routes both origins, preferences and scheduler to one owner and drains before transfer', async () => {
  const entered = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>();
  const fetch = vi.fn(async () => { entered.resolve(); await finish.promise; return response(); });
  const { core } = service(fetch);
  const invoke = vi.fn(async () => core.getState());
  const delegate: NotificationDelegate = {
    invoke, retire: vi.fn(() => core.drain()),
    publishMarkdown: text => core.publishMarkdown(text),
    inspectEnabledPreference: () => core.inspectEnabledPreference(),
    commitEnabledPreference: (value, options) => core.commitEnabledPreference(value, options),
  };
  initWecomGroupNotificationIpc();
  const channel = 'wecomGroupNotification:get-state';
  const ipc = vi.mocked(ipcMain.handle).mock.calls.find(([name]) => name === channel)![1];
  const event = {} as Parameters<typeof ipc>[0];
  const execution = { signal, assertCurrent() {}, prompt() {}, onCancel() {} };
  await handoverWecomNotifications(delegate);
  await ipc(event);
  await callCloudManagement(channel, [], execution);
  expect(invoke.mock.calls).toEqual([[channel, [], event], [channel, [], execution]]);
  const publish = wecomNotificationPublisher.publishMarkdown('a'.repeat(4001));
  await entered.promise;
  const before = wecomNotificationPreferences.inspectEnabledPreference();
  wecomNotificationPreferences.commitEnabledPreference(false, { expectedRevision: before.revision! });
  const moving = handoverWecomNotifications(null);
  expect(() => ipc(event)).toThrow();
  expect(delegate.retire).not.toHaveBeenCalled();
  finish.resolve();
  await expect(publish).rejects.toThrow('DISABLED');
  await moving;
  expect(delegate.retire).toHaveBeenCalledOnce();
  expect(fetch).toHaveBeenCalledOnce();
  await expect(wecomNotificationPublisher.publishMarkdown('late')).rejects.toThrow();
  expect(() => wecomNotificationPreferences.inspectEnabledPreference()).toThrow();
  expect(local.read).not.toHaveBeenCalled();
  expect(local.write).not.toHaveBeenCalled();
});

it('does not revive a cleared configuration after a late test acknowledgement', async () => {
  const entered = Promise.withResolvers<void>(), finish = Promise.withResolvers<Response>();
  const { core } = service(() => { entered.resolve(); return finish.promise; });
  const save = core.saveAndTest(url, 'fixture');
  await entered.promise;
  core.clear();
  finish.resolve(response());
  await expect(save).rejects.toThrow('CONFIG_CHANGED');
  expect(core.getState().configured).toBe(false);
});

it('leaves the disabled marker when URL deletion is denied', () => {
  const { core, store, secrets } = service(async () => response());
  core.setEnabled(false);
  secrets.removeConfirmed = name => {
    if (name === key) throw Object.assign(new Error('EPERM'), { code: 'EPERM' });
    return store.delete(name);
  };
  expect(() => core.clear()).toThrow('EPERM');
  expect(store.get(flag)).toBe('false');
  expect(core.getState().enabled).toBe(false);
});

it.each([false, true])('retains the previous binding on interrupted save with prior=%s', async prior => {
  const { core, store } = service(async () => response(), prior);
  if (prior) core.setEnabled(false);
  const initial = core.getState();
  await expect(core.saveAndTest(url + '-replacement', 'fixture', undefined, {
    signal, assertCurrent() { if (store.get(key)?.startsWith('{')) throw Error('revoked'); },
  })).rejects.toThrow('revoked');
  expect(core.getState()).toEqual(initial);
});

it('stops scheduled chunks after the original lease expires', async () => {
  let valid = true;
  const fetch = vi.fn(async () => { valid = false; return response(); });
  const { core } = service(fetch);
  await expect(core.publishMarkdown('a'.repeat(4001), {
    signal, assertCurrent() { if (!valid) throw Error('expired'); }, assertDelivery() {},
  })).rejects.toThrow('expired');
  expect(fetch).toHaveBeenCalledOnce();
  deactivateImAccountBoundary();
  await expect(core.publishMarkdown('retired')).rejects.toThrow();
});

import { buildAgentNetSharingInvitation } from '@cindy/agent-net/portable';
import { parseSettingsNavigationTarget } from '@cindy/maker-shared/settings-navigation';
import { readFileSync } from 'node:fs';
import ts from 'typescript';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { BrowserWindow } from 'electron';
import { isLocalPluginSnapshotId, isValidPluginResourceId } from '@cindy/plugin-protocol';

import {
  handleIncomingDeepLink, openMainWindowBillingTopUp, openMainWindowChatMessage, openMainWindowDeviceManagement,
  openMainWindowPluginEngineSettings, openMainWindowSession, sendWindowDeepLink, setDeepLinkMainWindow, takePendingDeepLink,
  type DeepLinkPayload,
} from '../../main/deepLink';
import { isDeepLinkProviderConnectId } from '../../shared/deepLinkSchemes';

vi.mock('electron', () => ({ app: { focus: vi.fn() }, BrowserWindow: class {} }));
vi.mock('../../main/logger', () => ({ createLogger: () => ({ info: vi.fn(), warn: vi.fn(), debug: vi.fn() }) }));

const source = readFileSync(new URL('../preload.ts', import.meta.url), 'utf8');
const start = source.indexOf('  onDeepLinkNavigate: (');
const end = source.indexOf('  takePendingDeepLink: (', start);
if (start < 0 || end <= start) throw new Error('onDeepLinkNavigate bridge not found');
const compiled = ts.transpileModule(`const bridge = {${source.slice(start, end)}};`, {
  compilerOptions: { target: ts.ScriptTarget.ES2022 },
}).outputText;

function connect() {
  let listener: ((payload: unknown) => void) | undefined;
  const bridge = new Function('parseSettingsNavigationTarget', 'fanOutDeepLinkNavigate', 'isDeepLinkProviderConnectId', 'isValidPluginResourceId', 'isLocalPluginSnapshotId', `${compiled}; return bridge;`)(
    parseSettingsNavigationTarget,
    (callback: (payload: unknown) => void) => {
      listener = callback;
      return () => { listener = undefined; };
    },
    isDeepLinkProviderConnectId,
    isValidPluginResourceId,
    isLocalPluginSnapshotId,
  ) as { onDeepLinkNavigate(callback: (payload: unknown) => void): () => void };
  const received: unknown[] = [];
  bridge.onDeepLinkNavigate((payload) => received.push(payload));
  const win = {
    isDestroyed: () => false,
    isMinimized: () => false,
    isVisible: () => true,
    setAlwaysOnTop: vi.fn(),
    moveTop: vi.fn(),
    focus: vi.fn(),
    show: vi.fn(),
    webContents: { isDestroyed: () => false, isLoading: () => false, send: (_channel: string, payload: unknown) => listener?.(payload) },
  } as unknown as BrowserWindow;
  setDeepLinkMainWindow(win);
  return { win, received, deliver: (payload: unknown) => listener?.(payload) };
}

afterEach(() => { setDeepLinkMainWindow(null); while (takePendingDeepLink() !== null) void 0; });

it('keeps the same device target for a running instance and a cold start', () => {
  const { received, deliver } = connect();
  const target = { type: 'settings', tab: 'remote-control', focusDeviceId: 'guest-42' };
  const url = 'cindy://devices/guest-42';
  handleIncomingDeepLink(url, 'second-instance');
  deliver({ ...target, focusDeviceId: 'guest&tab=other' });
  deliver({ ...target, tab: 'providers' });
  expect(received).toEqual([target]);
  setDeepLinkMainWindow(null);
  handleIncomingDeepLink(url, 'cold-start-argv');
  expect(takePendingDeepLink()).toEqual(target);
  expect(takePendingDeepLink()).toBeNull();
});

it('delivers the device management dialog through the live bridge and cold-start buffer', () => {
  const { received, deliver } = connect();
  openMainWindowDeviceManagement();
  const expected = { type: 'device-management' };
  expect(received).toEqual([expected]);
  deliver({ type: 'device-management', tab: 'activity' });
  expect(received).toEqual([expected, expected]);
  deliver({ type: 'settings', tab: 'unknown' });
  deliver({ type: 'settings', tab: 'remote-control', connect: 'codex' });
  expect(received).toEqual([expected, expected]);
  setDeepLinkMainWindow(null);
  openMainWindowDeviceManagement();
  expect(takePendingDeepLink()).toEqual(expected);
  expect(takePendingDeepLink()).toBeNull();
});

it('delivers cindy://settings/builtin-tools through the live bridge and cold-start buffer', () => {
  const { received } = connect();
  handleIncomingDeepLink('cindy://settings/builtin-tools', 'open-url');
  expect(received).toEqual([{ type: 'settings', tab: 'builtin-tools' }]);
  setDeepLinkMainWindow(null);
  handleIncomingDeepLink('cindy://settings/builtin-tools', 'argv');
  expect(takePendingDeepLink()).toEqual({ type: 'settings', tab: 'builtin-tools' });
});

it('delivers cindy://settings/im-bot with group and app through the live bridge and cold-start buffer and drops invalid imApp', () => {
  const { received, deliver } = connect();
  const expected = { type: 'settings', tab: 'im-bot', imGroup: 'cindy', imApp: 'feishu' };
  handleIncomingDeepLink('cindy://settings/im-bot?group=cindy&app=feishu', 'open-url');
  deliver({ type: 'settings', tab: 'im-bot', imGroup: 'cindy', imApp: 'invalid-app' });
  deliver({ type: 'settings', tab: 'remote-control', imApp: 'feishu' });
  expect(received).toEqual([expected]);
  setDeepLinkMainWindow(null);
  handleIncomingDeepLink('cindy://settings/im-bot?group=cindy&app=feishu', 'argv');
  expect(takePendingDeepLink()).toEqual(expected);
  expect(takePendingDeepLink()).toBeNull();
});

it('delivers cindy://plugins links through the live bridge and cold-start buffer', () => {
  const { received } = connect();
  handleIncomingDeepLink('cindy://plugins/my-browser', 'open-url');
  handleIncomingDeepLink('cindy://plugins', 'open-url');
  expect(received).toEqual([{ type: 'installed-plugin', ghostId: 'my-browser' }, { type: 'installed-plugin' }]);
  setDeepLinkMainWindow(null);
  handleIncomingDeepLink('cindy://plugins/my-browser', 'argv');
  expect(takePendingDeepLink()).toEqual({ type: 'installed-plugin', ghostId: 'my-browser' });
});

describe('Agent Island click id across the preload deep-link bridge', () => {
  it('preserves a remote task and message through live delivery and cold start', () => {
    const href = 'cindy://session/same?device=other-mac&message=m-1';
    const expected = { type: 'session', id: 'same', deviceId: 'other-mac', messageClientId: 'm-1' };
    const { received } = connect();
    handleIncomingDeepLink(href, 'open-url');
    expect(received).toEqual([expected]);
    setDeepLinkMainWindow(null);
    handleIncomingDeepLink(href, 'argv');
    expect(takePendingDeepLink()).toEqual(expected);
    expect(takePendingDeepLink()).toBeNull();
  });

  it('carries the click id main put on a loaded main window session entry', () => {
    const { received } = connect();
    openMainWindowSession('lane-1', { islandEntryId: '42' });
    openMainWindowSession('plain-1');
    expect(received).toEqual([
      { type: 'session', id: 'lane-1', islandEntryId: '42' },
      { type: 'session', id: 'plain-1' },
    ]);
  });

  it('drops a malformed click id but still navigates', () => {
    const { received, deliver } = connect();
    deliver({ type: 'session', id: 's', islandEntryId: 'x'.repeat(33) });
    deliver({ type: 'session', id: 's', islandEntryId: 'abc' });
    deliver({ type: 'session', id: 's', islandEntryId: 7 });
    deliver({ type: 'session', id: 's', messageClientId: 'm-1', islandEntryId: '9' });
    expect(received).toEqual([
      { type: 'session', id: 's' },
      { type: 'session', id: 's' },
      { type: 'session', id: 's' },
      { type: 'session', id: 's', messageClientId: 'm-1', islandEntryId: '9' },
    ]);
  });
});

describe('public plugin entry through the production bridge', () => {
  const pluginId = 'c123456789012345678901234';
  const href = `cindy://plugin/${pluginId}`;
  const expected = { type: 'plugin', pluginId };

  it('delivers a live wake-up and retains the intent for exactly one consumer', () => {
    const { received } = connect();
    handleIncomingDeepLink(href, 'open-url');
    expect(received).toEqual([expected]);
    expect(takePendingDeepLink()).toEqual(expected);
    expect(takePendingDeepLink()).toBeNull();
  });

  it('retains the last plugin during login and cold start until the mount pull', () => {
    connect();
    handleIncomingDeepLink('cindy://plugin/c223456789012345678901234', 'open-url');
    handleIncomingDeepLink(href, 'open-url');
    expect(takePendingDeepLink()).toEqual(expected);
    expect(takePendingDeepLink()).toBeNull();
    setDeepLinkMainWindow(null);
    handleIncomingDeepLink(href, 'argv');
    expect(takePendingDeepLink()).toEqual(expected);
    expect(takePendingDeepLink()).toBeNull();
  });

  it('drops invalid plugin identifiers and projects only the navigation fields', () => {
    const { received, deliver } = connect();
    for (const pluginId of [undefined, null, 7, '', 'cindy-github', '../file', 'c123?install=true']) {
      deliver({ type: 'plugin', pluginId });
    }
    expect(received).toEqual([]);
    deliver({ ...expected, install: true, url: 'https://untrusted.example.test' });
    expect(received).toEqual([expected]);
  });
});

it('delivers device-bound settings through the live bridge and cold-start buffer', () => {
  const { received, deliver } = connect();
  const href = 'cindy://settings-link/appearance?device=computer-a&query=font';
  const expected = { type: 'settings-navigation', target: { tab: 'appearance', deviceId: 'computer-a', query: 'font' } };
  handleIncomingDeepLink(href, 'open-url');
  expect(received).toEqual([expected]);
  deliver({ type: 'settings-navigation', target: { ...expected.target, command: 'run' } });
  expect(received).toEqual([expected]);
  setDeepLinkMainWindow(null);
  handleIncomingDeepLink(href, 'argv');
  expect(takePendingDeepLink()).toEqual(expected);
});

it('delivers plugin-engine-settings through the live preload bridge and rejects malformed keys', () => {
  const { received, deliver } = connect();
  const validKeys = [
    '_root__cindy-antigravity-acp:agy',
    'cindy-antigravity-acp:agy',
    '_ns__local__cindy-antigravity-acp:agy',
    '_ns__xd__my-engine:harness-1',
    '_ns__a__foo:bar',
  ];
  for (const engineKey of validKeys) {
    expect(openMainWindowPluginEngineSettings(engineKey)).toBe(true);
  }
  deliver({ type: 'plugin-engine-settings', engineKey: '_root__cindy-antigravity-acp:agy', extra: 'drop-me' });
  for (const engineKey of [
    undefined,
    null,
    42,
    '',
    'cindy-antigravity-acp',
    ':agy',
    '_root__cindy-antigravity-acp:',
    '_root__cindy-antigravity-acp:1bad',
    '../escape:agy',
    '_root__cindy-antigravity-acp:agy?tab=general',
    '_ns__bad_ns__plugin:agy',
    '_root__cindy-antigravity-acp:agy:extra',
  ]) {
    deliver({ type: 'plugin-engine-settings', engineKey });
  }
  expect(received).toEqual([
    ...validKeys.map((engineKey) => ({ type: 'plugin-engine-settings', engineKey })),
    { type: 'plugin-engine-settings', engineKey: '_root__cindy-antigravity-acp:agy' },
  ]);
});

it('delivers cindy://ask links through the live bridge and cold-start buffer and drops malformed payloads', () => {
  const { received, deliver } = connect();
  const url = 'cindy://ask?plugin=workforce-ai-analysis&namespace=xd&prompt=headcount%20summary';
  const expected = {
    type: 'ask',
    plugin: 'workforce-ai-analysis',
    namespace: 'xd',
    prompt: 'headcount summary',
  };
  handleIncomingDeepLink(url, 'open-url');
  expect(takePendingDeepLink()).toEqual(expected);
  deliver({ type: 'ask', plugin: 'cindy-github', namespace: null, extra: 'drop' });
  deliver({ type: 'ask' });
  deliver({ type: 'ask', plugin: '../escape', prompt: 'hi' });
  deliver({ type: 'ask', namespace: 'xd', prompt: 'hi' });
  deliver({ type: 'ask', prompt: 'x'.repeat(2001) });
  deliver({ type: 'ask', prompt: 'bad\x00char' });
  expect(received).toEqual([
    expected,
    { type: 'ask', plugin: 'cindy-github', namespace: null },
  ]);
  setDeepLinkMainWindow(null);
  handleIncomingDeepLink(url, 'argv');
  expect(takePendingDeepLink()).toEqual(expected);
  expect(takePendingDeepLink()).toBeNull();
});

describe('preload onDeepLinkNavigate parity with main DeepLinkPayload', () => {
  type EmittedDeepLink = Exclude<DeepLinkPayload, { type: 'focus' }>;
  type SettingsPayload = Extract<EmittedDeepLink, { type: 'settings' }>;
  type RequiredFields<T> = { [K in keyof T]-?: Exclude<T[K], undefined> };
  type OptionalKeys<T> = { [K in keyof T]-?: undefined extends T[K] ? K : never }[keyof T];
  type EmittedSettingsTab = Exclude<SettingsPayload['tab'], 'model-groups'>;
  type ExhaustiveCases = {
    [K in EmittedDeepLink['type']]: K extends 'settings'
      ? readonly SettingsPayload[]
      : readonly [RequiredFields<Extract<EmittedDeepLink, { type: K }>>, ...Extract<EmittedDeepLink, { type: K }>[]];
  };

  const uuidA = '11111111-1111-4111-8111-111111111111';
  const uuidB = '22222222-2222-4222-8222-222222222222';
  const uuidC = '33333333-3333-4333-8333-333333333333';
  const token43 = 'A'.repeat(43);
  const realSharedTaskLink = buildAgentNetSharingInvitation({
    v: 2, kind: 'shared-task', invitation: token43, networkId: 'net-1',
    rootPublicKey: 'A'.repeat(43), resourceId: 'task-1', hostDeviceId: 'dev-1', region: 'global',
  }, 'https://relay.example.test');

  const settingsByTab: Record<EmittedSettingsTab, SettingsPayload> = {
    'voice-input': { type: 'settings', tab: 'voice-input' },
    providers: { type: 'settings', tab: 'providers' },
    billing: { type: 'settings', tab: 'billing' },
    'remote-control': { type: 'settings', tab: 'remote-control' },
    'builtin-tools': { type: 'settings', tab: 'builtin-tools' },
    'im-bot': { type: 'settings', tab: 'im-bot' },
  };
  const settingsOptionalFields: Record<OptionalKeys<SettingsPayload>, SettingsPayload> = {
    connect: { type: 'settings', tab: 'providers', connect: 'codex' },
    focusDeviceId: { type: 'settings', tab: 'remote-control', focusDeviceId: 'dev-42' },
    intent: { type: 'settings', tab: 'billing', intent: 'topup' },
    imGroup: { type: 'settings', tab: 'im-bot', imGroup: 'cindy' },
    imApp: { type: 'settings', tab: 'im-bot', imApp: 'feishu' },
  };
  const exhaustiveCases: ExhaustiveCases = {
    'chat-invite': [{ type: 'chat-invite', token: token43 }],
    'chat-invite-malformed': [{ type: 'chat-invite-malformed' }],
    'public-group': [{ type: 'public-group', address: 'makers-club' }],
    'shared-task-join': [
      { type: 'shared-task-join', invitation: token43, server: 'https://relay.example.test', link: realSharedTaskLink },
      { type: 'shared-task-join', invitation: token43, server: 'https://relay.example.test' },
    ],
    'provider-share-join': [{ type: 'provider-share-join', link: 'cindy://provider-share/abc' }],
    plugin: [{ type: 'plugin', pluginId: 'c123456789012345678901234' }],
    'local-plugin-share': [{ type: 'local-plugin-share', snapshotId: 'A'.repeat(32) }],
    session: [{ type: 'session', id: 'sess-1', deviceId: 'dev-1', messageClientId: 'msg-1', islandEntryId: '42' }],
    'chat-message': [
      { type: 'chat-message', groupId: uuidA, messageId: uuidB, threadRootId: uuidC, conversationKind: 'direct' },
      { type: 'chat-message', groupId: uuidA, messageId: uuidB },
    ],
    project: [{ type: 'project', workingDir: '/workspace/demo' }],
    'new-session': [{ type: 'new-session', workingDir: '/workspace/demo' }],
    'share-import': [{ type: 'share-import', filePath: '/tmp/export.cshare' }],
    'provider-import': [{ type: 'provider-import', importId: 'import-1' }],
    settings: [...Object.values(settingsByTab), ...Object.values(settingsOptionalFields)],
    'installed-plugin': [{ type: 'installed-plugin', ghostId: 'my-browser' }, { type: 'installed-plugin' }],
    ask: [{ type: 'ask', plugin: 'my-plugin', namespace: 'org-a', prompt: 'run check' }],
    'gift-card': [{ type: 'gift-card', code: 'ABCDEFGHJKMNPQRT' }],
    'settings-navigation': [{ type: 'settings-navigation', target: { tab: 'im-bot', deviceId: 'dev-1' }, orgImConnect: 'wecom' }],
    'plugin-engine-settings': [{ type: 'plugin-engine-settings', engineKey: '_root__cindy-antigravity-acp:agy' }],
    'device-management': [{ type: 'device-management' }],
  };

  it('forwards every DeepLinkPayload variant and optional field intact across live bridge and main senders', () => {
    const { win, received } = connect();
    const expected = Object.values(exhaustiveCases).flat();
    for (const [key, payload] of Object.entries(settingsOptionalFields) as Array<[OptionalKeys<SettingsPayload>, SettingsPayload]>) {
      expect(payload[key]).toBeDefined();
    }
    for (const payload of expected) expect(sendWindowDeepLink(win, payload)).toBe(true);
    expect(received).toEqual(expected);

    received.length = 0;
    openMainWindowBillingTopUp();
    openMainWindowChatMessage(uuidA, uuidB, undefined, 'direct');
    openMainWindowChatMessage(uuidA, uuidB);
    expect(received).toEqual([
      { type: 'settings', tab: 'billing', intent: 'topup' },
      { type: 'chat-message', groupId: uuidA, messageId: uuidB, conversationKind: 'direct' },
      { type: 'chat-message', groupId: uuidA, messageId: uuidB },
    ]);
  });

  it.each([
    ['conversationKind', { type: 'chat-message', groupId: uuidA, messageId: uuidB, conversationKind: 'group' }],
    ['billing intent value', { type: 'settings', tab: 'billing', intent: 'redeem' }],
    ['intent on non-billing tab', { type: 'settings', tab: 'providers', intent: 'topup' }],
    ['unemitted settings tab', { type: 'settings', tab: 'model-groups' }],
    ['shared-task-join link', { type: 'shared-task-join', invitation: token43, server: 'https://relay.example.test', link: '' }],
  ])('rejects invalid %s', (_label, payload) => {
    const { received, deliver } = connect();
    deliver(payload);
    expect(received).toEqual([]);
  });
});

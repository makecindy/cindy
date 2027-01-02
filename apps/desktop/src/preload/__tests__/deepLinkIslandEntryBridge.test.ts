import { parseSettingsNavigationTarget } from '@cindy/maker-shared/settings-navigation';
import { readFileSync } from 'node:fs';
import ts from 'typescript';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { BrowserWindow } from 'electron';
import { isValidPluginResourceId } from '@cindy/plugin-protocol';
import { isDataOwnerPushStamp } from '../../shared/dataOwnerPush';

import { handleIncomingDeepLink, openMainWindowDeviceManagement, openMainWindowPluginEngineSettings, openMainWindowSession, openMainWindowSettingsNavigation, setDeepLinkMainWindow, takePendingDeepLink, takePendingDeepLinkFromRenderer } from '../../main/deepLink';
import { commitVolatileAppSession } from '../../main/appSessionState';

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
  const bridge = new Function('parseSettingsNavigationTarget', 'fanOutDeepLinkNavigate', 'isDeepLinkProviderConnectId', 'isValidPluginResourceId', 'isDataOwnerPushStamp', `${compiled}; return bridge;`)(
    parseSettingsNavigationTarget,
    (callback: (payload: unknown) => void) => {
      listener = callback;
      return () => { listener = undefined; };
    },
    () => false,
    isValidPluginResourceId,
    isDataOwnerPushStamp,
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
    webContents: { mainFrame: {}, isLoading: () => false, send: (_channel: string, payload: unknown) => listener?.(payload) },
  } as unknown as BrowserWindow;
  commitVolatileAppSession('cloud', 'fixture-owner');
  setDeepLinkMainWindow(win);
  takePendingDeepLinkFromRenderer({ sender: win.webContents, senderFrame: win.webContents.mainFrame });
  return { received, deliver: (payload: unknown) => listener?.(payload) };
}

afterEach(() => setDeepLinkMainWindow(null));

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

it.each(['wecom', 'dingtalk'] as const)('preserves valid ownerStamp on %s settings-navigation and drops malformed ownerStamp payloads', (provider) => {
  const { received, deliver } = connect();
  const target = { deviceId: 'dev-1', tab: 'im-bot' as const, section: provider };
  const ownerStamp = { dataOwnerId: 'owner-1', ownerGeneration: 3 };
  deliver({ type: 'settings-navigation', target, orgImConnect: provider, ownerStamp });
  deliver({ type: 'settings-navigation', target, orgImConnect: provider, ownerStamp: { dataOwnerId: 123, ownerGeneration: 3 } });
  deliver({ type: 'settings-navigation', target, orgImConnect: provider, ownerStamp: { dataOwnerId: 'owner-1', ownerGeneration: -1 } });
  openMainWindowSettingsNavigation(target, undefined, { orgImConnect: provider });
  expect(received).toEqual([
    { type: 'settings-navigation', target, orgImConnect: provider, ownerStamp },
    { type: 'settings-navigation', target, orgImConnect: provider },
  ]);
});

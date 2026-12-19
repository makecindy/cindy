// @vitest-environment jsdom
import { MAKER_EVENT_BATCH_CHANNEL } from '@cindy/device-link';
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { i18n } from '@/i18n';
import { SessionImageOmissionNotice } from '@/session/SessionImageOmissionNotice';
import { remoteSessionStore } from '@/session/remoteSessionStore';
import type { RemoteSession } from '@/session/types';

vi.mock('react-native', async () => {
  const { createElement } = await import('react');
  const view = (tag: string) => ({ children, accessibilityLiveRegion, accessibilityRole, accessibilityLabel, onPress, testID }: {
    children?: ReactNode;
    accessibilityLiveRegion?: string;
    accessibilityRole?: string;
    accessibilityLabel?: string;
    onPress?: () => void;
    testID?: string;
  }) => createElement(tag, {
    role: accessibilityRole, 'aria-live': accessibilityLiveRegion, 'aria-label': accessibilityLabel,
    'data-testid': testID, onClick: onPress,
  }, children);
  return { Platform: { OS: 'android', select: (values: Record<string, unknown>) => values.android ?? values.default },
    View: view('div'), Text: view('span'), Pressable: view('button'),
    StyleSheet: { create: (s: unknown) => s, hairlineWidth: 1 },
  };
});
vi.mock('@/components/AppText', async () => ({ Text: (await import('react-native')).Text }));
vi.mock('lucide-react-native', () => ({ CircleAlert: () => null, Info: () => null, X: () => null }));
vi.mock('@/theme', async () => {
  const { lightColors } = await import('@/theme/tokens');
  return { useTheme: () => ({ colors: lightColors }), useThemedStyles: (make: (colors: typeof lightColors) => unknown) => make(lightColors) };
});

const attachmentMessage = 'Image "sample.png" was omitted because its data is invalid. Send a replacement image if needed. Your text was retained.';
const omitted = { type: 'error', data: { isTerminal: false, reason: 'image-attachment-omitted', message: attachmentMessage, imageOmissionId: 1 } };
const start = { type: 'status', data: { isRunning: true } };
const done = { type: 'done', data: {} };
const persistedTerminal = { type: 'error', data: {
  ...omitted.data, isTerminal: true, message: 'A terminal request format failure',
} };
const text = '有图片未传给模型。需要的话，请重新添加。';
const session = (id: string): RemoteSession => ({
  id, userId: 'fixture-owner', title: id, workingDir: '/synthetic',
  workspaceKind: 'project', model: 'claude', effort: 'medium', permissionMode: 'default', fastMode: false,
  status: 'active', agentKind: 'cc', userSendAt: null,
  createdAt: '2026-12-17T00:00:00.000Z', updatedAt: '2026-12-17T00:00:00.000Z',
});

let root: Root;
let container: HTMLDivElement;
beforeEach(async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  await i18n.changeLanguage('zh-CN');
  remoteSessionStore.clear();
  remoteSessionStore.setDeviceIdentity([{ deviceId: 'canonical-a', name: 'Work computer' }, { deviceId: 'host-b', name: 'Other computer' }]);
  remoteSessionStore.setDeviceSessions('host-a', 'Work computer', [session('a')]);
  remoteSessionStore.setDeviceSessions('host-b', 'Other computer', [session('b')]);
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  remoteSessionStore.clear();
});

function view(task = 'a', host = 'host-a') {
  act(() => root.render(<SessionImageOmissionNotice sessionId={task} deviceId={host} />));
}

function push(event: Record<string, unknown>, opts: {
  task?: string; host?: string; seq?: number; runtime?: string; persistId?: string; batch?: boolean; listMessage?: boolean;
} = {}) {
  const { task = 'a', host = 'host-a', seq = 1, runtime = 'runtime', persistId, batch, listMessage } = opts;
  const payload = { sessionId: task, persistId, listMessage, event: {
    hostTurn: { runtime, seq }, source: 'claude-code', ...event,
  } };
  act(() => remoteSessionStore.applyRemotePush(host, batch ? MAKER_EVENT_BATCH_CHANNEL : 'maker:event',
    batch ? { sessionId: task, events: [payload] } : payload));
}

function notice() {
  return container.querySelector('[data-testid="session.imageOmissionNotice"]');
}

it('announces the accepted input once without claiming an image count, showing filenames or offering retry', () => {
  view();
  push(start);
  expect(notice()).toBeNull();
  push(omitted, { batch: true });
  const shown = notice();
  push({ ...omitted, data: { ...omitted.data, message: attachmentMessage.replace('sample.png', 'second.png') } }, { batch: true });
  expect(notice()).toBe(shown);
  expect(notice()?.textContent).toBe(text);
  expect(notice()?.getAttribute('aria-live')).toBe('polite');
  expect(notice()?.getAttribute('role')).toBe('alert');
  expect(container.textContent).not.toContain('sample.png');
  expect(container.textContent).not.toContain('second.png');
  expect(container.querySelectorAll('button')).toHaveLength(1);
  expect(container.querySelector('button')?.getAttribute('aria-label')).toBe(i18n.t('session.tail.dismissNotice'));
  expect(remoteSessionStore.getSessionRunStatus('a')).toMatchObject({ isRunning: true, reconnectAttempt: null });
  expect(remoteSessionStore.getSessionRunStatus('a').terminalError).toBeFalsy();
  push(done);
  expect(notice()?.textContent).toBe(text);
  expect(remoteSessionStore.getSessionRunStatus('a').isRunning).toBe(false);
});

it('deduplicates within a turn after dismissal and clears the previous notice on a new turn', () => {
  view();
  push(start);
  push(omitted);
  const first = notice();
  expect(first?.textContent).toBe(text);
  push(omitted, { batch: true });
  expect(notice()).toBe(first);
  act(() => container.querySelector('button')!.click());
  expect(notice()).toBeNull();
  push(omitted, { host: 'canonical-a' });
  push(omitted);
  push(done);
  push(omitted);
  expect(notice()).toBeNull();
  push(start, { seq: 2 });
  push(omitted, { seq: 1 });
  expect(notice()).toBeNull();
  push(omitted, { seq: 2 });
  expect(notice()?.textContent).toBe(text);
  push(done, { seq: 2 });
  push(start, { seq: 3 });
  expect(notice()).toBeNull();
});

it('scopes the notice to current task and owning host aliases, not the active pane’s prior task', () => {
  view('b', 'host-b');
  push(start);
  push(omitted);
  expect(notice()).toBeNull();
  view('a', 'host-b');
  expect(notice()).toBeNull();
  view('a', 'canonical-a');
  expect(notice()?.textContent).toBe(text);
  view('b', 'host-b');
  push(omitted, { task: 'a', host: 'host-b' });
  expect(notice()).toBeNull();
  act(() => remoteSessionStore.clear());
  view('a', 'host-a');
  expect(notice()).toBeNull();
});

it('ignores raw, unstamped, stale-runtime, cross-source, background, list-only and unrelated warnings', () => {
  view();
  push(start);
  push({ ...omitted, source: 'codex' });
  push({ ...omitted, turnScope: 'background' });
  push({ ...omitted, hostTurn: undefined });
  push(omitted, { runtime: 'unbound' });
  push(omitted, { listMessage: true });
  push({ type: 'error', data: { isTerminal: false, message: attachmentMessage } });
  for (const id of [undefined, 0, -1, 1.5, '1', Infinity]) {
    push({ ...omitted, data: { ...omitted.data, imageOmissionId: id } });
  }
  push({ type: 'error', data: { isTerminal: false, reason: 'other-warning', message: attachmentMessage } });
  push({ type: 'text', data: { text: attachmentMessage } });
  expect(notice()).toBeNull();
});

it('does not displace genuine reconnect and never turns terminal or retried errors into omission notices', () => {
  view();
  push(start);
  push({ type: 'error', data: { ...omitted.data, willRetry: true, message: 'Reconnecting... 1/3' } });
  expect(remoteSessionStore.getSessionRunStatus('a').reconnectAttempt).toEqual({ attempt: 1, maxAttempts: 3 });
  expect(notice()).toBeNull();
  push(omitted);
  expect(notice()?.textContent).toBe(text);
  expect(remoteSessionStore.getSessionRunStatus('a').reconnectAttempt).toEqual({ attempt: 1, maxAttempts: 3 });
  push(done);
  push(start, { seq: 2 });
  push(persistedTerminal, { seq: 2, persistId: 'terminal' });
  expect(notice()).toBeNull();
  expect(remoteSessionStore.getSessionRunStatus('a')).toMatchObject({
    isRunning: false, terminalError: { clientId: 'terminal', message: 'A terminal request format failure' },
  });
});

it('hides an old-host warning immediately after current task ownership changes', () => {
  view();
  push(start);
  push(omitted);
  expect(notice()?.textContent).toBe(text);
  act(() => remoteSessionStore.setDeviceSessions('host-b', 'Other computer', [
    session('b'), { ...session('a'), updatedAt: '2026-12-17T00:00:05.000Z' },
  ]));
  expect(remoteSessionStore.getSessions().find(row => row.id === 'a')?.deviceLinkDeviceId).toBe('host-b');
  expect(notice()).toBeNull();
  view('a', 'host-b');
  expect(notice()).toBeNull();
});

it('shows a newly accepted steer omission within the same turn, but does not revive an older input', () => {
  view();
  push(start);
  push(omitted);
  expect(notice()?.textContent).toBe(text);
  act(() => container.querySelector('button')!.click());
  expect(notice()).toBeNull();
  const later = { ...omitted, data: { ...omitted.data, imageOmissionId: 2 } };
  push(later, { batch: true });
  expect(notice()?.textContent).toBe(text);
  act(() => container.querySelector('button')!.click());
  push(omitted);
  push(later);
  expect(notice()).toBeNull();
});

it('does not revive a dismissed notice when the same completed turn start is delivered again', () => {
  view();
  push(start);
  push(omitted);
  expect(notice()?.textContent).toBe(text);
  act(() => container.querySelector('button')!.click());
  push(done);
  push(start, { batch: true });
  push(omitted, { batch: true });
  expect(notice()).toBeNull();
});

it('allows a restarted verified host runtime to use a fresh omission sequence and ignores the retired runtime', () => {
  view();
  push(start);
  const old = { ...omitted, data: { ...omitted.data, imageOmissionId: 40 } };
  push(old);
  expect(notice()?.textContent).toBe(text);
  act(() => container.querySelector('button')!.click());
  push(done);
  push(start, { runtime: 'restarted', seq: 1 });
  push(old, { runtime: 'runtime', seq: 1 });
  expect(notice()).toBeNull();
  push(omitted, { runtime: 'restarted', seq: 1 });
  expect(notice()?.textContent).toBe(text);
  act(() => container.querySelector('button')!.click());
  push(start, { runtime: 'runtime', seq: 1 });
  push(old, { runtime: 'runtime', seq: 1 });
  expect(notice()).toBeNull();
});

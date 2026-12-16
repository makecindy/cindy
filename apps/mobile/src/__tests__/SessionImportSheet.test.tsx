// @vitest-environment jsdom
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { MountOnFirstOpen } from '@/session/MountOnFirstOpen';
import { SessionImportSheet } from '@/session/SessionImportSheet';

const link = vi.hoisted(() => ({ openLink: vi.fn(), invoke: vi.fn() }));
vi.mock('@/device-link/useDeviceLinkActions', () => ({ useDeviceLinkActions: () => link }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en' } }) }));
vi.mock('react-native', () => ({
  View: 'div', StyleSheet: { create: (styles: unknown) => styles },
  Pressable: ({ onPress, disabled, children }: { onPress(): void; disabled: boolean; children: ReactNode }) =>
    <button disabled={disabled} onClick={onPress}>{children}</button>,
}));
vi.mock('react-native-svg', () => ({ default: 'svg', G: 'g', Path: 'path' }));
vi.mock('lucide-react-native', () => ({ Check: 'i', CircleCheck: 'i', CircleX: 'i', Clock: 'i', TriangleAlert: 'i' }));
vi.mock('@/components/AppText', () => ({ Text: ({ children }: { children: ReactNode }) => <span>{children}</span>, TextInput: 'input' }));
vi.mock('@/components/MobilePrimitives', () => ({ MainWindowActionButton: () => null }));
vi.mock('@/components/MobileAgentMark', () => ({ MobileAgentMark: () => null }));
vi.mock('@/theme', () => ({ useTheme: () => ({ colors: {} }), useThemedStyles: () => ({}), iconSize: {}, iconStroke: {} }));
vi.mock('@/session/CompanionSheet', () => ({
  CompanionSheet: ({ visible, children }: { visible: boolean; children: ReactNode }) => visible ? children : null,
}));

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const open = vi.fn();
const resource = (data: unknown) => ({ blocks: [{ primitive: 'session-import', data }] });
const scan = resource({ kind: 'scan', candidates: [] });
const job = (id: string, running = true) => resource({
  kind: 'job', requestId: id, status: running ? 'running' : 'done',
  items: [{ key: id, title: id, source: 'codex', status: running ? 'queued' : 'ready', sessionId: running ? null : id }],
});
let root: Root;
let container: HTMLDivElement;
const show = (visible: boolean) => act(async () => {
  root.render(<MountOnFirstOpen open={visible}>{() => <SessionImportSheet visible={visible}
    deviceId="pc" deviceName="Computer" online onOpenSession={open} onClose={() => {}} />}</MountOnFirstOpen>);
});
const tick = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
beforeEach(() => {
  vi.useFakeTimers();
  container = document.createElement('div');
  root = createRoot(container);
  link.openLink.mockReset().mockResolvedValue(undefined);
  link.invoke.mockReset().mockResolvedValueOnce(job('first')).mockResolvedValueOnce(scan);
  open.mockClear();
});
afterEach(() => {
  act(() => root.unmount());
  vi.useRealTimers();
});

it('pauses progress reads while closed and resumes the same import on reopen', async () => {
  link.invoke.mockImplementation(async () => job('first'));
  await show(true);
  await show(false);
  for (let i = 0; i < 5; i++) await tick(1000);
  expect(link.openLink).toHaveBeenCalledTimes(2);
  expect(link.invoke).toHaveBeenCalledTimes(2);
  link.invoke.mockResolvedValueOnce(job('first', false)).mockResolvedValueOnce(scan);
  await show(true);
  expect(container.querySelector('button')?.disabled).toBe(false);
  await tick(1000);
  expect(link.invoke).toHaveBeenCalledTimes(4);
});

it('ignores a late progress result when reopening onto a different import', async () => {
  let finish!: (value: unknown) => void;
  link.invoke.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }))
    .mockResolvedValueOnce(job('second')).mockResolvedValueOnce(scan).mockResolvedValueOnce(job('second', false));
  await show(true);
  await tick(1000);
  await show(false);
  await show(true);
  expect(container.textContent).toContain('second');
  await act(async () => finish(job('first', false)));
  expect(container.textContent).toContain('second');
  await tick(1000);
  act(() => container.querySelector('button')?.click());
  expect(open).toHaveBeenCalledWith('second');
});

it('does not issue a progress read after the sheet closes while connecting', async () => {
  let connected!: () => void;
  await show(true);
  link.openLink.mockReturnValueOnce(new Promise<void>(resolve => { connected = resolve; }));
  await tick(1000);
  await show(false);
  await act(async () => connected());
  expect(link.invoke).toHaveBeenCalledTimes(2);
});

it('does not revive an old import or scan when a previous open resolves late', async () => {
  let finish!: (value: unknown) => void;
  link.invoke.mockReset().mockReturnValueOnce(new Promise(resolve => { finish = resolve; }))
    .mockResolvedValueOnce(job('second')).mockResolvedValueOnce(scan);
  await show(true);
  await show(false);
  await show(true);
  await act(async () => finish(job('first')));
  expect(container.textContent).toContain('second');
  expect(link.invoke).toHaveBeenCalledTimes(3);
});

it('keeps retrying a visible import after a transient read failure', async () => {
  link.invoke.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce(job('first', false));
  await show(true);
  await tick(1000);
  await tick(1000);
  act(() => container.querySelector('button')?.click());
  expect(open).toHaveBeenCalledWith('first');
  expect(link.invoke).toHaveBeenCalledTimes(4);
});

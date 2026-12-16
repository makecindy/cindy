// @vitest-environment jsdom
import type { ReactNode } from 'react';
import { act, cleanup, fireEvent, render } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { MountOnFirstOpen } from '@/session/MountOnFirstOpen';
import { SessionImportSheet } from '@/session/SessionImportSheet';

const link = vi.hoisted(() => ({ invoke: vi.fn(), openLink: vi.fn() }));
vi.mock('@/device-link/useDeviceLinkActions', () => ({ useDeviceLinkActions: () => link }));
vi.mock('react-native', () => ({
  Platform: { OS: 'android' }, Dimensions: { get: () => ({ width: 840, height: 720 }) },
  View: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  Pressable: ({ children, testID, onPress, disabled }: {
    children: ReactNode; testID: string; onPress(): void; disabled: boolean;
  }) => <button data-testid={testID} disabled={disabled} onClick={onPress}>{children}</button>,
}));
vi.mock('@/session/CompanionSheet', () => ({
  CompanionSheet: ({ visible, children, footer }: { visible: boolean; children: ReactNode; footer: ReactNode }) =>
    visible ? <>{children}{footer}</> : null,
}));
vi.mock('@/components/MobilePrimitives', () => ({
  MainWindowActionButton: ({ action }: { action: { testID?: string; disabled?: boolean; onPress(): void } }) =>
    <button data-testid={action.testID} disabled={action.disabled} onClick={action.onPress} />,
}));
vi.mock('@/components/AppText', () => ({ Text: ({ children }: { children: ReactNode }) => <span>{children}</span>, TextInput: () => null }));
vi.mock('@/components/MobileAgentMark', () => ({ MobileAgentMark: () => null }));
vi.mock('react-native-svg', () => ({ default: () => null, G: () => null, Path: () => null }));
vi.mock('lucide-react-native', () => ({ Check: () => null, Clock: () => null }));
vi.mock('@/theme', () => ({ useTheme: () => ({ colors: {} }), useThemedStyles: () => ({}), iconSize: {}, iconStroke: {} }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ i18n: { language: 'en' }, t: (key: string) => key }) }));

afterEach(() => { cleanup(); vi.resetAllMocks(); vi.useRealTimers(); });

const sheet = (visible: boolean) => <MountOnFirstOpen open={visible}>{() => <SessionImportSheet
  visible={visible} deviceId="host" deviceName="Laptop" online onClose={() => {}} onOpenSession={() => {}}
/>}</MountOnFirstOpen>;
const resource = (data: unknown) => ({ blocks: [{ primitive: 'session-import', data }] });
const scan = (key: string) => resource({ kind: 'scan', total: 1, candidates: [
  { key, source: 'codex', title: key, group: 'project', groupName: 'Project', sizeBytes: 42 },
] });
const running = (requestId: string) => ({ kind: 'job', requestId, status: 'running', items: [
  { key: requestId, title: requestId, source: 'codex', status: 'queued' },
] });
const idle = resource({ kind: 'job', status: 'done', requestId: 'old', items: [] });

async function reopen() {
  const view = render(sheet(true));
  await act(async () => {});
  view.rerender(sheet(false));
  await act(async () => { view.rerender(sheet(true)); });
  return view;
}

it.each(['initial', 'reopened'])('keeps Stop on the new import after a late %s latest-job read', async phase => {
  const old = Promise.withResolvers<unknown>();
  if (phase === 'initial') link.invoke.mockReturnValueOnce(old.promise);
  link.invoke.mockResolvedValueOnce(idle).mockResolvedValueOnce(scan('new'));
  if (phase === 'reopened') link.invoke.mockReturnValueOnce(old.promise);
  link.invoke.mockResolvedValueOnce({ result: running('current') });
  const view = await reopen();
  fireEvent.click(view.getByTestId('sessionImport.row.new'));
  await act(async () => { fireEvent.click(view.getByTestId('sessionImport.start')); });
  expect(view.getByText('current')).toBeDefined();
  await act(async () => { old.resolve(resource(running('old'))); });
  fireEvent.click(view.getByTestId('sessionImport.stop'));
  expect(link.invoke.mock.calls.at(-1)?.[2][0]).toMatchObject({ actionId: 'cancel', input: { requestId: 'current' } });
});

it.each(['result', 'error'])('keeps the current selection after a late scan %s', async outcome => {
  const old = Promise.withResolvers<unknown>();
  link.invoke.mockResolvedValueOnce(idle).mockReturnValueOnce(old.promise)
    .mockResolvedValueOnce(idle).mockResolvedValueOnce(scan('new'));
  const view = await reopen();
  fireEvent.click(view.getByTestId('sessionImport.row.new'));
  await act(async () => {
    if (outcome === 'error') old.reject(new Error('previous scan'));
    else old.resolve(scan('old'));
  });
  expect(view.queryByText('devices.sessionImport.loadFailed')).toBeNull();
  await act(async () => { fireEvent.click(view.getByTestId('sessionImport.start')); });
  expect(link.invoke.mock.calls.at(-1)?.[2][0]).toMatchObject({ actionId: 'import', input: { keys: ['new'] } });
});

it.each(['later', 'batched'])('ignores a %s poll from the prior job after resuming a new job', async timing => {
  vi.useFakeTimers();
  const old = Promise.withResolvers<unknown>();
  const latest = Promise.withResolvers<unknown>();
  link.invoke.mockResolvedValueOnce(resource(running('old'))).mockResolvedValueOnce(scan('first'))
    .mockReturnValueOnce(old.promise).mockReturnValueOnce(latest.promise).mockResolvedValueOnce(scan('second'))
    .mockResolvedValueOnce({ result: { cancelled: true } }).mockResolvedValueOnce(resource({ kind: 'job', requestId: 'current', status: 'done', items: [] }));
  const view = render(sheet(true));
  await act(async () => {});
  await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
  view.rerender(sheet(false));
  await act(async () => { view.rerender(sheet(true)); });
  await act(async () => {
    latest.resolve(resource(running('current')));
    if (timing === 'batched') old.resolve(resource(running('old')));
  });
  if (timing === 'later') {
    expect(view.getByText('current')).toBeDefined();
    await act(async () => { old.resolve(resource(running('old'))); });
  }
  fireEvent.click(view.getByTestId('sessionImport.stop'));
  expect(link.invoke.mock.calls.at(-1)?.[2][0]).toMatchObject({ actionId: 'cancel', input: { requestId: 'current' } });
  await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
  expect(view.getByTestId('sessionImport.done')).toBeDefined();
});

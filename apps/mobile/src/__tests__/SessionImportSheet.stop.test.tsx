// @vitest-environment jsdom
import { act, type Dispatch, type ReactNode, type SetStateAction } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MainWindowAction } from '@/components/MobilePrimitives';
import { SessionImportSheet } from '@/session/SessionImportSheet';

const link = vi.hoisted(() => ({ openLink: vi.fn(), invoke: vi.fn() }));
const cancel = vi.hoisted(() => vi.fn<(...args: unknown[]) => Promise<unknown>>());
const updates = vi.hoisted(() => ({ unmounted: false, late: 0 }));
vi.mock('react', async original => {
  const real = await original<typeof import('react')>();
  return {
    ...real,
    useState: <T,>(initial: T | (() => T)) => {
      const [value, setValue] = real.useState(initial);
      const tracked: Dispatch<SetStateAction<T>> = next => {
        if (updates.unmounted) updates.late += 1;
        setValue(next);
      };
      return [value, tracked] as const;
    },
  };
});
vi.mock('@/device-link/useDeviceLinkActions', () => ({ useDeviceLinkActions: () => link }));
vi.mock('@/device-link/remoteResources', async original => ({ ...await original<object>(), invokeRemoteResourceAction: (...args: unknown[]) => cancel(...args) }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en' } }) }));
vi.mock('react-native', () => ({
  View: 'div', StyleSheet: { create: (styles: unknown) => styles },
  Pressable: ({ onPress, disabled, children }: { onPress?: () => void; disabled?: boolean; children: ReactNode }) =>
    <button disabled={disabled} onClick={onPress}>{children}</button>,
}));
vi.mock('react-native-svg', () => ({ default: 'svg', G: 'g', Path: 'path' }));
vi.mock('lucide-react-native', () => ({ Check: 'i', CircleCheck: 'i', CircleX: 'i', Clock: 'i', TriangleAlert: 'i' }));
vi.mock('@/components/AppText', () => ({
  Text: ({ children, accessibilityRole }: { children: ReactNode; accessibilityRole?: string }) => <span role={accessibilityRole}>{children}</span>,
  TextInput: 'input',
}));
vi.mock('@/components/MobilePrimitives', () => ({
  MainWindowActionButton: ({ action }: { action: MainWindowAction }) => {
    const disabled = action.disabled || action.busy || !action.onPress;
    return <button aria-busy={action.busy || undefined} data-testid={action.testID} disabled={disabled} onClick={disabled ? undefined : action.onPress}>{action.label}</button>;
  },
}));
vi.mock('@/components/MobileAgentMark', () => ({ MobileAgentMark: () => null }));
vi.mock('@/theme', () => ({ useTheme: () => ({ colors: {} }), useThemedStyles: () => ({}), iconSize: {}, iconStroke: {} }));
vi.mock('@/session/CompanionSheet', () => ({
  CompanionSheet: ({ children, footer }: { children: ReactNode; footer?: ReactNode }) => <>{children}{footer}</>,
}));

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

type Read = { ref: { id: string } };
const resource = (data: unknown) => ({ blocks: [{ primitive: 'session-import', data }] });
const scan = resource({ kind: 'scan', total: 0, candidates: [], hiddenTotal: 0 });
const job = (requestId: string, status = 'running') => resource({
  kind: 'job', requestId, status,
  items: [{ key: requestId, title: requestId, source: 'codex', status: status === 'running' ? 'queued' : 'ready' }],
});
const STOP = 'sessionImport.stop';
const DONE = 'sessionImport.done';
const NOTICE = 'devices.sessionImport.stopFailed';
const CANCEL_REQUEST = { collectionId: 'session-import', actionId: 'cancel', input: { requestId: 'first' } };
const REFUSED = { result: { cancelled: false }, effects: [] };
const UNREADABLE: Array<[string, unknown]> = [
  ['an answer without a result', { effects: [] }],
  ['an empty answer', {}],
  ['no answer at all', undefined],
  ['a result that is not an object', { result: 'refused', effects: [] }],
  ['a result without a cancelled field', { result: { accepted: false }, effects: [] }],
  ['a cancelled field that is not a boolean', { result: { cancelled: 'false' }, effects: [] }],
  ['a null result', { result: null, effects: [] }],
];
const pending = () => new Promise<never>(() => {});

let root: Root | undefined;
let container: HTMLDivElement;
let answers: Record<string, unknown>;

const show = (visible = true) => act(async () => {
  root?.render(<SessionImportSheet visible={visible} deviceId="pc" deviceName="Computer" online onOpenSession={() => {}} onClose={() => {}} />);
});
const tick = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const button = (testID: string) => {
  const element = container.querySelector<HTMLButtonElement>(`[data-testid="${testID}"]`);
  if (!element) throw new Error(`missing button ${testID}`);
  return element;
};
const press = (testID: string) => act(async () => { button(testID).click(); });
const alert = () => container.querySelector<HTMLElement>('[role="alert"]');
const notice = () => alert()?.textContent ?? null;
const noticeBelowStop = () => {
  const element = alert();
  return !!element && (button(STOP).compareDocumentPosition(element) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0;
};
const reopenOnto = async (requestId: string) => {
  answers['job:latest'] = job(requestId);
  await show(false);
  await show();
};

beforeEach(() => {
  vi.useFakeTimers();
  container = document.createElement('div');
  root = createRoot(container);
  answers = { 'job:latest': job('first'), 'job:first': job('first') };
  updates.unmounted = false;
  updates.late = 0;
  link.openLink.mockReset().mockResolvedValue(undefined);
  link.invoke.mockReset().mockImplementation(async (...args: unknown[]) => {
    const id = (args[2] as Read[] | undefined)?.[0]?.ref.id;
    return (id ? answers[id] : undefined) ?? scan;
  });
  cancel.mockReset().mockReturnValue(pending());
});
afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('SessionImportSheet stop', () => {
  it('sends one cancel request however often Stop is tapped before the import answers', async () => {
    await show();
    expect(button(STOP).disabled).toBe(false);
    await press(STOP);
    await press(STOP);
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(cancel).toHaveBeenCalledWith(link.invoke, { deviceId: 'pc', deviceName: 'Computer' }, CANCEL_REQUEST, 'en');
  });

  it('shows Stop as busy and locked while the cancel request is in flight', async () => {
    await show();
    expect(button(STOP).getAttribute('aria-busy')).toBeNull();
    await press(STOP);
    expect(button(STOP).disabled).toBe(true);
    expect(button(STOP).getAttribute('aria-busy')).toBe('true');
    expect(notice()).toBeNull();
  });

  it('keeps Stop locked when a poll delivers a fresh object for the same import', async () => {
    await show();
    await press(STOP);
    await tick(1000);
    expect(button(STOP).disabled).toBe(true);
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  it('keeps Stop locked after the computer accepts the cancel until the poll reports the import stopped', async () => {
    cancel.mockResolvedValue({ result: { cancelled: true } });
    await show();
    await press(STOP);
    expect(button(STOP).disabled).toBe(true);
    expect(notice()).toBeNull();
    answers['job:first'] = job('first', 'cancelled');
    await tick(1000);
    expect(container.querySelector(`[data-testid="${STOP}"]`)).toBeNull();
    expect(button(DONE).disabled).toBe(false);
  });

  it.each(UNREADABLE)('keeps Stop locked when the computer gives %s', async (_shape, answer) => {
    cancel.mockResolvedValue(answer);
    await show();
    await press(STOP);
    expect(button(STOP).disabled).toBe(true);
    expect(button(STOP).getAttribute('aria-busy')).toBe('true');
    expect(notice()).toBeNull();
    await tick(1000);
    expect(button(STOP).disabled).toBe(true);
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  it('unlocks Stop and announces the failure when the cancel request is rejected', async () => {
    cancel.mockRejectedValue(new Error('offline'));
    await show();
    await press(STOP);
    expect(button(STOP).disabled).toBe(false);
    expect(button(STOP).getAttribute('aria-busy')).toBeNull();
    expect(notice()).toBe(NOTICE);
    expect(noticeBelowStop()).toBe(true);
  });

  it('clears the failure notice when Stop is tapped again', async () => {
    cancel.mockRejectedValueOnce(new Error('offline'));
    await show();
    await press(STOP);
    expect(notice()).toBe(NOTICE);
    await press(STOP);
    expect(notice()).toBeNull();
    expect(cancel).toHaveBeenCalledTimes(2);
    expect(button(STOP).disabled).toBe(true);
  });

  it('drops the failure notice once the import is no longer running', async () => {
    cancel.mockRejectedValue(new Error('offline'));
    await show();
    await press(STOP);
    expect(notice()).toBe(NOTICE);
    answers['job:first'] = job('first', 'done');
    await tick(1000);
    expect(notice()).toBeNull();
    expect(button(DONE).disabled).toBe(false);
  });

  it('shows Done once a poll reports the import is no longer running', async () => {
    await show();
    await press(STOP);
    expect(button(STOP).disabled).toBe(true);
    answers['job:first'] = job('first', 'done');
    await tick(1000);
    expect(container.querySelector(`[data-testid="${STOP}"]`)).toBeNull();
    expect(button(DONE).disabled).toBe(false);
  });

  it('unlocks Stop and announces the failure when the computer answers that it did not stop the import', async () => {
    cancel.mockResolvedValue(REFUSED);
    await show();
    await press(STOP);
    expect(button(STOP).disabled).toBe(false);
    expect(button(STOP).getAttribute('aria-busy')).toBeNull();
    expect(notice()).toBe(NOTICE);
    expect(noticeBelowStop()).toBe(true);
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  it('sends no further cancel request after a refused cancel until Stop is tapped again', async () => {
    cancel.mockResolvedValueOnce(REFUSED);
    await show();
    await press(STOP);
    await tick(1000);
    await tick(1000);
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(button(STOP).disabled).toBe(false);
    expect(notice()).toBe(NOTICE);
    await press(STOP);
    expect(cancel).toHaveBeenCalledTimes(2);
    expect(cancel).toHaveBeenLastCalledWith(link.invoke, { deviceId: 'pc', deviceName: 'Computer' }, CANCEL_REQUEST, 'en');
    expect(button(STOP).disabled).toBe(true);
    expect(notice()).toBeNull();
  });

  it('drops the refusal notice once the import is no longer running', async () => {
    cancel.mockResolvedValue(REFUSED);
    await show();
    await press(STOP);
    expect(notice()).toBe(NOTICE);
    answers['job:first'] = job('first', 'done');
    await tick(1000);
    expect(notice()).toBeNull();
    expect(button(DONE).disabled).toBe(false);
  });

  it('keeps the stop of a newer import locked when the refused cancel of an earlier import lands late', async () => {
    let answer!: (value: unknown) => void;
    cancel.mockReturnValueOnce(new Promise(resolve => { answer = resolve; }));
    await show();
    await press(STOP);
    await reopenOnto('second');
    await press(STOP);
    await act(async () => {
      answer(REFUSED);
      for (let turn = 0; turn < 12; turn++) await Promise.resolve();
    });
    expect(button(STOP).disabled).toBe(true);
    expect(notice()).toBeNull();
    expect(cancel).toHaveBeenCalledTimes(2);
    expect(cancel).toHaveBeenLastCalledWith(link.invoke, { deviceId: 'pc', deviceName: 'Computer' }, { collectionId: 'session-import', actionId: 'cancel', input: { requestId: 'second' } }, 'en');
  });

  it('keeps the failure notice of a newer import when the failed cancel of an earlier import lands late', async () => {
    let reject!: (reason: unknown) => void;
    cancel.mockReturnValueOnce(new Promise((_, fail) => { reject = fail; }));
    cancel.mockResolvedValueOnce(REFUSED);
    await show();
    await press(STOP);
    await reopenOnto('second');
    await press(STOP);
    expect(notice()).toBe(NOTICE);
    await act(async () => {
      reject(new Error('offline'));
      for (let turn = 0; turn < 12; turn++) await Promise.resolve();
    });
    expect(notice()).toBe(NOTICE);
    expect(button(STOP).disabled).toBe(false);
    expect(button(STOP).getAttribute('aria-busy')).toBeNull();
    expect(cancel).toHaveBeenCalledTimes(2);
  });

  it('does not carry the in-flight stop into a new import', async () => {
    await show();
    await press(STOP);
    await reopenOnto('second');
    expect(button(STOP).disabled).toBe(false);
    expect(notice()).toBeNull();
  });

  it('drops a stale failure notice when a different import is shown', async () => {
    cancel.mockRejectedValue(new Error('offline'));
    await show();
    await press(STOP);
    expect(notice()).toBe(NOTICE);
    await reopenOnto('second');
    expect(notice()).toBeNull();
    expect(button(STOP).disabled).toBe(false);
  });

  it('ignores a cancel rejection that lands after the sheet unmounted', async () => {
    let reject!: (reason: unknown) => void;
    cancel.mockReturnValue(new Promise((_, fail) => { reject = fail; }));
    await show();
    await press(STOP);
    await act(async () => root?.unmount());
    root = undefined;
    updates.unmounted = true;
    reject(new Error('offline'));
    for (let turn = 0; turn < 12; turn++) await Promise.resolve();
    expect(updates.late).toBe(0);
  });
});

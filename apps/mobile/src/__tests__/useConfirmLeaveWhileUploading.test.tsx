// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useConfirmLeaveWhileUploading } from '@/session/useConfirmLeaveWhileUploading';
import { useSessionSendNavigation } from '@/session/useSessionSendNavigation';

const h = vi.hoisted(() => ({
  prevent: vi.fn(),
  alert: vi.fn(),
  dispatch: vi.fn(),
  focused: true,
}));

vi.mock('react-native', () => ({ Alert: { alert: h.alert } }));
vi.mock('expo-router', () => ({ useNavigation: () => ({ dispatch: h.dispatch }) }));
vi.mock('expo-router/react-navigation', () => ({ usePreventRemove: h.prevent, useIsFocused: () => h.focused }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));

let root: Root;
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  vi.clearAllMocks();
  h.focused = true;
  root = createRoot(document.createElement('div'));
});
afterEach(() => act(() => root.unmount()));

function mount(active: boolean) {
  let waitForLeaveDecision!: () => Promise<boolean>;
  function Harness() {
    waitForLeaveDecision = useConfirmLeaveWhileUploading(active);
    return null;
  }
  act(() => root.render(<Harness />));
  const [enabled, onPrevent] = h.prevent.mock.calls.at(-1)!;
  const action = { type: 'GO_BACK' };
  const leave = () => onPrevent({ data: { action } });
  const choose = (style: 'cancel' | 'destructive') => act(() => h.alert.mock.calls.at(-1)![2]
    .find((button: { style?: string }) => button.style === style).onPress());
  return { enabled, leave, choose, action, waitForLeaveDecision, dismiss: () => h.alert.mock.calls.at(-1)![3].onDismiss() };
}

it('replays the first departure once and drops a stale departure after a scope change', () => {
  let nav!: ReturnType<typeof useSessionSendNavigation>;
  function Session({ scope }: { scope: string }) {
    nav = useSessionSendNavigation(scope);
    return null;
  }
  act(() => root.render(<Session scope="A" />));
  let finish!: ReturnType<typeof nav.beginSendHandoff>;
  const back = vi.fn();
  const drawer = vi.fn();
  act(() => { finish = nav.beginSendHandoff(); });
  const [active, nativeBack] = h.prevent.mock.calls.at(-1)!;
  expect(active).toBe(true);
  nativeBack({ data: { action: { type: 'GO_BACK' } }, repeat: back });
  expect(nav.deferSendNavigation(drawer)).toBe(true);
  expect(back).not.toHaveBeenCalled();
  act(() => { finish(); finish(); });
  expect(back).toHaveBeenCalledOnce();
  expect(drawer).not.toHaveBeenCalled();
  expect(h.prevent.mock.calls.at(-1)![0]).toBe(false);

  act(() => { finish = nav.beginSendHandoff(); });
  expect(nav.deferSendNavigation(drawer)).toBe(true);
  act(() => root.render(<Session scope="B" />));
  act(() => { finish(); });
  expect(drawer).not.toHaveBeenCalled();
  expect(nav.deferSendNavigation(drawer)).toBe(false);

  act(() => { finish = nav.beginSendHandoff(); });
  expect(nav.deferSendNavigation(drawer)).toBe(true);
  act(() => { expect(finish(false)).toBe(false); });
  expect(drawer).not.toHaveBeenCalled();
  expect(h.prevent.mock.calls.at(-1)![0]).toBe(false);
});

function activeSend() {
  let nav!: ReturnType<typeof useSessionSendNavigation>;
  function Session() {
    nav = useSessionSendNavigation('A');
    return null;
  }
  act(() => root.render(<Session />));
  let finish!: ReturnType<typeof nav.beginSendHandoff>;
  act(() => { finish = nav.beginSendHandoff(); });
  const focus = (focused: boolean) => {
    h.focused = focused;
    act(() => root.render(<Session />));
  };
  return { nav, finish, cover: () => focus(false), returnToTask: () => focus(true) };
}

it.each(['covered', 'returned'] as const)('does not replay a queued Back after another route took focus: %s', (state) => {
  const { nav, finish, cover, returnToTask } = activeSend();
  const back = vi.fn();
  expect(nav.deferSendNavigation(back)).toBe(true);
  cover();
  if (state === 'returned') returnToTask();
  expect(h.prevent.mock.calls.at(-1)![0]).toBe(true);
  act(() => {
    expect(finish()).toBe(true);
    expect(finish()).toBe(false);
  });
  expect(back).not.toHaveBeenCalled();
  expect(h.prevent.mock.calls.at(-1)![0]).toBe(false);
});

it('accepts a new Back after returning without reviving a superseded switch', () => {
  const { nav, finish, cover, returnToTask } = activeSend();
  const switchTask = vi.fn();
  const back = vi.fn();
  expect(nav.deferSendNavigation(switchTask)).toBe(true);
  cover();
  returnToTask();
  h.prevent.mock.calls.at(-1)![1]({ data: { action: { type: 'GO_BACK' } }, repeat: back });
  act(() => { expect(finish()).toBe(true); });
  expect(back).toHaveBeenCalledOnce();
  expect(switchTask).not.toHaveBeenCalled();
});

it('does not treat a blur without a queued action as a deferred departure', () => {
  const { cover, finish } = activeSend();
  cover();
  act(() => { expect(finish()).toBe(false); });
});

it('still honors a reset while another screen covers the task', () => {
  const { nav, finish, cover } = activeSend();
  const back = vi.fn();
  const reset = vi.fn();
  expect(nav.deferSendNavigation(back)).toBe(true);
  cover();
  act(() => h.prevent.mock.calls.at(-1)![1]({ data: { action: { type: 'RESET' } }, repeat: reset }));
  expect(reset).toHaveBeenCalledOnce();
  expect(finish()).toBe(false);
  expect(back).not.toHaveBeenCalled();
});

describe('useConfirmLeaveWhileUploading', () => {
  it('only blocks leaving while a send waits on uploads', () => {
    expect(mount(false).enabled).toBe(false);
    expect(mount(true).enabled).toBe(true);
  });

  it('lets the send continue when nobody tried to leave', async () => {
    await expect(mount(true).waitForLeaveDecision()).resolves.toBe(false);
  });

  it('holds the send until the open dialog is answered', async () => {
    const stay = mount(true);
    stay.leave();
    let settled: boolean | undefined;
    const waiting = stay.waitForLeaveDecision().then((value) => { settled = value; });
    await Promise.resolve();
    expect(settled).toBeUndefined();
    stay.choose('cancel');
    await waiting;
    expect(settled).toBe(false);
    expect(h.dispatch).not.toHaveBeenCalled();

    const discard = mount(true);
    discard.leave();
    const discarding = discard.waitForLeaveDecision();
    discard.choose('destructive');
    await expect(discarding).resolves.toBe(true);
    expect(h.dispatch).toHaveBeenCalledWith(discard.action);
    await expect(discard.waitForLeaveDecision()).resolves.toBe(true);
  });

  it('disables the guard before replaying a confirmed departure with uploads still pending', async () => {
    const harness = mount(true);
    h.dispatch.mockImplementationOnce(() => {
      const [enabled, onPrevent] = h.prevent.mock.calls.at(-1)!;
      if (enabled) onPrevent({ data: { action: harness.action } });
      expect(enabled).toBe(false);
    });
    harness.leave();
    const waiting = harness.waitForLeaveDecision();
    harness.choose('destructive');
    await expect(waiting).resolves.toBe(true);
    expect(h.dispatch).toHaveBeenCalledExactlyOnceWith(harness.action);
    expect(h.alert).toHaveBeenCalledTimes(1);
    await expect(harness.waitForLeaveDecision()).resolves.toBe(true);
  });

  it('ignores a late dismissal from an already answered dialog', async () => {
    const harness = mount(true);
    harness.leave();
    const dismissOldDialog = h.alert.mock.calls.at(-1)![3].onDismiss;
    harness.choose('cancel');
    harness.leave();
    dismissOldDialog();
    let resolved = false;
    const waiting = harness.waitForLeaveDecision().then((value) => { resolved = true; return value; });
    await Promise.resolve();
    expect(resolved).toBe(false);
    harness.choose('destructive');
    await expect(waiting).resolves.toBe(true);
  });

  it('treats dismissing the dialog as keep waiting, and never stacks a second dialog', async () => {
    const harness = mount(true);
    harness.leave();
    harness.leave();
    expect(h.alert).toHaveBeenCalledTimes(1);
    const waiting = harness.waitForLeaveDecision();
    harness.dismiss();
    await expect(waiting).resolves.toBe(false);
    harness.leave();
    expect(h.alert).toHaveBeenCalledTimes(2);
  });
});

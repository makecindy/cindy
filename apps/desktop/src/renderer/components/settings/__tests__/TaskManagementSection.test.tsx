// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Tooltip } from '@/components/ui/tooltip';
import { TaskManagementSection } from '../TaskManagementSection';

const account = vi.hoisted(() => ({ dataOwnerId: 'fixture-a', dataOwnerRecoveryEpoch: 0, dataOwnerGeneration: 1 }));
const notify = vi.hoisted(() => ({ error: vi.fn() }));
vi.mock('@/contexts/AuthContext', () => ({ useAuth: () => account }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@/lib/toast', () => ({ toast: notify }));

beforeEach(() => {
  Object.assign(account, { dataOwnerId: 'fixture-a', dataOwnerRecoveryEpoch: 0, dataOwnerGeneration: 1 });
  notify.error.mockReset();
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  document.documentElement.style.fontSize = '';
});

type ArchiveSettings = { enabled: boolean; days: number };
const defaults = { enabled: true, days: 7 };

function setup(initial: ArchiveSettings = { enabled: false, days: 12 }) {
  const saved = new Map([['fixture-a', initial], ['fixture-b', { enabled: false, days: 22 }]]);
  const gate = Promise.withResolvers<void>();
  const listeners = new Set<() => void>();
  const changed = () => listeners.forEach(listener => listener());
  const read = vi.fn(async () => saved.get(account.dataOwnerId)!);
  const update = vi.fn(async (patch: Partial<ArchiveSettings>, stamp: { ownerId: string }) => {
    const owner = stamp.ownerId;
    if (patch.days !== undefined) await gate.promise;
    const result = { ...saved.get(owner)!, ...patch };
    saved.set(owner, result);
    changed();
    return result;
  });
  const reset = vi.fn(async (stamp: { ownerId: string }) => {
    saved.set(stamp.ownerId, defaults);
    changed();
    return defaults;
  });
  vi.stubGlobal('electronAPI', {
    taskManagement: { read, update, reset, onChanged: (listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    } },
  });
  const component = <Tooltip.Provider><TaskManagementSection /></Tooltip.Provider>;
  const view = render(component);
  const user = userEvent.setup();
  const input = () => screen.findByRole('spinbutton', { name: 'taskManagement.customDays' });
  const toggle = () => screen.getByRole('switch', { name: 'taskManagement.enabled' });
  let captured: number | null = null;
  Object.defineProperties(toggle(), {
    setPointerCapture: { value: (id: number) => { captured = id; } },
    hasPointerCapture: { value: (id: number) => captured === id },
    releasePointerCapture: { value: () => { captured = null; } },
  });
  const typeDays = async (days: string) => {
    const field = await input();
    await user.clear(field);
    await user.type(field, days);
  };
  return { view, toggle, typeDays, user, read, update, reset, gate, saved, changed };
}

const stamp = { ownerId: 'fixture-a', ownerGeneration: 1 };

describe('automatic archive settings', () => {
  it('saves the custom days and the first switch click in order', async () => {
    const h = setup();
    await h.typeDays('19');
    await h.user.click(h.toggle());
    expect(h.update.mock.calls).toEqual([[{ days: 19 }, stamp]]);
    expect(h.saved.get('fixture-a')).toEqual({ enabled: false, days: 12 });
    await act(async () => h.gate.resolve());
    await waitFor(() => expect(h.update.mock.calls).toEqual([[{ days: 19 }, stamp], [{ enabled: true }, stamp]]));
    expect(h.saved.get('fixture-a')).toEqual({ enabled: true, days: 19 });
    expect(h.toggle().getAttribute('aria-checked')).toBe('true');
  });

  it('cancels a double click back to the saved switch state while the days write is pending', async () => {
    const h = setup();
    await h.typeDays('19');
    await h.user.click(h.toggle());
    expect(h.toggle().getAttribute('aria-checked')).toBe('true');
    await h.user.click(h.toggle());
    expect(h.toggle().getAttribute('aria-checked')).toBe('false');
    expect(h.update).toHaveBeenCalledTimes(1);
    await act(async () => h.gate.resolve());
    expect(h.update).toHaveBeenCalledExactlyOnceWith({ days: 19 }, stamp);
    expect(h.saved.get('fixture-a')).toEqual({ enabled: false, days: 19 });
  });

  it.each([0, 1, 2])('handles a failed switch write followed by %i newer clicks', async (clicks) => {
    const h = setup();
    await screen.findByRole('spinbutton');
    const first = Promise.withResolvers<ArchiveSettings>();
    h.update.mockReturnValueOnce(first.promise);
    await h.user.click(h.toggle());
    await waitFor(() => expect(h.update).toHaveBeenCalledExactlyOnceWith({ enabled: true }, stamp));
    for (let index = 0; index < clicks; index++) await h.user.click(h.toggle());
    await act(async () => first.reject(new Error('switch write failed')));
    expect(notify.error).toHaveBeenCalledExactlyOnceWith('taskManagement.saveFailed');
    const enabled = clicks === 2;
    expect(h.toggle().getAttribute('aria-checked')).toBe(String(enabled));
    expect(h.saved.get('fixture-a')).toEqual({ enabled, days: 12 });
    expect(h.update).toHaveBeenCalledTimes(enabled ? 2 : 1);
    if (enabled) expect(h.update).toHaveBeenLastCalledWith({ enabled: true }, stamp);
  });

  it.each(['switch account', 'close page'])('drops a newer switch intent and old failure when the user chooses to %s', async (action) => {
    const h = setup();
    await screen.findByRole('spinbutton');
    const write = Promise.withResolvers<ArchiveSettings>();
    h.update.mockReturnValueOnce(write.promise);
    await h.user.click(h.toggle());
    await h.user.click(h.toggle());
    await h.user.click(h.toggle());
    if (action === 'close page') h.view.unmount();
    else {
      Object.assign(account, { dataOwnerId: 'fixture-b', dataOwnerGeneration: 2 });
      h.view.rerender(<Tooltip.Provider><TaskManagementSection /></Tooltip.Provider>);
      await waitFor(() => expect((screen.getByRole('spinbutton') as HTMLInputElement).value).toBe('22'));
    }
    await act(async () => write.reject(new Error('old write failed')));
    expect(notify.error).not.toHaveBeenCalled();
    expect(h.update).toHaveBeenCalledExactlyOnceWith({ enabled: true }, stamp);
    expect(h.saved.get('fixture-b')).toEqual({ enabled: false, days: 22 });
  });

  it('restores the saved days and applies a queued switch only if that write succeeds', async () => {
    const h = setup();
    await h.typeDays('19');
    await h.user.click(h.toggle());
    await act(async () => h.gate.reject(new Error('day write failed')));
    await waitFor(() => expect(h.update).toHaveBeenCalledWith({ enabled: true }, stamp));
    expect(notify.error).toHaveBeenCalledWith('taskManagement.saveFailed');
    expect((await screen.findByRole('spinbutton') as HTMLInputElement).value).toBe('12');
    expect(h.saved.get('fixture-a')).toEqual({ enabled: true, days: 12 });
    expect(h.toggle().getAttribute('aria-checked')).toBe('true');
  });

  it('keeps the displayed switch and disk state aligned when the queued switch write fails', async () => {
    const h = setup();
    await h.typeDays('19');
    await h.user.click(h.toggle());
    h.update.mockRejectedValueOnce(new Error('switch write failed'));
    await act(async () => h.gate.resolve());
    await waitFor(() => expect(notify.error).toHaveBeenCalledWith('taskManagement.saveFailed'));
    expect(h.saved.get('fixture-a')).toEqual({ enabled: false, days: 19 });
    expect(h.toggle().getAttribute('aria-checked')).toBe('false');
  });

  it('keeps the existing invalid-day warning and prevents turning auto-archive on', async () => {
    const h = setup();
    await h.typeDays('366');
    expect(screen.getByText('taskManagement.invalidDays')).toBeTruthy();
    expect((h.toggle() as HTMLButtonElement).disabled).toBe(true);
    await h.user.click(h.toggle());
    expect(h.update).not.toHaveBeenCalled();
  });

  it.each(['switch account', 'close page'])('drops queued actions when the user chooses to %s', async (action) => {
    const h = setup();
    await h.typeDays('19');
    await h.user.click(h.toggle());
    if (action === 'close page') h.view.unmount();
    else {
      Object.assign(account, { dataOwnerId: 'fixture-b', dataOwnerGeneration: 2 });
      h.view.rerender(<Tooltip.Provider><TaskManagementSection /></Tooltip.Provider>);
      await waitFor(() => expect((screen.getByRole('spinbutton') as HTMLInputElement).value).toBe('22'));
    }
    await act(async () => h.gate.resolve());
    expect(h.update.mock.calls).toEqual([[{ days: 19 }, stamp]]);
    expect(h.saved.get('fixture-b')).toEqual({ enabled: false, days: 22 });
    if (action === 'switch account') {
      expect((screen.getByRole('spinbutton') as HTMLInputElement).value).toBe('22');
      expect(h.toggle().getAttribute('aria-checked')).toBe('false');
    }
  });

  it.each([
    [true, 'days'], [false, 'days'], [true, 'switch'], [false, 'switch'],
  ] as const)('keeps same-direction drags from reversing enabled=%s during a %s write', async (enabled, busy) => {
    document.documentElement.style.fontSize = '16px';
    vi.stubGlobal('PointerEvent', class extends MouseEvent {
      readonly pointerId = 1;
      readonly isPrimary = true;
    });
    const h = setup({ enabled, days: 12 });
    await screen.findByRole('spinbutton');
    const track = h.toggle();
    const thumb = track.firstElementChild!;
    Object.defineProperties(track, {
      offsetWidth: { value: 36 },
      clientWidth: { value: 32 },
      clientLeft: { value: 2 },
    });
    vi.spyOn(track, 'getBoundingClientRect').mockReturnValue({ left: 100, width: 36 } as DOMRect);
    vi.spyOn(thumb, 'getBoundingClientRect').mockImplementation(() => ({
      left: track.dataset.state === 'checked' ? 118 : 102,
    }) as DOMRect);
    const drag = () => {
      fireEvent.pointerDown(track, { button: 0, clientX: 105 });
      fireEvent.pointerMove(track, { clientX: enabled ? 81 : 129 });
      fireEvent.pointerUp(track);
      fireEvent.click(track, { detail: 1 });
    };
    const written = Promise.withResolvers<ArchiveSettings>();
    if (busy === 'days') {
      await h.typeDays('19');
      await h.user.tab();
      await waitFor(() => expect(h.update).toHaveBeenCalledExactlyOnceWith({ days: 19 }, stamp));
    } else h.update.mockReturnValueOnce(written.promise);

    drag();
    expect(track.getAttribute('aria-checked')).toBe(String(!enabled));
    drag();
    expect(track.getAttribute('aria-checked')).toBe(String(!enabled));
    await act(async () => {
      if (busy === 'days') h.gate.resolve();
      else {
        const result = { enabled: !enabled, days: 12 };
        h.saved.set('fixture-a', result);
        written.resolve(result);
      }
    });
    const calls = busy === 'days' ? [[{ days: 19 }, stamp]] : [];
    expect(h.update.mock.calls).toEqual([...calls, [{ enabled: !enabled }, stamp]]);
    expect(h.saved.get('fixture-a')).toEqual({ enabled: !enabled, days: busy === 'days' ? 19 : 12 });
  });

  it('keeps a newly typed draft when the recovery read following a failed switch completes', async () => {
    const h = setup();
    await screen.findByRole('spinbutton');
    const read = Promise.withResolvers<ArchiveSettings>();
    h.read.mockReturnValueOnce(read.promise);
    h.update.mockRejectedValueOnce(new Error('switch write failed'));
    await h.user.click(h.toggle());
    await waitFor(() => expect(h.read).toHaveBeenCalledTimes(2));
    expect(h.toggle().getAttribute('aria-checked')).toBe('false');
    const input = screen.getByRole('spinbutton') as HTMLInputElement;
    await h.user.clear(input);
    await h.user.type(input, '23');
    await act(async () => read.resolve({ enabled: false, days: 12 }));
    expect(screen.getByRole('spinbutton')).toBe(input);
    expect(input.value).toBe('23');
    await h.user.tab();
    await act(async () => h.gate.resolve());
    expect(h.saved.get('fixture-a')).toEqual({ enabled: false, days: 23 });
  });

  it('preserves a newly selected Custom field and rejects an older recovery read after a settings notification', async () => {
    const h = setup({ enabled: false, days: 14 });
    const select = await screen.findByRole('combobox');
    await waitFor(() => expect((select as HTMLButtonElement).disabled).toBe(false));
    const recovery = Promise.withResolvers<ArchiveSettings>();
    h.read.mockReturnValueOnce(recovery.promise);
    h.update.mockRejectedValueOnce(new Error('switch write failed'));
    await h.user.click(h.toggle());
    await waitFor(() => expect(h.read).toHaveBeenCalledTimes(2));

    Element.prototype.scrollIntoView ??= () => {};
    fireEvent.keyDown(select, { key: 'Enter' });
    fireEvent.keyDown(await screen.findByRole('option', { name: 'taskManagement.customDays' }), { key: 'Enter' });
    const input = await screen.findByRole('spinbutton') as HTMLInputElement;
    const notification = Promise.withResolvers<ArchiveSettings>();
    h.read.mockReturnValueOnce(notification.promise);
    await act(async () => h.changed());
    expect(h.read).toHaveBeenCalledTimes(3);
    await h.user.clear(input);
    await h.user.type(input, '23');
    const updated = { enabled: true, days: 14 };
    await act(async () => {
      h.saved.set('fixture-a', updated);
      notification.resolve(updated);
    });
    expect(h.toggle().getAttribute('aria-checked')).toBe('true');
    expect(screen.getByRole('spinbutton')).toBe(input);
    expect(input.value).toBe('23');
    await h.user.tab();
    await act(async () => h.gate.resolve());
    await act(async () => recovery.resolve({ enabled: false, days: 14 }));
    expect(h.saved.get('fixture-a')).toEqual({ enabled: true, days: 23 });
    expect(input.value).toBe('23');
    expect(h.toggle().getAttribute('aria-checked')).toBe('true');
  });

  it('leaves reset unavailable during the days write and resets when clicked after it settles', async () => {
    const h = setup();
    await h.typeDays('19');
    await h.user.click(screen.getByRole('button', { name: 'taskManagement.reset' }));
    expect(h.update.mock.calls).toEqual([[{ days: 19 }, stamp]]);
    expect(h.reset).not.toHaveBeenCalled();
    await act(async () => h.gate.resolve());
    expect(h.reset).not.toHaveBeenCalled();
    expect(h.saved.get('fixture-a')).toEqual({ enabled: false, days: 19 });
    await h.user.click(screen.getByRole('button', { name: 'taskManagement.reset' }));
    await waitFor(() => expect(h.reset).toHaveBeenCalledWith(stamp));
    expect(h.saved.get('fixture-a')).toEqual(defaults);
    expect(h.toggle().getAttribute('aria-checked')).toBe('true');
    expect(screen.queryByRole('spinbutton')).toBeNull();
  });
});

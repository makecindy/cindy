// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { useSessionBinding } from '../../../hooks/useSessionBinding';
import { TakeoverMask } from '../TakeoverMask';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it('reclaims a supported binding through the window IPC and keeps the mask after a rejected write', async () => {
  const reply = Promise.withResolvers<never>();
  const revoke = vi.fn(() => reply.promise);
  vi.stubGlobal('electronAPI', { hostClientMode: true, binding: { revoke } });
  render(<TakeoverMask sessionId="task" channel="discord" userId={null} />);
  const button = screen.getByRole('button', { name: 'newChat.takeoverMask.revokeAria' });
  fireEvent.click(button);
  expect(revoke).toHaveBeenCalledExactlyOnceWith('task');
  expect((button as HTMLButtonElement).disabled).toBe(true);
  await act(async () => reply.reject(new Error('Unsupported capability')));
  expect(screen.getByText('newChat.takeoverMask.revokeUnavailable')).toBeTruthy();
  expect((button as HTMLButtonElement).disabled).toBe(false);
});

it('keeps the desktop-only channel restriction in the client', () => {
  const revoke = vi.fn();
  vi.stubGlobal('electronAPI', { hostClientMode: true, binding: { revoke } });
  render(<TakeoverMask sessionId="task" channel="wechat" userId={null} />);
  expect(screen.getByText('newChat.takeoverMask.desktopOnly')).toBeTruthy();
  expect(screen.queryByRole('button')).toBeNull();
  expect(revoke).not.toHaveBeenCalled();
});

it('does not carry a failed revoke into the next session', async () => {
  const revoke = vi.fn().mockRejectedValue(new Error('Unsupported capability'));
  vi.stubGlobal('electronAPI', { hostClientMode: true, binding: { revoke } });
  const { rerender } = render(<TakeoverMask sessionId="first" channel="discord" userId={null} />);
  await act(async () => fireEvent.click(screen.getByRole('button')));
  expect(screen.getByText('newChat.takeoverMask.revokeUnavailable')).toBeTruthy();

  rerender(<TakeoverMask sessionId="second" channel="discord" userId={null} unavailable />);
  rerender(<TakeoverMask sessionId="second" channel="discord" userId={null} />);
  expect(screen.getByText('newChat.takeoverMask.subtitle')).toBeTruthy();
});

it('keeps revokes independent when the session changes during a pending request', async () => {
  const firstReply = Promise.withResolvers<never>();
  const secondReply = Promise.withResolvers<{ ok: boolean }>();
  const revoke = vi.fn().mockReturnValueOnce(firstReply.promise).mockReturnValueOnce(secondReply.promise);
  vi.stubGlobal('electronAPI', { hostClientMode: true, binding: { revoke } });
  const { rerender } = render(<TakeoverMask sessionId="first" channel="discord" userId={null} />);
  fireEvent.click(screen.getByRole('button'));
  expect(screen.getByRole<HTMLButtonElement>('button').disabled).toBe(true);

  rerender(<TakeoverMask sessionId="second" channel="discord" userId={null} unavailable />);
  expect(screen.queryByRole('button')).toBeNull();
  rerender(<TakeoverMask sessionId="second" channel="discord" userId={null} />);
  const secondButton = screen.getByRole<HTMLButtonElement>('button');
  expect(secondButton.disabled).toBe(false);
  fireEvent.click(secondButton);
  expect(revoke.mock.calls).toEqual([['first'], ['second']]);

  await act(async () => firstReply.reject(new Error('Unsupported capability')));
  expect(secondButton.disabled).toBe(true);
  expect(screen.getByText('newChat.takeoverMask.subtitle')).toBeTruthy();
  await act(async () => secondReply.resolve({ ok: true }));
  expect(secondButton.disabled).toBe(false);
});

it('refreshes after alreadyDetached when the window missed the binding event', async () => {
  const confirmed = Promise.withResolvers<{ attached: boolean }>();
  const resolveSession = vi.fn()
    .mockResolvedValueOnce({ attached: true, identity: { channel: 'discord', botContextId: 'bot', userId: 'user' } })
    .mockReturnValueOnce(confirmed.promise);
  const revoke = vi.fn().mockResolvedValue({ ok: true, alreadyDetached: true });
  vi.stubGlobal('electronAPI', { hostClientMode: true, binding: { resolveSession, revoke, onChanged: () => () => {} } });

  function WindowView() {
    const binding = useSessionBinding('task');
    return binding.attached || binding.unavailable
      ? <TakeoverMask sessionId="task" channel="discord" userId={null} unavailable={binding.unavailable} onAlreadyDetached={binding.refresh} />
      : <textarea aria-label="composer" />;
  }

  render(<WindowView />);
  const button = await screen.findByRole('button');
  await act(async () => fireEvent.click(button));
  expect(revoke).toHaveBeenCalledExactlyOnceWith('task');
  expect(resolveSession).toHaveBeenCalledTimes(2);
  expect(screen.queryByRole('textbox')).toBeNull();
  await act(async () => confirmed.resolve({ attached: false }));
  expect(screen.getByRole('textbox', { name: 'composer' })).toBeTruthy();
});

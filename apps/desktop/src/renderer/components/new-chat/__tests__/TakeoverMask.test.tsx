// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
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

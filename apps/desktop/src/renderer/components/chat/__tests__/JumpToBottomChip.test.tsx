// @vitest-environment jsdom
import { fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, it, vi } from 'vitest';
import { JumpToBottomChip } from '@/components/chat/JumpToBottomChip';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));

it('skips the fading jump button in keyboard navigation and disables its action', async () => {
  const user = userEvent.setup();
  const onJump = vi.fn();
  function layout(visible: boolean) {
    return (
      <>
        <button type="button">Earlier control</button>
        <JumpToBottomChip visible={visible} onClick={onJump} bottomOffset={20} />
        <button type="button">Later control</button>
      </>
    );
  }
  const { rerender } = render(layout(true));
  const jump = screen.getByRole('button', { name: 'chat.jumpToBottom' });
  const earlier = screen.getByRole('button', { name: 'Earlier control' });
  const later = screen.getByRole('button', { name: 'Later control' });
  earlier.focus();
  await user.tab();
  expect(document.activeElement).toBe(jump);
  await user.keyboard('{Enter}');
  expect(onJump).toHaveBeenCalledOnce();

  rerender(layout(false));
  earlier.focus();
  await user.tab();
  expect(document.activeElement).toBe(later);
  expect(screen.queryByRole('button', { name: 'chat.jumpToBottom' })).toBeNull();
  expect(screen.getByLabelText('chat.jumpToBottom')).toBe(jump);
  fireEvent.click(jump);
  expect(onJump).toHaveBeenCalledOnce();

  rerender(layout(true));
  expect(screen.getByRole('button', { name: 'chat.jumpToBottom' })).toBe(jump);
  earlier.focus();
  await user.tab();
  expect(document.activeElement).toBe(jump);
});

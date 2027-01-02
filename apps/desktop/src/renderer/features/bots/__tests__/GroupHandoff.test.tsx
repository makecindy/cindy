// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { HandoffDialog, type HandoffSelection } from '../GroupHandoff';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));

afterEach(cleanup);

const selection: HandoffSelection = {
  action: 'deliver',
  title: 'Demo',
  message: {
    id: 'assignment', sequence: 3, kind: 'message', authorKind: 'user', authorBotId: 'organizer',
    authorName: 'Alex', content: 'Assigned', mentions: { all: false, botIds: [] },
    noticeCode: null, planId: null, files: [], attachments: [], createdAt: 1,
  },
};

it('keeps a private draft when the assignment goes stale, without sending it', () => {
  const send = vi.fn();
  const close = vi.fn();
  const { rerender } = render(<HandoffDialog selection={selection} valid send={send} close={close} />);
  const input = screen.getByRole('textbox') as HTMLTextAreaElement;
  const button = screen.getByRole('button', { name: 'bots.groupChat.handoff.send' }) as HTMLButtonElement;
  expect(input.value).toBe('');
  expect(button.disabled).toBe(true);
  fireEvent.change(input, { target: { value: 'Draft' } });
  expect(button.disabled).toBe(false);
  rerender(<HandoffDialog selection={selection} valid={false} send={send} close={close} />);
  expect(input.value).toBe('Draft');
  expect(button.disabled).toBe(true);
  fireEvent.click(button);
  expect(send).not.toHaveBeenCalled();
});

it('keeps a failed delivery editable and submits only the confirmed text on retry', async () => {
  const send = vi.fn().mockRejectedValueOnce(new Error('Offline')).mockResolvedValueOnce(undefined);
  const close = vi.fn();
  render(<HandoffDialog selection={selection} valid send={send} close={close} />);
  const input = screen.getByRole('textbox') as HTMLTextAreaElement;
  const button = screen.getByRole('button', { name: 'bots.groupChat.handoff.send' });
  fireEvent.change(input, { target: { value: 'First' } });
  fireEvent.click(button);
  await screen.findByRole('alert');
  expect(input.value).toBe('First');
  expect(close).not.toHaveBeenCalled();
  fireEvent.change(input, { target: { value: 'Final' } });
  fireEvent.click(button);
  fireEvent.click(button);
  await waitFor(() => expect(close).toHaveBeenCalledTimes(1));
  expect(send).toHaveBeenCalledTimes(2);
  expect(send).toHaveBeenLastCalledWith('📦 · bots.groupChat.handoff.state.deliver\nFinal');
});

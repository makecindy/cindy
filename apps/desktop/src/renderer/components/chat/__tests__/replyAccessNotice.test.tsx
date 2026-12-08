// @vitest-environment jsdom

import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { ChatMessage } from '@/hooks/useCCAgentChat';

const mocks = vi.hoisted(() => ({
  state: { remoteControlEnabled: false, revokedControllers: [] as string[] },
  setEnabled: vi.fn(),
  restore: vi.fn(),
  error: vi.fn(),
}));

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: () => undefined },
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock('@/lib/toast', () => ({ toast: { error: mocks.error, success: vi.fn() } }));
vi.mock('@/contexts/AuthContext', () => ({ useOptionalAuthDeviceId: () => 'this-mac' }));

import { BotStartedTasksFooter, collectReplyAccessPrompt } from '../BotStartedTasks';

function turn(result: unknown): ChatMessage[] {
  return [
    { role: 'tool_use', toolName: 'mcp__cindy_helper__send_to_session', toolUseId: 'send-1', toolInput: {} },
    { role: 'tool_result', toolUseId: 'send-1', content: [{ type: 'text', text: JSON.stringify(result) }] },
  ] as unknown as ChatMessage[];
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.state = { remoteControlEnabled: false, revokedControllers: [] };
  mocks.setEnabled.mockImplementation(async (enabled: boolean) => {
    mocks.state = { ...mocks.state, remoteControlEnabled: enabled };
    return { remoteControlEnabled: enabled };
  });
  mocks.restore.mockImplementation(async (deviceId: string) => {
    mocks.state = { ...mocks.state, revokedControllers: mocks.state.revokedControllers.filter(id => id !== deviceId) };
    return { ok: true };
  });
  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    value: { deviceLink: { getState: async () => ({ ...mocks.state }), setEnabled: mocks.setEnabled, restore: mocks.restore } },
  });
});

describe('reply access notice under a cross-computer send', () => {
  it('asks to allow control after a one-way send and confirms once allowed', async () => {
    const prompt = collectReplyAccessPrompt(turn({
      ok: true, target_session_id: 'studio::task', target_device_id: 'studio',
      reply_access: 'remote_control_off', reply_access_prompt: true,
    }));
    render(<BotStartedTasksFooter tasks={[]} replyAccess={prompt!} />);
    expect(await screen.findByText('chat.botStartedTasks.replyAccess.offSent')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'chat.botStartedTasks.replyAccess.allow' }));
    expect(await screen.findByText('chat.botStartedTasks.replyAccess.grantedSent')).toBeTruthy();
    expect(mocks.setEnabled).toHaveBeenCalledExactlyOnceWith(true);
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('offers to restore a revoked computer when an older target could not be reached', async () => {
    mocks.state = { remoteControlEnabled: true, revokedControllers: ['studio'] };
    const prompt = collectReplyAccessPrompt(turn({
      ok: false, errorCode: 'UNSUPPORTED_CAPABILITY',
      data: { target_device_id: 'studio', reply_access: 'controller_revoked', reply_access_prompt: true, hint: 'not sent' },
    }));
    expect(prompt).toEqual({ block: 'controller-revoked', deviceId: 'studio', delivered: false });
    render(<BotStartedTasksFooter tasks={[]} replyAccess={prompt!} />);
    fireEvent.click(await screen.findByRole('button', { name: 'chat.botStartedTasks.replyAccess.restore' }));
    expect(await screen.findByText('chat.botStartedTasks.replyAccess.grantedNotSent')).toBeTruthy();
    expect(mocks.restore).toHaveBeenCalledExactlyOnceWith('studio');
  });

  it('stays hidden when this computer already accepts replies or the result asked for no prompt', async () => {
    expect(collectReplyAccessPrompt(turn({
      ok: true, target_session_id: 'studio::task', target_device_id: 'studio', reply_access: 'remote_control_off',
    }))).toBeNull();
    mocks.state = { remoteControlEnabled: true, revokedControllers: [] };
    const view = render(<BotStartedTasksFooter tasks={[]}
      replyAccess={{ block: 'remote-control', deviceId: 'studio', delivered: true }} />);
    await waitFor(() => expect(view.container.querySelector('[data-testid="reply-access-notice"]')).toBeNull());
    expect(view.container.querySelector('[data-testid="bot-started-tasks"]')?.textContent).toBe('');
  });

  it('keeps the request available when changing the setting fails', async () => {
    mocks.setEnabled.mockRejectedValueOnce(new Error('denied'));
    render(<BotStartedTasksFooter tasks={[]} replyAccess={{ block: 'remote-control', deviceId: null, delivered: true }} />);
    fireEvent.click(await screen.findByRole('button', { name: 'chat.botStartedTasks.replyAccess.allow' }));
    await waitFor(() => expect(mocks.error).toHaveBeenCalledWith('chat.botStartedTasks.replyAccess.failed'));
    expect(screen.getByRole('button', { name: 'chat.botStartedTasks.replyAccess.allow' })).toBeTruthy();
  });
});

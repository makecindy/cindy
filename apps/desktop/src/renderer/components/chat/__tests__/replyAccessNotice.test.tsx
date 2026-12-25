// @vitest-environment jsdom

import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { ChatMessage } from '@/hooks/useCCAgentChat';

const mocks = vi.hoisted(() => ({
  state: { remoteControlEnabled: false, revokedControllers: [] as string[] },
  getState: vi.fn(),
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
vi.mock('@/features/device-link/stickySessionOrigin', () => ({
  getStickySessionDeviceId: (sessionId?: string) => sessionId === 'remote-host-task' ? 'other-mac' : undefined,
}));

import { BotStartedTasksFooter, collectReplyAccessPrompts } from '../BotStartedTasks';

function turn(result: unknown, toolUseId = 'send-1'): ChatMessage[] {
  return [
    { role: 'tool_use', toolName: 'mcp__cindy_helper__send_to_session', toolUseId, toolInput: {} },
    { role: 'tool_result', toolUseId, content: [{ type: 'text', text: JSON.stringify(result) }] },
  ] as unknown as ChatMessage[];
}

const controlListeners = new Set<(state: typeof mocks.state) => void>();

function setAccess(state: typeof mocks.state) {
  mocks.state = state;
  for (const listener of controlListeners) listener(state);
}

beforeEach(() => {
  vi.clearAllMocks();
  controlListeners.clear();
  mocks.state = { remoteControlEnabled: false, revokedControllers: [] };
  mocks.getState.mockImplementation(async () => ({ ...mocks.state }));
  mocks.setEnabled.mockImplementation(async (enabled: boolean) => {
    setAccess({ ...mocks.state, remoteControlEnabled: enabled });
    return { remoteControlEnabled: enabled };
  });
  mocks.restore.mockImplementation(async (deviceId: string) => {
    setAccess({ ...mocks.state, revokedControllers: mocks.state.revokedControllers.filter(id => id !== deviceId) });
    return { ok: true };
  });
  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    value: { deviceLink: { getState: mocks.getState, setEnabled: mocks.setEnabled, restore: mocks.restore,
      onControlEnabledChanged: (listener: (state: typeof mocks.state) => void) => {
        controlListeners.add(listener);
        return () => controlListeners.delete(listener);
      } } },
  });
});

describe('reply access notice under a cross-computer send', () => {
  it('asks to allow control after a one-way send and confirms once allowed', async () => {
    const prompts = collectReplyAccessPrompts(turn({
      ok: true, target_session_id: 'studio::task', target_device_id: 'studio',
      reply_access: 'remote_control_off', reply_access_prompt: true,
    }));
    render(<BotStartedTasksFooter tasks={[]} replyAccess={prompts} />);
    expect(await screen.findByText('chat.botStartedTasks.replyAccess.offSent')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'chat.botStartedTasks.replyAccess.allow' }));
    expect(await screen.findByText('chat.botStartedTasks.replyAccess.grantedSent')).toBeTruthy();
    expect(mocks.setEnabled).toHaveBeenCalledExactlyOnceWith(true);
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('offers to restore a revoked computer when an older target could not be reached', async () => {
    mocks.state = { remoteControlEnabled: true, revokedControllers: ['studio'] };
    const prompts = collectReplyAccessPrompts(turn({
      ok: false, errorCode: 'UNSUPPORTED_CAPABILITY',
      data: { target_device_id: 'studio', reply_access: 'controller_revoked', reply_access_prompt: true, hint: 'not sent' },
    }));
    expect(prompts).toEqual([{ block: 'controller-revoked', deviceId: 'studio', delivered: false }]);
    render(<BotStartedTasksFooter tasks={[]} replyAccess={prompts} />);
    fireEvent.click(await screen.findByRole('button', { name: 'chat.botStartedTasks.replyAccess.restore' }));
    expect(await screen.findByText('chat.botStartedTasks.replyAccess.grantedNotSent')).toBeTruthy();
    expect(mocks.restore).toHaveBeenCalledExactlyOnceWith('studio');
  });

  it('stays hidden when this computer already accepts replies or the result asked for no prompt', async () => {
    expect(collectReplyAccessPrompts(turn({
      ok: true, target_session_id: 'studio::task', target_device_id: 'studio', reply_access: 'remote_control_off',
    }))).toEqual([]);
    mocks.state = { remoteControlEnabled: true, revokedControllers: [] };
    const view = render(<BotStartedTasksFooter tasks={[]}
      replyAccess={[{ block: 'remote-control', deviceId: 'studio', delivered: true }]} />);
    await waitFor(() => expect(view.container.querySelector('[data-testid="reply-access-notice"]')).toBeNull());
    expect(view.container.querySelector('[data-testid="bot-started-tasks"]')?.textContent).toBe('');
  });

  it('keeps the request available when changing the setting fails', async () => {
    mocks.setEnabled.mockRejectedValueOnce(new Error('denied'));
    render(<BotStartedTasksFooter tasks={[]} replyAccess={[{ block: 'remote-control', deviceId: null, delivered: true }]} />);
    fireEvent.click(await screen.findByRole('button', { name: 'chat.botStartedTasks.replyAccess.allow' }));
    await waitFor(() => expect(mocks.error).toHaveBeenCalledWith('chat.botStartedTasks.replyAccess.failed'));
    expect(screen.getByRole('button', { name: 'chat.botStartedTasks.replyAccess.allow' })).toBeTruthy();
  });

  it('does not show reply access or read local control settings for a task hosted on another computer', () => {
    render(<BotStartedTasksFooter tasks={[]} hostSessionId="remote-host-task"
      replyAccess={[{ block: 'remote-control', deviceId: 'studio', delivered: true }]} />);
    expect(screen.queryByTestId('reply-access-notice')).toBeNull();
    expect(mocks.getState).not.toHaveBeenCalled();
  });

  it('keeps separate target prompts and updates them when settings change in another window', async () => {
    const sent = (deviceId: string) => ({ ok: true, target_device_id: deviceId,
      reply_access: 'controller_revoked', reply_access_prompt: true });
    const prompts = collectReplyAccessPrompts([...turn(sent('studio'), 'studio-send'), ...turn(sent('spare'), 'spare-send')]);
    mocks.state = { remoteControlEnabled: true, revokedControllers: ['studio', 'spare'] };
    render(<BotStartedTasksFooter tasks={[]} replyAccess={prompts} />);
    const restoreName = 'chat.botStartedTasks.replyAccess.restore';
    expect(await screen.findAllByRole('button', { name: restoreName })).toHaveLength(2);
    act(() => setAccess({ remoteControlEnabled: true, revokedControllers: ['spare'] }));
    expect(screen.queryByText('studio:')).toBeNull();
    expect(screen.getByText('spare:')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: restoreName }));
    await waitFor(() => expect(screen.queryByRole('button')).toBeNull());
    expect(mocks.restore).toHaveBeenCalledExactlyOnceWith('spare');
    act(() => setAccess({ remoteControlEnabled: true, revokedControllers: ['spare'] }));
    expect(screen.getByRole('button', { name: restoreName })).toBeTruthy();
  });
});

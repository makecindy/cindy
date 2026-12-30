// @vitest-environment jsdom

import { act, renderHook, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Session } from '@/lib/ccAgent.types';
import type { ChatMessage } from '@/lib/makerChatStore';

const mocks = vi.hoisted(() => ({
  findOrigin: vi.fn(),
  fork: vi.fn(),
  forkOptions: vi.fn(),
  warning: vi.fn(),
}));

vi.mock('react-i18next', () => {
  const t = (key: string, options?: { computer?: string }) => options?.computer ? `${key}:${options.computer}` : key;
  return { useTranslation: () => ({ t }) };
});
vi.mock('@/lib/makerTransport', () => ({ listMessagesFor: vi.fn() }));
vi.mock('@/lib/logger', () => ({ createLogger: () => ({ warn: vi.fn() }) }));
vi.mock('@/lib/toast', () => ({ toast: { warning: mocks.warning } }));
vi.mock('@/components/chat/useForkAtMessage', () => ({
  useForkAtMessage: (options: unknown) => { mocks.forkOptions(options); return mocks.fork; },
}));
vi.mock('../../lib/claudeSessionOwnerRecovery', async (original) => ({
  ...await original<typeof import('../../lib/claudeSessionOwnerRecovery')>(),
  findClaudeHistoryOrigin: mocks.findOrigin,
}));

import { useClaudeSessionOwnerRecovery } from '../useClaudeSessionOwnerRecovery';

const session = {
  id: 'task', agentKind: 'cc', model: 'claude-opus-5-5', providerId: 'anthropic', effort: 'high', fastMode: false,
  agentDeviceId: 'office', createdAt: '2026-01-01T00:00:00.000Z',
} as unknown as Session;
const messages = [
  { clientId: 'reply', role: 'assistant', content: 'done' },
  { clientId: 'unsent', role: 'user', content: 'next step' },
] as ChatMessage[];

function setup(patch: Partial<Parameters<typeof useClaudeSessionOwnerRecovery>[0]> = {}) {
  const pick = vi.fn(async () => true);
  const props = {
    session, refused: true, messages, copySupported: true, taskDeviceId: null,
    locationName: (id: string) => `name-of-${id}`, pick: { current: pick }, ...patch,
  };
  return { pick, ...renderHook((next: typeof props) => useClaudeSessionOwnerRecovery(next), { initialProps: props }), props };
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.findOrigin.mockResolvedValue({ agentDeviceId: 'mini', providerId: 'anthropic-mini' });
});

describe('useClaudeSessionOwnerRecovery', () => {
  it('switches back with the task\'s model and the original account connection', async () => {
    const { result, pick } = setup();
    await waitFor(() => expect(result.current.switchBack).not.toBeNull());
    expect(mocks.findOrigin).toHaveBeenCalledExactlyOnceWith('task', 'office', 0);
    expect(result.current.switchBack!.label).toBe('chat.errorBanner.claudeSessionOwnerSwitchBack:name-of-mini');
    await act(async () => expect(await result.current.switchBack!.onSwitch()).toBe(true));
    expect(pick).toHaveBeenCalledExactlyOnceWith({
      agent: 'claude-code', providerId: 'anthropic-mini', modelId: 'claude-opus-5-5', effort: 'high', fastMode: false,
      agentDeviceId: 'mini',
    });
  });

  it('returns to the default connection instead of the one that was refused', async () => {
    mocks.findOrigin.mockResolvedValue({ agentDeviceId: 'mini', providerId: null });
    const { result, pick } = setup({ session: { ...session, providerId: 'office-only' } as Session });
    await waitFor(() => expect(result.current.switchBack).not.toBeNull());
    await act(async () => expect(await result.current.switchBack!.onSwitch()).toBe(true));
    expect(pick).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ providerId: null, agentDeviceId: 'mini' }));
  });

  it('reports a switch that did not happen so the message is not sent', async () => {
    const { result } = setup({ pick: { current: vi.fn(async () => false) } });
    await waitFor(() => expect(result.current.switchBack).not.toBeNull());
    await act(async () => expect(await result.current.switchBack!.onSwitch()).toBe(false));
    expect(mocks.warning).toHaveBeenCalledOnce();
  });

  it.each([
    [null, 'chat.errorBanner.claudeSessionOwnerSwitchBackLocal'],
    ['task-host', 'chat.errorBanner.claudeSessionOwnerSwitchBack:name-of-task-host'],
  ])('names the computer that hosts the task (%s)', async (taskDeviceId, label) => {
    mocks.findOrigin.mockResolvedValue({ agentDeviceId: null, providerId: null });
    const { result } = setup({ taskDeviceId });
    await waitFor(() => expect(result.current.switchBack?.label).toBe(label));
  });

  it('prepares a copy before the unsent message and waits for the user', async () => {
    const { result } = setup();
    await waitFor(() => expect(result.current.switchBack).not.toBeNull());
    expect(mocks.forkOptions).toHaveBeenLastCalledWith(expect.objectContaining({
      sessionId: 'task', messageClientId: 'unsent',
      draftDocument: expect.objectContaining({ type: 'doc' }),
      confirmation: expect.objectContaining({ title: 'chat.errorBanner.claudeSessionOwnerCopyConfirmTitle' }),
    }));
    expect(result.current.continueInCopy).toBe(mocks.fork);
    expect(mocks.fork).not.toHaveBeenCalled();
  });

  it.each([
    ['in a task started there', { source: 'desktop' }, [], 'computer-b'],
    ['after the task moved there', { source: 'shared' }, ['arrival', 'unsent'], 'computer-b'],
    ['before the task moved there', { source: 'shared' }, ['unsent', 'arrival'], undefined],
    ['in an imported task', { source: 'shared' }, [], undefined],
  ] as const)('knows where the attachments of a message sent %s are', async (_when, origin, order, expected) => {
    const rows: Record<string, ChatMessage> = {
      unsent: { clientId: 'unsent', role: 'user', content: 'next step', files: [{ name: 'notes.txt', path: '/work/notes.txt' }] } as ChatMessage,
      arrival: { clientId: 'task-move:task:in', role: 'assistant', content: '', systemCardType: 'task-move' } as ChatMessage,
    };
    const { result } = setup({
      taskDeviceId: 'computer-b', session: { ...session, ...origin } as Session,
      messages: [messages[0]!, ...(order.length ? order : ['unsent']).map((key) => rows[key]!)],
    });
    await waitFor(() => expect(result.current.switchBack).not.toBeNull());
    const [file] = mocks.forkOptions.mock.lastCall![0].draftAttachments;
    expect(file.sourceDeviceId).toBe(expected);
  });

  it('forgets the computer found for an earlier location', async () => {
    const { result, rerender, props } = setup();
    await waitFor(() => expect(result.current.switchBack).not.toBeNull());
    mocks.findOrigin.mockResolvedValue(null);
    await act(async () => rerender({ ...props, session: { ...session, agentDeviceId: 'mini' } as Session }));
    expect(result.current.switchBack).toBeNull();
  });

  it.each([
    ['the turn was not refused', { refused: false }],
    ['the task uses another engine', { session: { ...session, agentKind: 'codex' } as Session }],
    ['the task runs over SSH', { session: { ...session, remoteHostId: 'ssh' } as Session }],
  ])('stays out of the way when %s', (_name, patch) => {
    const { result } = setup(patch);
    expect(result.current).toEqual({ switchBack: null, continueInCopy: undefined });
    expect(mocks.findOrigin).not.toHaveBeenCalled();
  });

  it('hides the copy where a task cannot be copied', async () => {
    const { result } = setup({ copySupported: false });
    await waitFor(() => expect(result.current.switchBack).not.toBeNull());
    expect(result.current.continueInCopy).toBeUndefined();
  });
});

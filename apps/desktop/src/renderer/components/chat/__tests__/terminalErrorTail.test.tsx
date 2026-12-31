// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type * as ReactI18next from 'react-i18next';
import { findDismissedErrorTailMessage, findErrorTailMessage, hasSavedPiInterruptedReply, isLocalPiExecution } from '@/lib/errorTailMessage';
import { makerChatStore, remoteErrorMessageForBanner, type ChatMessage } from '@/lib/makerChatStore';
import type { Message } from '@/lib/ccAgent.types';
import { ErrorBanner } from '../ErrorBanner';
import { ErrorTailErrorBanner } from '../InterruptedTurnBanner';

vi.mock('react-i18next', async importOriginal => ({
  ...await importOriginal<typeof ReactI18next>(),
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en' } }),
}));
vi.mock('@/components/ui/confirm-dialog-provider', () => ({
  useConfirmDialog: () => ({ confirm: async () => true }),
}));
vi.mock('@/hooks/useCodexRuntimeRoute', () => ({
  useCodexRuntimeRoute: () => ({ authInjection: 'env-key' }),
}));

const raw = 'The model connection has been retrying for 120s without making progress; the turn was interrupted automatically.';
function restoredRows(): ChatMessage[] {
  const row = (clientId: string, role: Message['role'], content: unknown, time: number): Message => ({
    id: clientId, clientId, sessionId: 'terminal-tail', role, content,
    createdAt: new Date(time).toISOString(),
  } as Message);
  return makerChatStore.__mapServerMessagesForTest([
    row('request', 'user', 'Check the project', 1000),
    row('timeout', 'error', { message: raw, reason: 'codex_reconnect_stalled', reconnectHandoff: 'disabled' }, 2000),
    row('location', 'agent_switch', { fromAgentKind: 'codex', toAgentKind: 'codex', nativeHistory: 'restored' }, 3000),
  ]);
}

afterEach(cleanup);

describe('terminal error tail across noninteractive boundaries', () => {
  it('retains the timeout reason and working recovery controls after a location change', () => {
    const messages = restoredRows();
    expect(messages.at(-1)).toMatchObject({ role: 'assistant', systemCardType: 'agent-switch' });
    const error = findErrorTailMessage(messages);
    expect(error?.clientId).toBe('timeout');
    const retry = vi.fn();
    const dismiss = vi.fn();
    render(<ErrorTailErrorBanner errorText={remoteErrorMessageForBanner(error!.content)}
      errorReason={error!.errorReason} reconnectHandoff={error!.reconnectHandoff} agentKind="codex" onContinue={retry} onDismiss={dismiss} />);
    expect(screen.getByText('logic.errors.codexReconnectStalled logic.errors.reconnectAutoResumeDisabled')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'chat.errorBanner.silentStopContinueTitle' }));
    expect(retry).toHaveBeenCalledOnce();
    fireEvent.click(screen.getByRole('button', { name: 'chat.errorBanner.cancelTitle' }));
    expect(dismiss).toHaveBeenCalledOnce();
  });

  it.each(['agent-switch', 'context-rebuild', 'session-import', 'compact'] as const)(
    'preserves an unresolved failure through a %s record', systemCardType => {
      const messages = restoredRows();
      expect(findErrorTailMessage([...messages, { clientId: 'boundary', role: 'assistant', content: '', systemCardType }])?.clientId).toBe('timeout');
    },
  );

  it.each([
    { clientId: 'next-user', role: 'user', content: 'Try another approach' },
    { clientId: 'next-assistant', role: 'assistant', content: 'Here is the result' },
    { clientId: 'next-tool', role: 'tool_use', content: 'Read' },
    { clientId: 'retry', role: 'user', content: 'Continue', isSyntheticTrigger: true },
    { clientId: 'interactive', role: 'assistant', content: '', systemCardType: 'bot-authorization' },
  ] satisfies ChatMessage[])('does not resurrect an error past later progress: $clientId', progress => {
    const messages = restoredRows();
    expect(findErrorTailMessage([...messages, progress, messages.at(-1)!])).toBeNull();
  });

  it('keeps an IM dispatch diagnostic visible without resuming an older request', () => {
    const [diagnostic] = makerChatStore.__mapServerMessagesForTest([{
      id: 'dispatch', clientId: 'dispatch', sessionId: 'terminal-tail', role: 'error',
      content: { message: 'Resend in chat', reason: 'unknown_startup_failure', diagnosticOnly: true },
      createdAt: new Date().toISOString(),
    } as Message]);
    expect(diagnostic).toMatchObject({ role: 'error', content: 'Resend in chat', diagnosticOnly: true });
    const messages = [...restoredRows(), diagnostic!];
    expect(findErrorTailMessage(messages)).toBeNull();
    expect(findDismissedErrorTailMessage(messages, 'dispatch')).toBeNull();
  });

  it('does not scan past dismissed or disposed failures to revive an older error', () => {
    const messages = restoredRows();
    const earlier = { ...messages[1]!, clientId: 'earlier' };
    const dismissed = messages.map(message => message.role === 'error' ? { ...message, errorDismissed: true } : message);
    expect(findErrorTailMessage([earlier, ...dismissed])).toBeNull();
    expect(findErrorTailMessage([earlier, ...messages], 'timeout')).toBeNull();
    expect(findDismissedErrorTailMessage([earlier, ...dismissed])?.clientId).toBe('timeout');
    expect(findDismissedErrorTailMessage([earlier, ...messages], 'timeout')?.clientId).toBe('timeout');
    expect(findDismissedErrorTailMessage(messages)).toBeNull();
    expect(findDismissedErrorTailMessage([...dismissed, { clientId: 'next', role: 'user', content: 'New task' }])).toBeNull();
  });
});

it('keeps the live retry action for a saved Pi reply', () => {
  const retry = vi.fn();
  render(<ErrorBanner error="Stream ended without finish_reason" agentKind="pi" retryText="original"
    savedInterruptedReply onRetry={retry} />);
  expect(screen.getByText('chat.errorBanner.streamInterruptedSavedReply')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'chat.errorBanner.retry' }));
  expect(retry).toHaveBeenCalledWith('original');
});

it.each([
  { name: 'local Pi interrupted', showsSavedReply: true },
  { name: 'blank reply', content: '  ' },
  { name: 'unconfirmed assistant', assistantId: '' },
  { name: 'unconfirmed error', errorId: '' },
  { name: 'different request', replyToClientId: 'previous-request' },
  { name: 'normally completed reply', turnCompleted: true },
  { name: 'SSH Pi', remoteHostId: 'ssh-host' },
  { name: 'device-link Pi', deviceLinkDeviceId: 'task-device' },
  { name: 'remote agent Pi', agentDeviceId: 'agent-device' },
  { name: 'local Codex', isCodex: true },
])('shows saved text only for the interrupted local Pi reply ($name)', ({
  content = 'Received text', assistantId = 'partial', errorId = 'failure',
  replyToClientId = 'request', turnCompleted = false, deviceLinkDeviceId = null,
  remoteHostId, agentDeviceId, isCodex = false, showsSavedReply = false,
}) => {
  const agentKind = isCodex ? 'codex' : 'pi';
  const messages = makerChatStore.__mapServerMessagesForTest([
    {
      id: assistantId, clientId: 'partial', sessionId: 'pi-tail', role: 'assistant', agentKind,
      content, createdAt: new Date(1000).toISOString(),
      agentMeta: { replyToClientId, turnCompleted },
    },
    {
      id: errorId, clientId: 'failure', sessionId: 'pi-tail', role: 'error', agentKind,
      content: { message: 'Stream ended without finish_reason' }, createdAt: new Date(2000).toISOString(),
      agentMeta: { replyToClientId: 'request' },
    },
  ] as Message[]);
  expect(messages[0]).toMatchObject({ role: 'assistant', content, turnCompleted });
  const error = findErrorTailMessage(messages);
  const resume = vi.fn();
  render(<ErrorTailErrorBanner
    errorText={error!.content}
    savedInterruptedReply={isLocalPiExecution({ agentKind, remoteHostId, agentDeviceId }, deviceLinkDeviceId)
      && hasSavedPiInterruptedReply(messages, error ?? undefined)}
    agentKind={agentKind}
    onContinue={resume}
    onDismiss={() => {}}
  />);
  expect(Boolean(screen.queryByText('chat.errorBanner.streamInterruptedSavedReply'))).toBe(showsSavedReply);
  fireEvent.click(screen.getByRole('button', {
    name: showsSavedReply ? 'chat.interruptedBanner.continueAction' : 'chat.errorBanner.retry',
  }));
  expect(resume).toHaveBeenCalledOnce();
});

it('shows saved text for host-persisted Pi rows without reply attribution', () => {
  const messages = makerChatStore.__mapServerMessagesForTest([
    {
      id: 'partial', clientId: 'partial', sessionId: 'host-pi', role: 'assistant', agentKind: 'pi',
      content: 'Received text', createdAt: new Date(1000).toISOString(),
      agentMeta: { turnCompleted: false },
    },
    {
      id: 'failure', clientId: 'failure', sessionId: 'host-pi', role: 'error', agentKind: 'pi',
      content: { message: 'Stream ended without finish_reason' }, createdAt: new Date(2000).toISOString(),
      agentMeta: null,
    },
    {
      id: 'next', clientId: 'next', sessionId: 'host-pi', role: 'user', agentKind: 'pi',
      content: JSON.stringify({ text: 'next' }), createdAt: new Date(3000).toISOString(), agentMeta: null,
    },
  ] as Message[]);
  const error = messages[1]!;
  expect(error.replyToClientId).toBeUndefined();
  expect(hasSavedPiInterruptedReply(messages, error)).toBe(true);
});

it('does not mark a host-persisted Pi reply as saved after switching back to local Pi', () => {
  const messages = makerChatStore.__mapServerMessagesForTest([
    {
      id: 'partial', clientId: 'partial', sessionId: 'host-pi', role: 'assistant', agentKind: 'pi',
      content: 'Received text', createdAt: new Date(1000).toISOString(),
      agentMeta: { turnCompleted: false },
    },
    {
      id: 'failure', clientId: 'failure', sessionId: 'host-pi', role: 'error', agentKind: 'pi',
      content: { message: 'Stream ended without finish_reason', reason: 'upstream-stream-interrupted' },
      createdAt: new Date(2000).toISOString(), agentMeta: null,
    },
    {
      id: 'switch', clientId: 'switch', sessionId: 'host-pi', role: 'agent_switch', agentKind: 'pi',
      content: { fromAgentKind: 'pi', toAgentKind: 'pi', fromAgentDeviceId: 'remote', toAgentDeviceId: null },
      createdAt: new Date(3000).toISOString(), agentMeta: null,
    },
  ] as Message[]);
  const error = findErrorTailMessage(messages);
  expect(error?.clientId).toBe('failure');
  expect(isLocalPiExecution({ agentKind: 'pi' }, null)
    && hasSavedPiInterruptedReply(messages, error ?? undefined)).toBe(false);
});

it('does not cross an earlier error to reuse an older Pi reply', () => {
  const messages = makerChatStore.__mapServerMessagesForTest([
    {
      id: 'partial', clientId: 'partial', sessionId: 'host-pi', role: 'assistant', agentKind: 'pi',
      content: 'Earlier reply', createdAt: new Date(1000).toISOString(),
      agentMeta: { turnCompleted: false },
    },
    {
      id: 'first-error', clientId: 'first-error', sessionId: 'host-pi', role: 'error', agentKind: 'pi',
      content: { message: 'First failure' }, createdAt: new Date(2000).toISOString(), agentMeta: null,
    },
    {
      id: 'second-error', clientId: 'second-error', sessionId: 'host-pi', role: 'error', agentKind: 'pi',
      content: { message: 'Stream ended without finish_reason', reason: 'upstream-stream-interrupted' },
      createdAt: new Date(3000).toISOString(), agentMeta: null,
    },
  ] as Message[]);
  expect(findErrorTailMessage(messages)?.clientId).toBe('second-error');
  expect(hasSavedPiInterruptedReply(messages, messages[2])).toBe(false);
});

it.each([
  { name: 'blank streaming row', streaming: { clientId: 'streaming', role: 'assistant' as const, content: '', createdAt: new Date(1500).toISOString() } },
  { name: 'unpersisted streaming row with text', streaming: { clientId: 'streaming', role: 'assistant' as const, content: 'Draft text', createdAt: new Date(1500).toISOString() } },
])('finds a saved Pi reply behind a $name', ({ streaming }) => {
  const base = makerChatStore.__mapServerMessagesForTest([
    {
      id: 'partial-1', clientId: 'partial', sessionId: 'host-pi', role: 'assistant', agentKind: 'pi',
      content: 'Received text', createdAt: new Date(1000).toISOString(),
      agentMeta: { turnCompleted: false },
    },
    {
      id: 'failure', clientId: 'failure', sessionId: 'host-pi', role: 'error', agentKind: 'pi',
      content: { message: 'Stream ended without finish_reason', reason: 'upstream-stream-interrupted' },
      createdAt: new Date(2000).toISOString(), agentMeta: null,
    },
  ] as Message[]);
  const messages = [...base.slice(0, 1), streaming as ChatMessage, base[1]!];
  expect(hasSavedPiInterruptedReply(messages, base[1])).toBe(true);
});

it.each([
  ['Codex history after switching to Pi', 'codex', 'codex', 3, false],
  ['missing error origin', 'pi', null, 0, false],
  ['missing reply origin', undefined, 'pi', 0, false],
  ['mixed engines', 'codex', 'pi', 0, false],
  ['switch between reply and error', 'pi', 'pi', 2, false],
  ['remote Pi switched back to local Pi', 'pi', 'pi', 3, false],
  ['new local Pi turn after switching', 'pi', 'pi', 1, true],
] as const)('checks the persisted turn origin: %s', (_, replyKind, errorKind, boundary, expected) => {
  const row = (id: string, role: Message['role'], content: unknown, time: number, agentKind?: Message['agentKind']): Message => ({
    id, clientId: id, sessionId: 'history', role, content, agentKind, toolUseId: null,
    agentMeta: { replyToClientId: 'request', turnCompleted: false },
    createdAt: new Date(time * 1000).toISOString(),
  });
  const messages = makerChatStore.__mapServerMessagesForTest([
    row('reply', 'assistant', 'saved text', 3, replyKind),
    row('failure', 'error', { message: 'Interrupted', reason: 'upstream-stream-interrupted' }, 5, errorKind),
    ...(boundary ? [row('switch', 'agent_switch', {
      fromAgentKind: boundary === 1 ? 'codex' : replyKind, toAgentKind: 'pi',
      fromAgentDeviceId: boundary === 3 && replyKind === 'pi' ? 'remote' : null, toAgentDeviceId: null,
    }, boundary * 2)] : []),
  ]);
  const error = findErrorTailMessage(messages);
  expect(error?.clientId).toBe('failure');
  expect(isLocalPiExecution({ agentKind: 'pi' }, null)
    && hasSavedPiInterruptedReply(messages, error ?? undefined)).toBe(expected);
});

describe('runtime notice after a failed turn', () => {
  it('stays a system card, keeps the error tail and leaves identical prose as a reply', () => {
    const content = 'cindy_helper is enabled but unavailable in this task.';
    const row = (clientId: string, role: Message['role'], body: unknown, time: number, agentMeta?: Message['agentMeta']): Message => ({
      id: clientId, clientId, sessionId: 'terminal-tail', role, content: body, agentMeta,
      createdAt: new Date(time).toISOString(),
    } as Message);
    const rows = makerChatStore.__mapServerMessagesForTest([
      row('request', 'user', 'Check the project', 1000),
      row('failure', 'error', { message: raw }, 2000),
      row('notice', 'assistant', content, 3000, { runtimeNotice: 'codex-helper-unavailable' }),
    ]);
    expect(rows.at(-1)).toMatchObject({ systemCardType: 'runtime-notice', systemCardData: { text: content }, content: '' });
    expect(findErrorTailMessage(rows)?.clientId).toBe('failure');
    const reply = makerChatStore.__mapServerMessagesForTest([row('reply', 'assistant', content, 4000)]);
    expect(reply[0]).toMatchObject({ role: 'assistant', content });
    expect(reply[0].systemCardType).toBeUndefined();
  });
});

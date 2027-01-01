// @vitest-environment jsdom
import { act, fireEvent, render } from '@testing-library/react';
import { createElement, type PropsWithChildren } from 'react';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES } from '@/cindy-brain/PluginUiContributions';
import { PendingQueueBubble } from '@/components/chat/PendingQueueBubble';
import { UserMessage } from '@/components/chat/UserMessage';
import { toMessageAutomationOrigin } from '@/lib/messageAutomationOrigin';
import { PendingQueuePanel } from '@/components/new-chat/PendingQueuePanel';
import { appendPendingQueueItems } from '@/components/chat/pendingQueueItems';
import { ConfirmDialogProvider } from '@/components/ui/confirm-dialog-provider';
import { Tooltip } from '@/components/ui/tooltip';
import { describe, expect, it, vi } from 'vitest';
import { i18n } from '@/i18n';
import { stringifyUserContent } from '@/lib/imageRef';
import { manualQueueMergeRunLengths } from '../../shared/manualQueueMerge';
import { updateQueuedMessageText } from '../../shared/agentInputQueue';

import {
  CONTINUE_AFTER_APP_EXIT_PROMPT,
  CONTINUE_AFTER_ERROR_PROMPT,
  UI_ACTION_TRIGGER_PREFIX,
} from '../../shared/interruptedTurn';
import {
  findLatestEditableQueuedMessage,
  getPendingQueueRowPresentation,
  resolvePendingQueueEditSubmission,
  resolvePendingQueueRowAvailability,
} from '@/components/new-chat/pendingQueueRowPresentation';
import { EXECUTION_PAUSE_LOCK_ID } from '@cindy/maker-shared/queue';
import type { QueuedMessage } from '@/lib/makerChatStore';

function queuedMessage(patch: Partial<QueuedMessage> = {}): QueuedMessage {
  return {
    clientId: 'client-1',
    text: 'queued text',
    persistedContent: 'queued text',
    model: 'claude-opus-4-7',
    effort: 'medium',
    permissionMode: 'default',
    workingDir: '/tmp/project',
    chatMessage: {
      clientId: 'client-1',
      role: 'user',
      content: 'queued text',
      isStreaming: false,
      createdAt: '2026-06-11T00:00:00.000Z',
    },
    createOpts: {
      agentKind: 'claude-code',
      workingDir: '/tmp/project',
      model: 'claude-opus-4-7',
      effort: 'medium',
      permissionMode: 'default',
      userPrompt: '',
      makerMemoryEnabled: true,
      displayReasoning: 'summarized',
    },
    ...patch,
  };
}

describe('PendingQueueBubble in a companion conversation', () => {
  const text = 'Summary\nReport details';
  const origin = {
    kind: 'session' as const, senderSessionId: 'source-task', senderSessionTitle: 'Release checks',
    senderMessageClientId: 'source-message', displayText: text,
  };
  const group = { groupId: 'group', speakerId: 'speaker' };
  const entry = queuedMessage({
    origin, text, persistedContent: text, chatMessage: { ...queuedMessage().chatMessage, content: text },
  });
  const props = {
    pluginUi: EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES, sessionId: 'companion', simplifiedBotConversation: true,
    index: 0, count: 1, editingClientId: null, steeringClientIds: [], editLocks: [], interactionLocks: [],
    onEdit: vi.fn(), onMove: vi.fn(), onRemove: vi.fn(),
  };

  it('opens the source message and keeps the report collapsed when it leaves the queue', async ({ onTestFinished }) => {
    vi.stubGlobal('electronAPI', { localDb: { sessions: { get: async (id: string) => ({ id, status: 'active' }) } } });
    onTestFinished(() => { vi.unstubAllGlobals(); });
    function Destination() {
      const jump = useLocation().state?.searchJump;
      return jump ? createElement('output', null, `${jump.sessionId}/${jump.messageClientId}`) : null;
    }
    const view = render(createElement(PendingQueueBubble, { ...props, entry }), {
      wrapper: ({ children }: PropsWithChildren) =>
        createElement(MemoryRouter, null, createElement(Destination),
          createElement(Tooltip.Provider, null, createElement(ConfirmDialogProvider, { children }))),
    });
    const pill = view.getByRole('button', { name: /Release checks/ });
    expect(pill.getAttribute('aria-expanded')).toBe('false');
    expect(view.container.textContent).not.toContain('Report details');
    expect(view.getAllByText('Release checks')).toHaveLength(1);
    fireEvent.click(pill);
    fireEvent.click(view.getByRole('button', { name: i18n.t('chat.botTaskLetter.openTask') }));
    expect(await view.findByText('source-task/source-message')).toBeTruthy();
    fireEvent.click(pill);
    await act(async () => {
      view.rerender(createElement(UserMessage, {
        pluginUi: props.pluginUi, sessionId: props.sessionId, simplifiedBotConversation: true,
        workingDir: '', ...entry.chatMessage, automationOrigin: toMessageAutomationOrigin(entry.origin),
      }));
    });
    expect(view.getByRole('button', { name: /Release checks/ }).getAttribute('aria-expanded')).toBe('false');
    expect(view.container.textContent).not.toContain('Report details');
    expect(view.queryByText(i18n.t('newChat.pendingQueue.queued'))).toBeNull();
  });

  it.each<[string, Partial<QueuedMessage>]>([
    ['own message', { origin: undefined }],
    ['group request', { origin: { ...origin, groupRequest: group } }],
    ['group thread', { origin: { ...origin, groupThread: group } }],
    ['plugin', { sourcePlugin: { pluginId: 'plugin' } }],
    ['plugin on the chat message', { chatMessage: { ...entry.chatMessage, sourcePlugin: { pluginId: 'plugin' } } }],
    ['plugin reply', { origin: { ...origin, pluginReply: { pluginId: 'plugin' } } }],
    ['Orca', { origin: { kind: 'orca', senderLabel: 'Worker' } }],
    ['scheduler', { origin: { kind: 'scheduler', scheduleId: 'daily', scheduleName: 'Daily' } }],
    ['hook', { origin: { kind: 'scheduler', scheduleId: 'hook:im', scheduleName: 'Hook' } }],
    ['failed delivery', { remoteDelivery: { state: 'failed' } }],
    ['pending decision', { chatMessage: { ...entry.chatMessage, askUserStatus: 'pending' } }],
  ])('keeps the %s body visible', async (_label, patch) => {
    const view = render(createElement(PendingQueueBubble, { ...props, entry: { ...entry, ...patch } }), {
      wrapper: ({ children }: PropsWithChildren) =>
        createElement(MemoryRouter, null, createElement(ConfirmDialogProvider, { children })),
    });
    await act(async () => {});
    expect(view.container.textContent).toContain('Report details');
    expect(view.queryByText(i18n.t('chat.botTaskLetter.replied'))).toBeNull();
    if (patch.remoteDelivery) expect(view.getByText(i18n.t('newChat.remoteOutbox.notSent'))).toBeTruthy();
  });
});

describe('PendingQueueBubble after a plugin edit', () => {
  it.each([
    ['edited text', false],
    ['{"text":"literal JSON"}', true],
  ])('shows %s as the body and keeps the pending message identity', async (body, withAttachment) => {
    const file = {
      id: 'attachment-1',
      name: 'notes.txt',
      path: '/tmp/project/notes.txt',
      ext: 'txt',
      category: 'file' as const,
      size: 12,
      mimeType: 'text/plain',
    };
    const files = withAttachment ? [file] : [];
    const draft = queuedMessage({
      files,
      persistedContent: stringifyUserContent('queued text', [], files, false, [], []),
      chatMessage: { ...queuedMessage().chatMessage, files },
    });
    const edited = updateQueuedMessageText(draft, body);
    const entry: QueuedMessage = {
      ...draft,
      text: edited.text,
      persistedContent: edited.persistedContent,
      chatMessage: edited.chatMessage,
      sourcePlugin: { pluginId: 'editor-plugin', name: 'Queue Editor' },
    };
    const props = {
      pluginUi: EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES,
      index: 0,
      count: 1,
      editingClientId: null,
      steeringClientIds: [],
      editLocks: [],
      interactionLocks: [],
      onEdit: () => {},
      onSteer: async () => false,
      onRemove: () => {},
      onMove: () => {},
    };
    const rendered = render(createElement(PendingQueueBubble, {
      ...props,
      entry: { ...entry, sourcePlugin: undefined },
    }), {
      wrapper: ({ children }: PropsWithChildren) =>
        createElement(MemoryRouter, null, createElement(ConfirmDialogProvider, { children })),
    });
    await act(async () => {});
    expect(rendered.getByText(body, { exact: true })).toBeTruthy();
    expect(rendered.queryByText('Queue Editor', { exact: true })).toBeNull();
    const bubble = rendered.container.querySelector('[data-pending-queue-message="client-1"]');
    expect(bubble).not.toBeNull();

    await act(async () => {
      rendered.rerender(createElement(PendingQueueBubble, { ...props, entry }));
    });
    expect(rendered.getByText(body, { exact: true })).toBeTruthy();
    expect(rendered.getByText('Queue Editor', { exact: true })).toBeTruthy();
    expect(rendered.container.querySelector('[data-pending-queue-message="client-1"]')).toBe(bubble);
    if (withAttachment) expect(rendered.getByText(file.name, { exact: true })).toBeTruthy();
  });

  it('unwraps queued ghostAgent plugin envelopes in PendingQueueBubble without leaking metadata JSON', async () => {
    const visibleText = 'Approve plan and proceed';
    const persistedContent = JSON.stringify({
      text: visibleText,
      ghostAgent: {
        schemaVersion: 1,
        ghostId: 'example-plugin',
        ghostVersion: '1.0.0',
        mode: 'continue',
        trigger: 'user-action',
        promptTemplate: '{{user_message}}',
        userMessage: visibleText,
        eventJson: '{"action":"approve"}',
      },
    });
    const entry = queuedMessage({
      text: visibleText,
      persistedContent,
      chatMessage: { ...queuedMessage().chatMessage, content: persistedContent },
      sourcePlugin: { pluginId: 'example-plugin', name: 'Example Plugin' },
    });
    expect(getPendingQueueRowPresentation(entry)).toMatchObject({
      isPlugin: true,
      displayText: visibleText,
      rangedSourceText: null,
    });
    const rendered = render(createElement(PendingQueueBubble, {
      pluginUi: EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES,
      entry,
      index: 0,
      count: 1,
      editingClientId: null,
      steeringClientIds: [],
      editLocks: [],
      interactionLocks: [],
      onEdit: () => {},
      onSteer: async () => false,
      onRemove: () => {},
      onMove: () => {},
    }), {
      wrapper: ({ children }: PropsWithChildren) =>
        createElement(MemoryRouter, null, createElement(ConfirmDialogProvider, { children })),
    });
    await act(async () => {});
    expect(rendered.getByText(visibleText, { exact: true })).toBeTruthy();
    expect(rendered.getByText('Example Plugin', { exact: true })).toBeTruthy();
    expect(rendered.container.textContent).not.toContain('ghostAgent');
    expect(rendered.container.textContent).not.toContain('eventJson');
  });
});

it('keeps an unsent input and delete visible when only retry is blocked for this route', async () => {
  const onRetryDelivery = vi.fn();
  const props: Parameters<typeof PendingQueueBubble>[0] = {
    pluginUi: EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES,
    entry: queuedMessage({ remoteDelivery: { state: 'failed' } }),
    index: 0, count: 0, editingClientId: null, steeringClientIds: [],
    editLocks: [], interactionLocks: [], retainedUnsent: true,
    onEdit: vi.fn(), onRemove: vi.fn(), onMove: vi.fn(),
    onRetryDelivery, onDiscardDelivery: vi.fn(),
  };
  const view = render(createElement(PendingQueueBubble, { ...props, hideRetryDelivery: true }), {
    wrapper: ({ children }: PropsWithChildren) =>
      createElement(MemoryRouter, null, createElement(ConfirmDialogProvider, { children })),
  });
  await act(async () => {});
  expect(view.getByText('queued text', { exact: true })).toBeTruthy();
  expect(view.queryByRole('button', { name: i18n.t('newChat.remoteOutbox.retry') })).toBeNull();
  expect(view.getByRole('button', { name: i18n.t('newChat.remoteOutbox.delete') })).toBeTruthy();

  await act(async () => { view.rerender(createElement(PendingQueueBubble, props)); });
  fireEvent.click(view.getByRole('button', { name: i18n.t('newChat.remoteOutbox.retry') }));
  expect(onRetryDelivery).toHaveBeenCalledWith('client-1');

  const entry = queuedMessage({ isPendingEnqueue: true, remoteDelivery: { state: 'unconfirmed' } });
  view.rerender(createElement(PendingQueueBubble, { ...props, entry, retainedUnsent: false }));
  fireEvent.click(view.getByRole('button', { name: i18n.t('newChat.remoteOutbox.retry') }));
  expect(onRetryDelivery).toHaveBeenCalledTimes(2);
  expect(onRetryDelivery).toHaveBeenLastCalledWith(entry.clientId);
});

it('shows a missing working directory only on the blocked message and keeps its edit action', async () => {
  const entry = queuedMessage();
  const props = {
    pluginUi: EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES,
    entry, index: 1, count: 2, editingClientId: null, steeringClientIds: [], editLocks: [], interactionLocks: [],
    onEdit: vi.fn(), onRemove: vi.fn(), onMove: vi.fn(),
  };
  const row = (missingWorkdirClientId?: string) => createElement(PendingQueueBubble, { ...props, missingWorkdirClientId });
  const view = render(row('another-message'), {
    wrapper: ({ children }: PropsWithChildren) =>
      createElement(MemoryRouter, null, createElement(ConfirmDialogProvider, { children })),
  });
  const queued = i18n.t('newChat.pendingQueue.queued');
  const blocked = i18n.t('newChat.pendingQueue.workdirMissing');
  expect(view.getByRole('button', { name: queued })).toBeTruthy();
  view.rerender(row(entry.clientId));
  expect(view.getByText(entry.text)).toBeTruthy();
  expect(view.queryByRole('button', { name: queued })).toBeNull();
  const trigger = view.getByRole('button', { name: blocked });
  await act(async () => { fireEvent.keyDown(trigger, { key: 'Enter' }); });
  const edit = view.getByRole('menuitem', { name: i18n.t('newChat.pendingQueue.editAction') });
  await act(async () => { fireEvent.click(edit); });
  expect(props.onEdit).toHaveBeenCalledWith(entry);
  view.rerender(row());
  expect(view.queryByRole('button', { name: blocked })).toBeNull();
  expect(view.getByRole('button', { name: queued })).toBeTruthy();
});

describe('PendingQueueBubble merge actions', () => {
  it.each([
    ['text paste', 0], ['paste text', 1], ['paste paste', 0], ['text paste text', 1],
    ['paste text text', 2], ['text paste text text text', 3], ['text text text', 3], ['text locked text', 1],
    ['text reply', 0], ['text reply text', 1], ['reply text text', 2],
  ] as const)('limits the menu to the compatible suffix of %s', async (pattern, expected) => {
    const locked = new Set<string>();
    const queue = pattern.split(' ').map((kind, index) => {
      const row = queuedMessage({ clientId: kind === 'reply' ? 'question-reply:q:1' : String(index) });
      row.chatMessage.clientId = row.clientId;
      if (kind === 'locked') locked.add(row.clientId);
      if (kind === 'paste') row.chatMessage.pastedTextRanges = [{ start: 0, end: 6, display: 'paste' }];
      return row;
    });
    const entry = queue.at(-1)!;
    const mergeCount = manualQueueMergeRunLengths(queue, locked).get(entry.clientId) ?? 0;
    expect(mergeCount).toBe(expected);
    const rendered = render(createElement(PendingQueueBubble, {
      pluginUi: EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES,
      entry, index: queue.length - 1, count: queue.length, mergeCount, onMerge: vi.fn(),
      editingClientId: null, steeringClientIds: [], editLocks: [...locked], interactionLocks: [],
      onEdit: vi.fn(), onRemove: vi.fn(), onMove: vi.fn(),
    }), {
      wrapper: ({ children }: PropsWithChildren) =>
        createElement(MemoryRouter, null, createElement(ConfirmDialogProvider, { children })),
    });
    const trigger = rendered.getByRole('button', { name: i18n.t('newChat.pendingQueue.queued') });
    await act(async () => { fireEvent.keyDown(trigger, { key: 'Enter' }); });
    expect(rendered.getByRole('menuitem', { name: i18n.t('newChat.pendingQueue.editAction') })).toBeTruthy();
    expect(Boolean(rendered.queryByRole('menuitem', { name: i18n.t('newChat.pendingQueue.mergePrevious') }))).toBe(expected >= 2);
    expect(Boolean(rendered.queryByRole('menuitem', {
      name: i18n.t('newChat.pendingQueue.mergePreviousGroup', { count: mergeCount }),
    }))).toBe(expected > 2);
  });
});

describe('PendingQueueBubble steer action', () => {
  it.each([true, false])('offers steer only when the task can take it (steerable=%s)', async (steerable) => {
    const rendered = render(createElement(PendingQueueBubble, {
      pluginUi: EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES,
      entry: queuedMessage(),
      index: 0,
      count: 1,
      editingClientId: null,
      steeringClientIds: [],
      editLocks: [],
      interactionLocks: [],
      onEdit: () => {},
      onRemove: () => {},
      onMove: () => {},
      ...(steerable ? { onSteer: async () => true } : {}),
    }), {
      wrapper: ({ children }: PropsWithChildren) =>
        createElement(MemoryRouter, null, createElement(ConfirmDialogProvider, { children })),
    });
    await act(async () => {});
    const trigger = rendered.getByRole('button', { name: i18n.t('newChat.pendingQueue.queued') });
    await act(async () => { fireEvent.keyDown(trigger, { key: 'Enter' }); });

    expect(rendered.getByRole('menuitem', { name: i18n.t('newChat.pendingQueue.editAction') })).toBeTruthy();
    expect(Boolean(rendered.queryByRole('menuitem', { name: i18n.t('newChat.pendingQueue.steerAction') }))).toBe(steerable);
  });

  it.each([
    ['blocking interaction lock', { interactionLocks: ['session-rewind'] }],
    ['execution-pause paired with blocking lock', { interactionLocks: ['execution-pause', 'profile-coexistence'] }],
    ['read-only view', { readOnly: true }],
  ])('never opens an empty dropdown menu for %s', async (_label, overrides) => {
    const rendered = render(createElement(PendingQueueBubble, {
      pluginUi: EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES,
      entry: queuedMessage({ text: CONTINUE_AFTER_ERROR_PROMPT }),
      index: 0,
      count: 1,
      editingClientId: null,
      steeringClientIds: [],
      editLocks: [],
      interactionLocks: [],
      onEdit: () => {},
      onSteer: async () => true,
      onRemove: () => {},
      onMove: () => {},
      ...overrides,
    }), {
      wrapper: ({ children }: PropsWithChildren) =>
        createElement(MemoryRouter, null, createElement(ConfirmDialogProvider, { children })),
    });
    await act(async () => {});
    const trigger = rendered.getByRole('button', { name: i18n.t('newChat.pendingQueue.queued') }) as HTMLButtonElement;
    expect(trigger.disabled).toBe(true);
    await act(async () => {
      fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false });
      fireEvent.click(trigger);
      fireEvent.keyDown(trigger, { key: 'Enter' });
    });
    expect(rendered.queryByRole('menu')).toBeNull();
  });

  it('keeps cancel available (and omits steer/edit) on an execution-paused synthetic continue row', async () => {
    const onRemove = vi.fn();
    const rendered = render(createElement(PendingQueueBubble, {
      pluginUi: EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES,
      entry: queuedMessage({ clientId: 'continue-1', text: CONTINUE_AFTER_ERROR_PROMPT }),
      index: 0,
      count: 1,
      editingClientId: null,
      steeringClientIds: [],
      editLocks: [],
      interactionLocks: ['execution-pause'],
      onEdit: () => {},
      onSteer: async () => true,
      onRemove,
      onMove: () => {},
    }), {
      wrapper: ({ children }: PropsWithChildren) =>
        createElement(MemoryRouter, null, createElement(ConfirmDialogProvider, { children })),
    });
    await act(async () => {});
    const trigger = rendered.getByRole('button', { name: i18n.t('newChat.pendingQueue.queued') }) as HTMLButtonElement;
    expect(trigger.disabled).toBe(false);
    await act(async () => { fireEvent.keyDown(trigger, { key: 'Enter' }); });

    const cancelItem = rendered.getByRole('menuitem', { name: i18n.t('newChat.pendingQueue.cancelSend') });
    expect(cancelItem).toBeTruthy();
    expect(rendered.queryByRole('menuitem', { name: i18n.t('newChat.pendingQueue.steerAction') })).toBeNull();
    expect(rendered.queryByRole('menuitem', { name: i18n.t('newChat.pendingQueue.editAction') })).toBeNull();

    await act(async () => { fireEvent.click(cancelItem); });
    expect(onRemove).toHaveBeenCalledWith('continue-1');
  });

  it('labels a missing-workdir queue head clearly while keeping edit and cancel actions available', async () => {
    const onRemove = vi.fn();
    const onEdit = vi.fn();
    const entry = queuedMessage({ clientId: 'blocked-1', text: 'resend after worktree fix' });
    const rendered = render(createElement(PendingQueueBubble, {
      pluginUi: EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES,
      entry,
      index: 0,
      count: 1,
      editingClientId: null,
      steeringClientIds: [],
      editLocks: [],
      interactionLocks: [],
      missingWorkdirClientId: 'blocked-1',
      onEdit,
      onRemove,
      onMove: () => {},
    }), {
      wrapper: ({ children }: PropsWithChildren) =>
        createElement(MemoryRouter, null, createElement(ConfirmDialogProvider, { children })),
    });
    await act(async () => {});
    expect(rendered.queryByText(i18n.t('newChat.pendingQueue.queued'))).toBeNull();
    const trigger = rendered.getByRole('button', { name: i18n.t('newChat.pendingQueue.workdirMissing') }) as HTMLButtonElement;
    expect(trigger.disabled).toBe(false);
    await act(async () => { fireEvent.keyDown(trigger, { key: 'Enter' }); });
    const editItem = rendered.getByRole('menuitem', { name: i18n.t('newChat.pendingQueue.editAction') });
    expect(editItem).toBeTruthy();
    const cancelItem = rendered.getByRole('menuitem', { name: i18n.t('newChat.pendingQueue.cancelSend') });
    await act(async () => { fireEvent.click(cancelItem); });
    expect(onRemove).toHaveBeenCalledWith('blocked-1');
  });
});

describe('getPendingQueueRowPresentation', () => {
  it('allows messages sent by another session to steer without editing their source', () => {
    const presentation = getPendingQueueRowPresentation(
      queuedMessage({
        text: 'follow-up',
        persistedContent: 'follow-up',
        origin: {
          kind: 'session',
          senderSessionId: 'caller',
          displayText: 'follow-up',
          senderSessionTitle: 'Release checklist',
        },
      }),
    );

    expect(presentation).toMatchObject({
      isSession: true,
      isPlugin: false,
      isOrca: false,
      isScheduler: false,
      senderLabel: 'Release checklist',
      displayText: 'follow-up',
      canEdit: false,
      canSteer: true,
    });
    expect(
      getPendingQueueRowPresentation(
        queuedMessage({ origin: { kind: 'session', senderSessionId: 'caller', displayText: 'x' } }),
      ).senderLabel,
    ).toBeNull();
    expect(
      getPendingQueueRowPresentation(
        queuedMessage({
          origin: {
            kind: 'session',
            senderSessionId: 'bot-task',
            displayText: 'x',
            senderSessionTitle: 'Weekly feedback',
            senderBotId: 'bot-1',
            senderBotName: 'Cindy',
          },
        }),
      ),
    ).toMatchObject({ isSession: true, senderLabel: 'Cindy', senderBotId: 'bot-1' });
  });

  it('shows the message text, not the host envelope, for session items with attachments', () => {
    const origin = { kind: 'session' as const, senderSessionId: 'caller', displayText: 'see attached' };
    expect(
      getPendingQueueRowPresentation(
        queuedMessage({
          text: 'see attached',
          persistedContent: JSON.stringify({ text: 'see attached', images: [], files: [{ name: 'a.txt', path: '/a.txt' }] }),
          files: [{ name: 'a.txt', path: '/a.txt', category: 'file' } as never],
          origin,
        }),
      ).displayText,
    ).toBe('see attached');
    expect(
      getPendingQueueRowPresentation(
        queuedMessage({ text: '{"text":"x"}', persistedContent: '{"text":"x"}', origin }),
      ).displayText,
    ).toBe('{"text":"x"}');
  });

  it('uses orca sender and display text, keeping steer but disabling edit', () => {
    const presentation = getPendingQueueRowPresentation(
      queuedMessage({
        text: '[orca protocol text]',
        origin: {
          kind: 'orca',
          senderLabel: 'reviewer',
          displayText: '请看一下这个结论',
        },
      }),
    );

    expect(presentation).toEqual({
      isOrca: true,
      isScheduler: false,
      isSession: false,
      isPlugin: false,
      senderBotId: null,
      senderLabel: 'reviewer',
      displayText: '请看一下这个结论',
      rangedSourceText: null,
      isSyntheticTrigger: false,
      syntheticKind: null,
      canEdit: false,
      canSteer: true,
    });
  });

  it('counts system batches without changing their content or permissions', () => {
    const body = 'Worker A (worker-1): done\nA full report\nWorker B (worker-2): error\nB full report';
    const origin = { kind: 'orca' as const, senderLabel: 'A', senderSessionId: 'worker-1', displayText: body };
    const presentation = getPendingQueueRowPresentation(queuedMessage({ origin }));
    expect(presentation.senderLabel).toBe('A');
    const batch = getPendingQueueRowPresentation(queuedMessage({
      origin: { ...origin, autoBridge: true, autoBridgeBatchCount: 2 },
    }));
    expect(batch).toEqual({ ...presentation,
      senderLabel: i18n.t('chat.userMessage.orcaFromWorkerBatch', { count: 2 }), displayText: body });
  });

  it('marks scheduler heartbeat rows with schedule name, hides silent-run suffix, locks edit but allows steer', () => {
    const presentation = getPendingQueueRowPresentation(
      queuedMessage({
        text: 'PR #971 heartbeat prompt\n\n---\n[Silent scheduled run]\n...',
        persistedContent: 'PR #971 heartbeat prompt',
        origin: {
          kind: 'scheduler',
          scheduleId: 'sch-1',
          scheduleName: 'PR #971 心跳',
        },
      }),
    );

    expect(presentation).toEqual({
      isOrca: false,
      isScheduler: true,
      isSession: false,
      isPlugin: false,
      senderBotId: null,
      senderLabel: 'PR #971 心跳',
      displayText: 'PR #971 heartbeat prompt',
      rangedSourceText: null,
      isSyntheticTrigger: false,
      syntheticKind: null,
      canEdit: false,
      canSteer: true,
    });

    const blocked = getPendingQueueRowPresentation(
      queuedMessage({
        text: 'silent script dispatch',
        steerBlocked: true,
        origin: {
          kind: 'scheduler',
          scheduleId: 'sch-script',
          scheduleName: 'Script dispatch',
        },
      }),
    );
    expect(blocked.canEdit).toBe(false);
    expect(blocked.canSteer).toBe(false);
  });

  it('falls back to queued text when orca display text is absent', () => {
    const presentation = getPendingQueueRowPresentation(
      queuedMessage({
        text: 'raw queued text',
        origin: {
          kind: 'orca',
          senderLabel: 'Lead',
        },
      }),
    );

    expect(presentation.displayText).toBe('raw queued text');
  });

  it('marks plugin-dispatched rows as read-only rows named after the plugin', () => {
    const presentation = getPendingQueueRowPresentation(
      queuedMessage({ sourcePlugin: { pluginId: 'ghost-github', name: 'GitHub' } }),
    );

    expect(presentation).toMatchObject({
      isPlugin: true,
      isSession: false,
      senderLabel: 'GitHub',
      displayText: 'queued text',
      canEdit: false,
      canSteer: false,
    });
  });

  it('names the plugin, not the source task, when a plugin dispatches inside a task', () => {
    const presentation = getPendingQueueRowPresentation(
      queuedMessage({
        sourcePlugin: { pluginId: 'ghost-github', name: 'GitHub' },
        origin: { kind: 'session', senderSessionId: 'src', displayText: 'queued text', senderSessionTitle: 'Planner' },
      }),
    );
    expect(presentation).toMatchObject({ isPlugin: true, isSession: false, senderLabel: 'GitHub', canEdit: false });
  });

  it('keeps the unfolded plugin text with its pasted ranges so the bubble folds them once', () => {
    const raw = 'before PASTED after';
    const presentation = getPendingQueueRowPresentation(
      queuedMessage({
        sourcePlugin: { pluginId: 'ghost-github', name: 'GitHub' },
        persistedContent: JSON.stringify({ text: raw }),
        chatMessage: {
          ...queuedMessage().chatMessage,
          pastedTextRanges: [{ start: 7, end: 13, display: '[Pasted]' }],
        },
      }),
    );
    expect(presentation.displayText).toBe('before [Pasted] after');
    expect(presentation.rangedSourceText).toBe(raw);
  });

  it('leaves the plugin sender label empty when the plugin name is unknown', () => {
    expect(
      getPendingQueueRowPresentation(queuedMessage({ sourcePlugin: { pluginId: 'ghost-x' } })).senderLabel,
    ).toBeNull();
  });

  it('never presents hook channel rows (hook:<conn> scheduler origins) as automation, but keeps them locked', () => {
    const presentation = getPendingQueueRowPresentation(
      queuedMessage({
        origin: { kind: 'scheduler', scheduleId: 'hook:conn-1', scheduleName: 'Hook · Team Slack' },
      }),
    );
    expect(presentation).toMatchObject({
      isScheduler: false,
      isSession: false,
      isPlugin: false,
      senderLabel: null,
      canEdit: false,
      canSteer: false,
    });
  });

  it('keeps regular queued messages editable and steerable', () => {
    const presentation = getPendingQueueRowPresentation(queuedMessage());

    expect(presentation).toMatchObject({
      isOrca: false,
      senderLabel: null,
      displayText: 'queued text',
      canEdit: true,
      canSteer: true,
      isSyntheticTrigger: false,
    });
  });

  it('hides private quote markers from quoted queue rows and their editor', () => {
    const entry = queuedMessage({
      text: '> <!-- cindy-composer-quote -->\n> quoted\n\nreply',
      chatMessage: {
        clientId: 'client-1',
        role: 'user',
        content: '> <!-- cindy-composer-quote -->\n> quoted\n\nreply',
        quotesEncoded: true,
      },
    });

    const presentation = getPendingQueueRowPresentation(entry);

    expect(presentation.displayText).toBe('> quoted\n\nreply');
    expect(resolvePendingQueueEditSubmission(entry, presentation.displayText)).toBeNull();
    expect(resolvePendingQueueEditSubmission(entry, '> quoted\n\nrevised reply'))
      .toBe('> quoted\n\nrevised reply');
  });

  it('masks a serialized pending welcome and offers no edit or steer', () => {
    const text = '[UI_ACTION_TRIGGER]Say hello using cached project/task hints.';
    const restored = JSON.parse(JSON.stringify(queuedMessage({ text, persistedContent: text })));
    expect(getPendingQueueRowPresentation(restored)).toMatchObject({
      isSyntheticTrigger: true, syntheticKind: 'generic', canEdit: false, canSteer: false,
    });
  });

  it('flags synthetic [UI_ACTION_TRIGGER] rows and locks edit/steer', () => {
    const presentation = getPendingQueueRowPresentation(
      queuedMessage({ text: '[UI_ACTION_TRIGGER] The previous turn errored partway through.' }),
    );

    expect(presentation).toMatchObject({
      isSyntheticTrigger: true,
      canEdit: false,
      canSteer: false,
      syntheticKind: 'generic',
    });
  });

  it('labels exact continue prompts as continue-kind synthetic triggers', () => {
    for (const text of [CONTINUE_AFTER_APP_EXIT_PROMPT, CONTINUE_AFTER_ERROR_PROMPT]) {
      expect(getPendingQueueRowPresentation(queuedMessage({ text }))).toMatchObject({
        isSyntheticTrigger: true,
        syntheticKind: 'continue',
        canEdit: false,
        canSteer: false,
      });
    }
  });
});

it('keeps answered question replies non-editable and non-steerable', () => {
  const answered = queuedMessage({ clientId: 'question-reply:answered:request-1:digest' });
  expect(getPendingQueueRowPresentation(answered)).toMatchObject({ canEdit: false, canSteer: false });
});

it('decodes forwarded queue display without mutating the queued body', () => {
  const content = '[来源] 用户原话由宿主从已接收的输入原样保留。\n用户原话："只检查"\nagent补充："第一段\\n第二段"';
  const entry = queuedMessage({ text: content, persistedContent: content, origin: { kind: 'session', senderSessionId: 'sender', displayText: content } });
  expect(getPendingQueueRowPresentation(entry).displayText).toContain('第一段\n第二段');
  expect(entry.persistedContent).toBe(content);
  expect(getPendingQueueRowPresentation(queuedMessage({ text: content })).displayText).toBe(content);
});

describe('pending queue timeline', () => {
  it('omits card answers before history arrives without consuming their queued payload', () => {
    const first = queuedMessage().chatMessage;
    const answer = { ...first, clientId: 'question-reply:answered:request-1' };
    const supplement = { ...first, clientId: 'question-reply:request-2' };
    const pending = [answer, first, supplement];
    expect(appendPendingQueueItems([], pending, []).map(item => item.key))
      .toEqual(['msg-client-1', 'msg-question-reply:request-2']);
    expect(pending).toEqual([answer, first, supplement]);
    expect(appendPendingQueueItems([], [answer], [])).toEqual([]);
  });

  it('omits remote-exec background wakeups while keeping visible messages and other triggers', () => {
    const first = queuedMessage().chatMessage;
    const bgWakeup = {
      ...first,
      clientId: 'remote-exec-bg:job-batch-1',
      content: `${UI_ACTION_TRIGGER_PREFIX}Background command bg_1 completed (exit code 0).`,
    };
    const otherTrigger = {
      ...first,
      clientId: 'mivo-trigger-1',
      content: `${UI_ACTION_TRIGGER_PREFIX} regenerate image`,
    };
    expect(appendPendingQueueItems([], [bgWakeup], [])).toEqual([]);
    expect(appendPendingQueueItems([], [bgWakeup, first, otherTrigger], []).map(item => item.key))
      .toEqual(['msg-client-1', 'msg-mivo-trigger-1']);
  });

  it('keeps queue order and the delivered message key while dropping stale queue echoes', () => {
    const first = queuedMessage().chatMessage;
    const second = { ...first, clientId: 'second', content: 'second' };
    const pending = appendPendingQueueItems([], [first, second, first], []);
    expect(pending.map(item => item.key)).toEqual(['msg-client-1', 'msg-second']);
    const delivered = { type: 'message' as const, key: 'msg-client-1', message: first };
    const result = appendPendingQueueItems([delivered], [first, second], [first]);
    expect(result).toEqual([delivered, pending[1]]);
    expect(result[0]).toBe(delivered);
  });
});

describe('PendingQueuePanel hidden remote-exec wakeups', () => {
  it('returns null when only remote-exec-bg entries are queued', () => {
    const bg = queuedMessage({
      clientId: 'remote-exec-bg:only-1',
      text: `${UI_ACTION_TRIGGER_PREFIX}Background command bg_1 exited.`,
    });
    const { container } = render(
      createElement(
        Tooltip.Provider,
        null,
        createElement(PendingQueuePanel, {
          queue: [bg],
          expanded: false,
          onToggle: () => {},
          onRemove: () => {},
        }),
      ),
    );
    expect(container.firstChild).toBeNull();
  });

  it('filters hidden wakeups in collapsed mode and maps ArrowDown across hidden rows', () => {
    const onReorder = vi.fn();
    const bg = queuedMessage({
      clientId: 'remote-exec-bg:mid-1',
      text: `${UI_ACTION_TRIGGER_PREFIX}Background command bg_2 exited.`,
    });
    const rows = ['u1', 'u2', 'u3', 'u4', 'u5'].map((id) => queuedMessage({ clientId: id, text: `msg ${id}` }));
    const { container } = render(
      createElement(
        Tooltip.Provider,
        null,
        createElement(PendingQueuePanel, {
          queue: [rows[0], bg, rows[1], rows[2], rows[3], rows[4]],
          expanded: false,
          onToggle: () => {},
          onRemove: () => {},
          onReorder,
        }),
      ),
    );
    expect(container.textContent).not.toContain('系统指令');
    expect(container.querySelectorAll('[role="listitem"]').length).toBe(3);
    const firstHandle = container.querySelector('.pending-queue-drag-handle') as HTMLButtonElement;
    fireEvent.keyDown(firstHandle, { key: 'ArrowDown' });
    expect(onReorder).toHaveBeenCalledWith('u1', 3);
  });
});

describe('findLatestEditableQueuedMessage and PendingQueueBubble edit shortcut', () => {
  it('picks the latest editable visible message and skips non-editable trailing entries', () => {
    const editableOld = queuedMessage({ clientId: 'user-1', text: 'first' });
    const editableLatest = queuedMessage({ clientId: 'user-2', text: 'second' });
    const otherTask = queuedMessage({
      clientId: 'session-3',
      text: 'from task',
      origin: { kind: 'session', senderSessionId: 'other', senderSessionTitle: 'Other', displayText: 'from task' },
    });
    const scheduled = queuedMessage({
      clientId: 'sched-4',
      text: 'scheduled',
      origin: { kind: 'scheduler', scheduleId: 's1', scheduleName: 'Daily' },
    });
    const pluginMsg = queuedMessage({
      clientId: 'plugin-5',
      text: 'from plugin',
      sourcePlugin: { pluginId: 'ext-1', name: 'Ext' },
    });
    const orcaMsg = queuedMessage({
      clientId: 'orca-6',
      text: 'orca',
      origin: { kind: 'orca', senderLabel: 'Worker' },
    });
    const synthetic = queuedMessage({
      clientId: 'sys-7',
      text: CONTINUE_AFTER_APP_EXIT_PROMPT,
    });
    const hidden = queuedMessage({
      clientId: 'remote-exec-bg:mid-8',
      text: `${UI_ACTION_TRIGGER_PREFIX}wakeup`,
    });
    const pendingEnqueue = queuedMessage({
      clientId: 'pending-9',
      text: 'sending',
      isPendingEnqueue: true,
    });
    const remoteOutbox = queuedMessage({
      clientId: 'remote-10',
      text: 'waiting remote',
      remoteDelivery: { state: 'waiting' },
    });
    const steering = queuedMessage({ clientId: 'steer-11', text: 'steering' });
    const editLocked = queuedMessage({ clientId: 'locked-12', text: 'locked' });

    const queue = [
      editableOld,
      editableLatest,
      otherTask,
      scheduled,
      pluginMsg,
      orcaMsg,
      synthetic,
      hidden,
      pendingEnqueue,
      remoteOutbox,
      steering,
      editLocked,
    ];

    const picked = findLatestEditableQueuedMessage(queue, {
      steeringClientIds: ['steer-11'],
      editLocks: ['locked-12'],
      interactionLocks: [EXECUTION_PAUSE_LOCK_ID],
    });
    expect(picked?.clientId).toBe('user-2');

    expect(
      findLatestEditableQueuedMessage(queue, {
        steeringClientIds: ['steer-11'],
        editLocks: ['locked-12'],
        interactionLocks: ['pending-queue-panel'],
      }),
    ).toBeNull();

    expect(
      findLatestEditableQueuedMessage(queue, {
        steeringClientIds: [],
        editLocks: [],
        interactionLocks: [],
        readOnly: true,
      }),
    ).toBeNull();

    expect(
      resolvePendingQueueRowAvailability({
        entry: remoteOutbox,
        index: 0,
        count: 1,
        steeringClientIds: [],
        editLocks: [],
        interactionLocks: [],
      }).canEdit,
    ).toBe(false);
  });

  it('shows the Up Arrow shortcut hint on the Edit menu item without changing its accessible name', () => {
    const entry = queuedMessage({
      clientId: 'shortcut-1',
      text: 'latest editable',
      chatMessage: { ...queuedMessage().chatMessage, clientId: 'shortcut-1', content: 'latest editable' },
    });
    const rendered = render(
      createElement(
        MemoryRouter,
        null,
        createElement(
          Tooltip.Provider,
          null,
          createElement(
            ConfirmDialogProvider,
            null,
            createElement(PendingQueueBubble, {
              pluginUi: EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES,
              entry,
              index: 0,
              count: 1,
              editingClientId: null,
              steeringClientIds: [],
              editLocks: [],
              interactionLocks: [],
              editShortcut: '↑',
              onEdit: vi.fn(),
              onMove: vi.fn(),
              onRemove: vi.fn(),
            }),
          ),
        ),
      ),
    );
    const trigger = rendered.getByRole('button', { name: i18n.t('newChat.pendingQueue.queued') });
    fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false });
    fireEvent.click(trigger);
    const editItem = rendered.getByRole('menuitem', { name: i18n.t('newChat.pendingQueue.editAction') });
    expect(editItem.getAttribute('aria-keyshortcuts')).toBe('ArrowUp');
    expect(editItem.textContent).toContain('↑');
  });
});

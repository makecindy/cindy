// @vitest-environment jsdom
import { act, fireEvent, render } from '@testing-library/react';
import { createElement, type PropsWithChildren } from 'react';
import { MemoryRouter } from 'react-router-dom';
import { EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES } from '@/cindy-brain/PluginUiContributions';
import { PendingQueueBubble } from '@/components/chat/PendingQueueBubble';
import { PendingQueuePanel } from '@/components/new-chat/PendingQueuePanel';
import { appendPendingQueueItems } from '@/components/chat/pendingQueueItems';
import { ConfirmDialogProvider } from '@/components/ui/confirm-dialog-provider';
import { Tooltip } from '@/components/ui/tooltip';
import { describe, expect, it, vi } from 'vitest';
import { i18n } from '@/i18n';
import { stringifyUserContent } from '@/lib/imageRef';
import { updateQueuedMessageText } from '../../shared/agentInputQueue';

import {
  CONTINUE_AFTER_APP_EXIT_PROMPT,
  CONTINUE_AFTER_ERROR_PROMPT,
  UI_ACTION_TRIGGER_PREFIX,
} from '../../shared/interruptedTurn';
import {
  getPendingQueueRowPresentation,
  resolvePendingQueueEditSubmission,
} from '@/components/new-chat/pendingQueueRowPresentation';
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

// Unit / #11043 QA: a composer item keeps a persistence envelope after editing.
// Existing plugin fixtures use plain persisted text, so they bypass the faulty body path.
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
});

// Unit through the real queue bubble: a retained input keeps its text and
// the existing explicit retry and delete actions, regardless of why it failed.
it('offers retry and delete for an unsent input', async () => {
  const view = render(createElement(PendingQueueBubble, {
    pluginUi: EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES,
    entry: queuedMessage({ remoteDelivery: { state: 'failed' } }),
    index: 0, count: 0, editingClientId: null, steeringClientIds: [],
    editLocks: [], interactionLocks: [], retainedUnsent: true,
    onEdit: vi.fn(), onRemove: vi.fn(), onMove: vi.fn(),
    onRetryDelivery: vi.fn(), onDiscardDelivery: vi.fn(),
  }), {
    wrapper: ({ children }: PropsWithChildren) =>
      createElement(MemoryRouter, null, createElement(ConfirmDialogProvider, { children })),
  });
  await act(async () => {});
  expect(view.getByText('queued text', { exact: true })).toBeTruthy();
  expect(view.getByRole('button', { name: i18n.t('newChat.remoteOutbox.retry') })).toBeTruthy();
  expect(view.getByRole('button', { name: i18n.t('newChat.remoteOutbox.delete') })).toBeTruthy();
});

// 插件引擎不支持同轮插话时，任务视图不传 onSteer：排队消息的菜单不出现插话，其他操作照旧。
// 缺口：此前插话项始终显示，点了之后变成报错。最小失败输入：不传 onSteer 的普通排队消息。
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

  // Unit regression: a locked/read-only queue badge must disable Radix's trigger
  // so clicking/pressing Enter cannot open an empty floating menu bar, while an
  // execution-paused synthetic continue row remains cancellable without steer/edit.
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
    // Without attachments a literal JSON message stays verbatim.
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

  // 回归：批次 origin 即使带首个 Worker 的名字，也必须保留总数与正文（unit）。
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

  it('marks scheduler heartbeat rows with schedule name, hides silent-run suffix, locks edit/steer', () => {
    // 撞忙排队的心跳:text 带隐藏静默协议后缀,展示用 persistedContent(原始 prompt);
    // 机器生成 → 保留重排/删除,禁编辑/steer。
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
      canSteer: false,
    });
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
    // error-tail-banner:coordinator 续跑分支入队的合成指令,面板按此标记显示
    // i18n 遮蔽标签,禁编辑/steer(改了指令就不是规范化续跑了)。
    const presentation = getPendingQueueRowPresentation(
      queuedMessage({ text: '[UI_ACTION_TRIGGER] The previous turn errored partway through.' }),
    );

    expect(presentation).toMatchObject({
      isSyntheticTrigger: true,
      canEdit: false,
      canSteer: false,
      // 非续跑常量的合成触发(如 Mivo 图片按钮)→ 中性「系统指令」标签,
      // 不得错标为「继续未完成的任务」(review P2)。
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

// Unit regression: pending task input must show the same paragraphs as delivered
// history, while its send payload and an ordinary user's draft stay literal.
it('decodes forwarded queue display without mutating the queued body', () => {
  const content = '[来源] 用户原话由宿主从已接收的输入原样保留。\n用户原话："只检查"\nagent补充："第一段\\n第二段"';
  const entry = queuedMessage({ text: content, persistedContent: content, origin: { kind: 'session', senderSessionId: 'sender', displayText: content } });
  expect(getPendingQueueRowPresentation(entry).displayText).toContain('第一段\n第二段');
  expect(entry.persistedContent).toBe(content);
  expect(getPendingQueueRowPresentation(queuedMessage({ text: content })).displayText).toBe(content);
});

// Queue bubbles now share the transcript key. Previous tests covered menu labels,
// not independent queue/history arrival: this unit regression prevents double rows
// and keeps pending input out of turn grouping (minimum: one stale queue echo).
describe('pending queue timeline', () => {
  // PR #9727: an accepted answer is already visible on its card. Previous
  // timeline coverage only tested deduplication against history. Tier: unit.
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

  // Unit: cindy_exec background-command exit wakeups enqueue under remote-exec-bg:
  // while a turn is busy; hiding them prevents a confusing 「系统指令 · 排队中」 bubble.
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

// Unit: PendingQueuePanel must hide remote-exec-bg wakeups, render nothing when
// only hidden entries exist, and map keyboard reorder targets across hidden rows.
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
    // Moving u1 (visible 0) down past u2 (visible 1) inserts before u3 (raw index 3 in [u1, bg, u2, u3, u4, u5]).
    expect(onReorder).toHaveBeenCalledWith('u1', 3);
  });
});

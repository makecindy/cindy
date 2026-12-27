// @vitest-environment jsdom

import { createElement, createRef } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MemoryRouter } from 'react-router-dom';
import { Tooltip } from '@/components/ui/tooltip';
import { ConfirmDialogProvider } from '@/components/ui/confirm-dialog-provider';
import { UserMessage } from '../components/chat/UserMessage';
import { AssistantMessage } from '../components/chat/AssistantMessage';
import { SelectionQuoteButton } from '../components/chat/SelectionQuoteButton';
import { EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES, PluginUiProvider } from '@/cindy-brain/PluginUiContributions';
import { __resetInstalledGhostsStoreForTest } from '@/cindy-brain/useInstalledGhosts';
import type { InstalledGhost } from '../../shared/ghost';
import { clearDraft, getDraft } from '@/lib/composerDraftStore';

const openPluginUiView = vi.hoisted(() => vi.fn(async () => {}));
const toastError = vi.hoisted(() => vi.fn());
vi.mock('@/lib/toast', () => ({ toast: { error: toastError } }));
vi.mock('@/features/right-sidebar/lib/openPluginUiView', () => ({ openPluginUiView }));

const outsideSelectionCase = vi.hoisted(() => () => {
  throw new Error('This selection case must not render or invoke an unrelated feature');
});

vi.mock('@/contexts/AuthContext', () => ({ useAuth: () => ({ user: { id: 'selection-test' } }) }));
vi.mock('@/features/bots/useRemoteBots', () => ({ useRemoteBots: () => [] }));
vi.mock('@/features/bots/BotSessionTaskLink', () => ({ useBotTaskSession: () => ({
  resolved: true, targetId: null, row: null, session: null, activity: null,
}) }));
vi.mock('@/cindy-brain/ghostUnreadStore', () => ({ useElementVisible: () => ({ ref: () => {}, visible: false }) }));
vi.mock('@/contexts/PrRefsContext', () => ({
  usePrActions: () => ({}), usePrRefsForSession: () => [],
  usePrStatuses: () => ({ statuses: new Map(), successfulStatuses: new Map() }),
}));
vi.mock('@cindy/maker-shared', async () => {
  const { leadingSlashInvocation } = await import('@cindy/maker-shared/composer-palette');
  const { normalizeTaskTags, reconcileTaskTags } = await import('../../../../../packages/maker-shared/src/taskTags');
  const sessionPrRefs = await import('../../../../../packages/maker-shared/src/sessionPrRefs');
  const prDetails = await import('../../../../../packages/maker-shared/src/prDetails');
  const workingStatus = await import('../../../../../packages/maker-shared/src/workingStatus');
  return { leadingSlashInvocation, normalizeTaskTags, reconcileTaskTags, ...sessionPrRefs, ...prDetails, ...workingStatus };
});
vi.mock('@cindy/device-link', async () => ({
  ...await import('../../../../../packages/device-link/src/composerDraft'),
  ...await import('../../../../../packages/device-link/src/sharedTaskPeer'),
  ...await import('../../../../../packages/device-link/src/metadataContinuity'),
  ...await import('../../../../../packages/device-link/src/modelFavorites'),
}));
vi.mock('@/lib/makerChatStore', () => ({ makerChatStore: {} }));
vi.mock('../components/chat/UserMessageEditBox', () => ({ UserMessageEditBox: outsideSelectionCase }));
vi.mock('../components/chat/ImageLightbox', () => ({ ImageLightbox: outsideSelectionCase }));
vi.mock('../components/chat/ToolPayloadLightbox', () => ({ ToolPayloadLightbox: outsideSelectionCase }));
vi.mock('../components/chat/ModelLightbox', () => ({ ModelLightbox: outsideSelectionCase }));
vi.mock('../components/chat/useFileChipContextMenu', () => ({ useFileChipContextMenu: outsideSelectionCase }));
vi.mock('@/features/bots/BotSessionTaskResultCard', () => ({ BotSessionTaskResultCard: outsideSelectionCase }));
vi.mock('@/components/ui/file-type-icon', () => ({ FileTypeIcon: outsideSelectionCase }));
vi.mock('../components/chat/ErrorMessageCard', () => ({ ErrorMessageCard: outsideSelectionCase }));
vi.mock('@/i18n', async () => {
  const { createInstance } = await import('i18next');
  const i18n = createInstance();
  await i18n.init({ lng: 'en', resources: {} });
  return { i18n, DEFAULT_LOCALE: 'en' };
});
vi.mock('../../shared/usageModelLabel', () => ({ formatModelShort: outsideSelectionCase }));
vi.mock('@/lib/modelShortLabel', () => ({ formatModelShortLabel: outsideSelectionCase }));
vi.mock('../components/chat/AutomationOriginBadge', () => ({
  AutomationOriginBadge: outsideSelectionCase,
  MessageSourceLabelShell: ({ label }: { label: string }) => label,
}));
vi.mock('../components/chat/GhostToolCard', () => ({
  CARD_EXPAND_TOGGLE_EVENT: 'xdt-card-expand-toggle',
  GhostToolCard: outsideSelectionCase,
  MailCardEditor: outsideSelectionCase,
}));
vi.mock('react-i18next', async (importOriginal) => {
  const t = (key: string) => key;
  return { ...(await importOriginal<typeof import('react-i18next')>()), useTranslation: () => ({ t, i18n: { language: 'en' } }) };
});

const sessionId = 'selection-plugin-task';
const userText = 'Please inspect this answer';
const firstAnswer = 'First selected sentence.';
const secondAnswer = 'Second selected sentence.';
const reply = `${firstAnswer} ${secondAnswer}`;

const selectionGhost = {
  enabled: true,
  dir: '/fixture',
  approval: { state: 'approved', revision: 'one' },
  manifest: {
    schemaVersion: 3,
    id: 'highlighter',
    name: 'Highlighter',
    kind: 'chip',
    entry: 'main.js',
    version: '1.0.0',
    tools: [{ name: 'annotate', description: 'Annotate selection' }],
    mcpApps: {
      ui: {
        resources: [{ uri: 'ui://selection', file: 'selection.html', prefersBorder: true }],
        tools: { annotate: { visibility: ['app'] } },
      },
      host: {
        views: [{ id: 'selection-view', title: 'Selection view', resourceUri: 'ui://selection', scope: 'task' }],
        contributions: [
          { id: 'selection-view-action', title: 'Inspect selection', position: 'message.selection',
            view: 'selection-view', arguments: { filter: 'quote' }, match: { roles: ['assistant'] } },
          { id: 'selection-tool-action', title: 'Annotate selection', position: 'message.selection',
            tool: 'annotate', arguments: { scope: 'declared' }, match: { roles: ['assistant'] } },
          { id: 'selection-user-action', title: 'User only selection', position: 'message.selection',
            tool: 'annotate', match: { roles: ['user'] } },
        ],
      },
    },
  },
} as unknown as InstalledGhost;

let invoke: ReturnType<typeof vi.fn>;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['requestAnimationFrame', 'cancelAnimationFrame'] });
  __resetInstalledGhostsStoreForTest();
  openPluginUiView.mockReset();
  toastError.mockClear();
  openPluginUiView.mockResolvedValue(undefined);
  invoke = vi.fn(async (_session: unknown, input: { op: string }) =>
    input.op === 'native-interest' ? { updates: [] } : {});
  vi.stubGlobal('electronAPI', {
    ghosts: { listSync: () => ({ ghosts: [selectionGhost] }), onChanged: () => () => {} },
    maker: {
      mcpApps: invoke,
      onPluginUiState: () => () => {},
      onPluginUiAction: () => () => {},
    },
    onSelectionContextMenuAddToChat: () => () => {},
  });
});

afterEach(() => {
  cleanup();
  clearDraft(sessionId);
  window.getSelection()?.removeAllRanges();
  __resetInstalledGhostsStoreForTest();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

async function renderStream(options: {
  onAskInSideChat?: (quote: string) => Promise<boolean>;
  nextUser?: string;
  replyText?: string;
  dismissOnCopy?: boolean;
} = {}) {
  const containerRef = createRef<HTMLDivElement>();
  await act(async () => {
    render(createElement(MemoryRouter, null,
      createElement(Tooltip.Provider, null,
        createElement(ConfirmDialogProvider, null,
          createElement(PluginUiProvider, null,
            createElement('div', { ref: containerRef },
              createElement(UserMessage, { pluginUi: EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES,
                workingDir: '', content: userText,
                createdAt: '2026-11-09T10:00:00Z', sharedAuthorName: 'Message author',
              }),
              createElement(AssistantMessage, { pluginUi: EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES,
                workingDir: '', content: options.replyText ?? reply,
                createdAt: '2026-11-09T10:01:00Z', ghostReplyPending: true,
                showActionBar: true, turnCostUsd: 0.001,
              }),
              options.nextUser && createElement(UserMessage, { pluginUi: EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES,
                workingDir: '', content: options.nextUser,
              }),
              createElement(SelectionQuoteButton, { sessionId, draftKey: sessionId, containerRef,
                dismissOnCopy: options.dismissOnCopy ?? true, onAskInSideChat: options.onAskInSideChat }),
            ),
          ),
          createElement('p', null, 'Outside the message stream'),
        ),
      ),
    ));
  });
  return containerRef.current!;
}

function selectText(start: HTMLElement, end = start, startOffset = 0, endOffset?: number) {
  const startNode = document.createTreeWalker(start, NodeFilter.SHOW_TEXT).nextNode()!;
  const endNode = document.createTreeWalker(end, NodeFilter.SHOW_TEXT).nextNode()!;
  const range = document.createRange();
  range.setStart(startNode, startOffset);
  range.setEnd(endNode, endOffset ?? endNode.textContent!.length);
  Object.defineProperty(range, 'getClientRects', {
    value: () => [new DOMRect(120, 100, 160, 20)],
  });
  const selection = window.getSelection()!;
  selection.removeAllRanges();
  selection.addRange(range);
  fireEvent.mouseUp(end);
  act(() => { vi.advanceTimersByTime(16); });
  return selection;
}

function pluginActionCalls() {
  return invoke.mock.calls.filter(([, input]) => (input as { op?: string }).op === 'plugin-action');
}

describe('message.selection plugin actions in SelectionQuoteButton', () => {
  it('hands the exact snippet snapshot to a view action page input only on click', async () => {
    await renderStream();
    selectText(screen.getByText(reply), screen.getByText(reply), 0, firstAnswer.length);
    expect(openPluginUiView).not.toHaveBeenCalled();
    expect(screen.queryByRole('button', { name: 'User only selection' })).toBeNull();
    const button = screen.getByRole('button', { name: 'Inspect selection' });
    expect(screen.getByRole('button', { name: 'Annotate selection' })).toBeTruthy();
    await act(async () => { fireEvent.click(button); });
    await waitFor(() => expect(openPluginUiView).toHaveBeenCalledWith('highlighter', 'selection-view', sessionId,
      { filter: 'quote', selection: firstAnswer }, undefined));
    expect(pluginActionCalls()).toEqual([]);
    expect(screen.queryByRole('button', { name: 'Inspect selection' })).toBeNull();
  });

  it('hands the exact snippet snapshot to a tool action only on click', async () => {
    await renderStream();
    selectText(screen.getByText(reply), screen.getByText(reply), 0, firstAnswer.length);
    expect(pluginActionCalls()).toEqual([]);
    fireEvent.click(screen.getByRole('button', { name: 'Annotate selection' }));
    await waitFor(() => expect(pluginActionCalls()).toHaveLength(1));
    expect(pluginActionCalls()[0]).toEqual([sessionId, {
      op: 'plugin-action', instanceId: 'highlighter', id: 'selection-tool-action',
      value: undefined, selection: firstAnswer,
    }]);
    expect(openPluginUiView).not.toHaveBeenCalled();
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Annotate selection' })).toBeNull());
  });

  it('reports a tool failure after scrolling dismisses the selection toolbar', async () => {
    await renderStream();
    let rejectAction!: (error: Error) => void;
    const action = new Promise<never>((_, reject) => { rejectAction = reject; });
    invoke.mockImplementation(async (_, input) => input.op === 'plugin-action' ? action : { updates: [] });
    selectText(screen.getByText(reply));
    fireEvent.click(screen.getByRole('button', { name: 'Annotate selection' }));
    await waitFor(() => expect(pluginActionCalls()).toHaveLength(1));
    fireEvent.scroll(document);
    expect(screen.queryByRole('button', { name: 'Annotate selection' })).toBeNull();
    await act(async () => { rejectAction(new Error('tool failed')); });
    expect(toastError).toHaveBeenCalledExactlyOnceWith('pluginUi.actionFailed');
  });

  it('updates the snapshot when the user selects different text in the same AI reply', async () => {
    await renderStream();
    const answer = screen.getByText(reply);
    selectText(answer, answer, 0, firstAnswer.length);
    expect(screen.getByRole('button', { name: 'Annotate selection' })).toBeTruthy();
    selectText(answer, answer, firstAnswer.length + 1, reply.length);
    fireEvent.click(screen.getByRole('button', { name: 'Annotate selection' }));
    await waitFor(() => expect(pluginActionCalls()).toHaveLength(1));
    expect(pluginActionCalls()[0]![1]).toMatchObject({ selection: secondAnswer });
  });

  it('updates the snapshot when a keyboard selection change shrinks the same AI reply', async () => {
    const rangeRectDescriptor = Object.getOwnPropertyDescriptor(Range.prototype, 'getClientRects');
    Object.defineProperty(Range.prototype, 'getClientRects', {
      configurable: true,
      value: () => [new DOMRect(120, 100, 160, 20)],
    });
    try {
      await renderStream();
      const answer = screen.getByText(reply);
      const selection = selectText(answer);
      const textNode = document.createTreeWalker(answer, NodeFilter.SHOW_TEXT).nextNode()!;
      act(() => {
        selection.extend(textNode, firstAnswer.length);
        document.dispatchEvent(new Event('selectionchange'));
      });
      expect(selection.toString()).toBe(firstAnswer);
      fireEvent.click(screen.getByRole('button', { name: 'Annotate selection' }));
      await waitFor(() => expect(pluginActionCalls()).toHaveLength(1));
      expect(pluginActionCalls()[0]![1]).toMatchObject({ selection: firstAnswer });
    } finally {
      if (rangeRectDescriptor) Object.defineProperty(Range.prototype, 'getClientRects', rangeRectDescriptor);
      else delete (Range.prototype as { getClientRects?: unknown }).getClientRects;
    }
  });

  it('hides plugin actions for cross-message selections while the original cross-message quote keeps working', async () => {
    await renderStream();
    selectText(screen.getByText(userText), screen.getByText(reply));
    expect(screen.queryByRole('button', { name: 'Inspect selection' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Annotate selection' })).toBeNull();
    expect(screen.getByRole('button', { name: 'chat.quote.addToChat' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'chat.quote.addToChat' }));
    expect(getDraft(sessionId)?.text?.content?.[0]?.content).toEqual([
      { type: 'composerQuote', attrs: { text: `${userText}\n\n${reply}`, sourcePath: null, startLine: null, endLine: null } },
    ]);
  });

  it.each(['user message', 'assistant metadata', 'outside stream'] as const)(
    'hides plugin actions for a selection in the %s while keeping the original quote available', async (source) => {
      await renderStream();
      if (source === 'user message') {
        selectText(screen.getByText(userText));
      } else if (source === 'assistant metadata') {
        selectText(screen.getByText(reply), screen.getByText('chat.ghostHook.processing'));
      } else {
        selectText(screen.getByText(reply), screen.getByText('Outside the message stream'));
      }
      expect(screen.queryByRole('button', { name: 'Inspect selection' })).toBeNull();
      expect(screen.queryByRole('button', { name: 'Annotate selection' })).toBeNull();
      if (source === 'outside stream') {
        expect(screen.queryByRole('button', { name: 'chat.quote.addToChat' })).toBeNull();
      } else {
        expect(screen.getByRole('button', { name: 'chat.quote.addToChat' })).toBeTruthy();
      }
    },
  );

  it('hides plugin actions after the selection is cancelled', async () => {
    await renderStream();
    const selection = selectText(screen.getByText(reply), screen.getByText(reply), 0, firstAnswer.length);
    expect(screen.getByRole('button', { name: 'Inspect selection' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Annotate selection' })).toBeTruthy();
    act(() => {
      selection.removeAllRanges();
      document.dispatchEvent(new Event('selectionchange'));
    });
    expect(screen.queryByRole('button', { name: 'Inspect selection' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Annotate selection' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'chat.quote.addToChat' })).toBeNull();
  });

  it('keeps the original quote and side-chat actions unchanged when plugin actions are present', async () => {
    const onAskInSideChat = vi.fn(async (_quote: string) => true);
    await renderStream({ onAskInSideChat });
    const answer = screen.getByText(reply);
    let selection = selectText(answer);
    expect(screen.getByRole('button', { name: 'Inspect selection' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'chat.quote.addToChat' }));
    expect(getDraft(sessionId)?.text?.content?.[0]?.content).toEqual([
      { type: 'composerQuote', attrs: { text: reply, sourcePath: null, startLine: null, endLine: null } },
    ]);
    expect(selection.isCollapsed).toBe(true);
    expect(screen.queryByRole('button', { name: 'Inspect selection' })).toBeNull();
    clearDraft(sessionId);
    selection = selectText(answer);
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'chat.sideChat.title' })); });
    expect(onAskInSideChat).toHaveBeenCalledExactlyOnceWith(reply);
    expect(selection.isCollapsed).toBe(true);
    expect(screen.queryByRole('button', { name: 'Annotate selection' })).toBeNull();
  });
});

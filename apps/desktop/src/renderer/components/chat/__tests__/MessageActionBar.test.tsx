// @vitest-environment jsdom
import { EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES } from "@/cindy-brain/PluginUiContributions";

import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { StrictMode, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type InstalledGhost } from '../../../../shared/ghost';
import { pluginUiInterestKey, type PluginUiStateChange } from '../../../../shared/pluginUi';

const installed = vi.hoisted(() => ({ ghosts: [] as InstalledGhost[] }));
vi.mock('@/cindy-brain/useInstalledGhosts', () => ({ useInstalledGhosts: () => installed.ghosts }));

vi.mock('react-i18next', async importOriginal => {
  const { default: en } = await import('@/i18n/locales/en/common.json');
  const voice: Record<string, unknown> = en.bots.voiceMode;
  return {
    ...(await importOriginal<typeof import('react-i18next')>()),
    useTranslation: () => ({ t: (key: string, options?: { cost?: string }) => {
      if (key === 'chat.messageActionBar.turnCostEstimatedValue') return en.chat.messageActionBar.turnCostEstimatedValue.replace('{{cost}}', options?.cost ?? '');
      if (key === 'chat.messageActionBar.videoSettlementCharged') return `Video charge ${options?.cost}`;
      const value = key.startsWith('bots.voiceMode.') ? voice[key.slice('bots.voiceMode.'.length)] : null;
      return typeof value === 'string' ? value : key;
    } }),
  };
});

vi.mock('@/components/ui/tooltip', async (importOriginal) => {
  const { createContext, useContext } = await import('react');
  const OpenContext = createContext<boolean | undefined>(undefined);
  return {
    ...(await importOriginal<typeof import('@/components/ui/tooltip')>()),
    Tooltip: {
      Root: ({ children, open }: { children: ReactNode; open?: boolean }) => (
        <OpenContext.Provider value={open}>{children}</OpenContext.Provider>
      ),
      Trigger: ({ children }: { children: ReactNode }) => <>{children}</>,
      Content: function Content({ children }: { children: ReactNode }) {
        const open = useContext(OpenContext);
        if (open === undefined) return <>{children}</>;
        return open ? <div role="tooltip">{children}</div> : null;
      },
    },
  };
});

vi.mock('@/lib/toast', () => ({
  toast: { success: vi.fn(), warning: vi.fn(), error: vi.fn() },
}));

import { MessageActionBar } from '../MessageActionBar';
import * as usageTooltip from '@/lib/turnUsageTooltip';
import { PluginUiProvider, usePluginUiMessageCandidates } from '@/cindy-brain/PluginUiContributions';
import { GroupReactionFixture } from '@/features/bots/__tests__/GroupReactionFixture';
import { BotGroupTimelineItem } from '@/features/bots/BotGroupTimelineItem';
import type { GhostMcpApps } from '@cindy/plugin-protocol';
import { MessageReadAloudContext, type MessageReadAloud } from '../MessageReadAloudContext';

describe('plugin entries in the message More menu', () => {
  let receive: ((update: { epoch: string; updates: PluginUiStateChange[] }) => void) | undefined;
  const invoke = vi.fn(async (_session: unknown, _input: Record<string, unknown>) => ({ updates: [] }));
  const stop = vi.fn();
  const listen = vi.fn((listener: NonNullable<typeof receive>) => {
    receive = listener;
    return () => { receive = undefined; stop(); };
  });
  const ghost = (role: 'user' | 'assistant' = 'assistant'): InstalledGhost => {
    const value: InstalledGhost = { enabled: true, dir: '/fixture', uiCapabilityApproved: true,
      approval: { state: 'approved', revision: 'one' }, manifest: { schemaVersion: 3, id: 'planner', name: 'Planner',
        kind: 'chip', entry: 'main.js', version: '1', tools: [{ name: 'help', description: 'Help' }], mcpApps: {
          ui: { resources: [], tools: { help: { visibility: ['app'] } } },
          host: { contributions: [{ id: 'message-menu', title: 'Analyze message', position: 'message.menu',
            tool: 'help', match: { roles: [role] } }] },
        } } };

    return value;
  };
  const Bar = ({ group = false }: { group?: boolean }) => {
    const pluginUi = usePluginUiMessageCandidates(group ? undefined : 'task-a');
    return group ? <GroupReactionFixture pluginUi={pluginUi} shareScope="group:fixture" message={{ id: 'group-message', content: 'body' } as import('../../../../shared/botGroupChat').BotGroupMessageView} onChanged={vi.fn()} />
      : <MessageActionBar pluginUi={pluginUi} copyText="body" align="left" sessionId="task-a" clientId="message-a" />;
  };
  const renderBar = () => render(<PluginUiProvider><Bar /></PluginUiProvider>);
  const openMenu = () => fireEvent.pointerDown(screen.getByRole('button', { name: 'chat.messageActionBar.moreActions' }), { button: 0, ctrlKey: false });

  beforeEach(() => {
    installed.ghosts = [];
    receive = undefined;
    invoke.mockReset(); invoke.mockResolvedValue({ updates: [] });
    listen.mockClear(); stop.mockClear();
    window.electronAPI = { maker: { mcpApps: invoke, onPluginUiState: listen } } as unknown as typeof window.electronAPI;
  });

  it('keeps group message menus and actions available without a task session', async () => {
    const value = ghost();
    (value.manifest.mcpApps as GhostMcpApps).host!.contributions!.push({ id: 'message-action', title: 'Group action', position: 'message.actions', tool: 'help' });

    installed.ghosts = [value];
    render(<PluginUiProvider><Bar group /></PluginUiProvider>);
    expect(screen.getByRole('button', { name: 'Group action' })).toBeTruthy();
    openMenu();
    const item = await screen.findByRole('menuitem', { name: /Analyze message/ });
    fireEvent.click(item);
    await waitFor(() => expect(invoke).toHaveBeenCalledWith(null, expect.objectContaining({ op: 'plugin-action', instanceId: 'planner', id: 'message-menu' })));
  });

  it('shows user-scoped plugin entries on a left-aligned self thread row', async () => {
    const value = ghost('user');
    (value.manifest.mcpApps as GhostMcpApps).host!.contributions!.push(
      { id: 'user-action', title: 'User action', position: 'message.actions', tool: 'help', match: { roles: ['user'] } },
      { id: 'assistant-action', title: 'Assistant action', position: 'message.actions', tool: 'help', match: { roles: ['assistant'] } },
    );
    installed.ghosts = [value];
    const ThreadRow = () => <BotGroupTimelineItem pluginUi={usePluginUiMessageCandidates()} presentation="thread"
      message={{ id: 'reply', kind: 'message', sequence: 2, content: '', authorKind: 'user', authorBotId: null,
        authorName: 'You', isSelf: true, noticeCode: null, planId: null, files: [], attachments: [],
        mentions: { all: false, botIds: [] }, createdAt: 0 }}
      authorName="You" members={[]} mentionLabels={[]} locale="en" continued={false}
      shareScope="group:fixture" sharing={false} onChanged={vi.fn()} />;
    render(<PluginUiProvider><ThreadRow /></PluginUiProvider>);
    expect(screen.getByRole('button', { name: 'User action' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Assistant action' })).toBeNull();
    openMenu();
    expect(await screen.findByRole('menuitem', { name: /Analyze message/ })).toBeTruthy();
  });

  it.each([[true, 0], [false, 1]])('separates plugin entries from the companion topic only when More lists it (inline: %s)', async (inline, separators) => {
    installed.ghosts = [ghost()];
    const Companion = () => <MessageActionBar pluginUi={usePluginUiMessageCandidates('task-a')} copyText="body" align="left"
      sessionId="task-a" clientId="message-a" simplifiedBotConversation companionFooter
      replyAction={{ inline, label: 'Start topic', onClick: vi.fn() }} />;
    render(<PluginUiProvider><Companion /></PluginUiProvider>);
    openMenu();
    expect(await screen.findByRole('menuitem', { name: /Analyze message/ })).toBeTruthy();
    expect(screen.queryAllByRole('menuitem', { name: 'Start topic' })).toHaveLength(separators);
    expect(screen.queryAllByRole('separator')).toHaveLength(separators);
  });

  it.each(['none', 'disabled', 'unapproved', 'other-role'])('adds no menu or subscription for %s consumers', mode => {
    const value = ghost(mode === 'other-role' ? 'user' : 'assistant');
    if (mode === 'disabled') value.enabled = false;
    if (mode === 'unapproved') value.approval = { state: 'invalid' };
    installed.ghosts = mode === 'none' ? [] : [value];
    renderBar();
    expect(screen.queryByRole('button', { name: 'chat.messageActionBar.moreActions' })).toBeNull();
    expect(invoke).not.toHaveBeenCalled(); expect(listen).not.toHaveBeenCalled();
  });

  it('opens an approved plugin-only menu and runs its original action once while preserving the pending guard', async () => {
    installed.ghosts = [ghost()];
    let finish!: (value: { updates: never[] }) => void;
    const pending = new Promise<{ updates: never[] }>(resolve => { finish = resolve; });
    invoke.mockImplementation(async (_session, input) => input.op === 'plugin-action' ? pending : { updates: [] });
    renderBar();
    const trigger = screen.getByRole('button', { name: 'chat.messageActionBar.moreActions' });
    expect(invoke).not.toHaveBeenCalled(); expect(listen).not.toHaveBeenCalled();
    openMenu();
    const item = screen.getByRole('menuitem', { name: /Analyze message/ });
    await waitFor(() => expect(listen).toHaveBeenCalledTimes(1));
    fireEvent.click(item);
    await waitFor(() => expect(invoke.mock.calls.filter(([, input]) => input.op === 'plugin-action')).toHaveLength(1));
    expect(invoke).toHaveBeenCalledWith('task-a', { op: 'plugin-action', instanceId: 'planner', id: 'message-menu', value: undefined });
    expect(trigger.hasAttribute('disabled')).toBe(true);
    fireEvent.click(trigger);
    expect(invoke.mock.calls.filter(([, input]) => input.op === 'plugin-action')).toHaveLength(1);
    await act(async () => { finish({ updates: [] }); });
    await waitFor(() => expect(trigger.hasAttribute('disabled')).toBe(false));
    await waitFor(() => expect(stop).toHaveBeenCalledTimes(1));
    expect(invoke.mock.calls.filter(([, input]) => input.op === 'native-interest').at(-1)?.[1].entries).toEqual([]);
  });

  it('consumes state only while open and honors the original contribution disabled state', async () => {
    installed.ghosts = [ghost()];
    renderBar(); openMenu();
    await waitFor(() => expect(invoke.mock.calls.some(([, input]) => input.op === 'native-interest')).toBe(true));
    const subscription = invoke.mock.calls.find(([, input]) => input.op === 'native-interest')![1];
    act(() => receive?.({ epoch: String(subscription.epoch), updates: [{
      key: pluginUiInterestKey({ instanceId: 'planner', id: 'message-menu', sessionId: 'task-a', clientId: 'message-a' }),
      revision: 1, state: { title: 'Unavailable', disabled: true },
    }] }));
    const item = screen.getByRole('menuitem', { name: /Unavailable/ });
    expect(item.getAttribute('aria-disabled')).toBe('true');
    fireEvent.click(item);
    expect(invoke.mock.calls.some(([, input]) => input.op === 'plugin-action')).toBe(false);
    fireEvent.keyDown(item, { key: 'Escape' });
    await waitFor(() => expect(stop).toHaveBeenCalledTimes(1));
  });
});

describe('message read-aloud', () => {
  const identity = { sessionId: 'companion-task', messageId: 'reply', text: 'Saved reply' };
  const capability = (patch: Partial<MessageReadAloud> = {}): MessageReadAloud => ({
    sessionId: identity.sessionId, available: true, disabled: false,
    messageId: null, phase: 'idle', canRead: () => true, toggle: vi.fn(), ...patch,
  });
  const bar = (value: MessageReadAloud | null, companion = true, eligible = true, compact = false) => (
    <MessageReadAloudContext.Provider value={value}>
      <MessageActionBar pluginUi={EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES} copyText={'Saved reply\n{"goal_status":"complete","reason":"ok"}'} align="left" 
        simplifiedBotConversation={companion}
        compact={compact}
        readAloudMessage={eligible ? identity : undefined} />
    </MessageReadAloudContext.Provider>
  );

  it.each([false, true])('shows an accessible action only for eligible configured replies (compact=%s)', (compact) => {
    const value = capability();
    const { rerender } = render(bar(value, true, true, compact));
    fireEvent.click(screen.getByRole('button', { name: 'Read aloud' }));
    expect(value.toggle).toHaveBeenCalledWith('reply', 'Saved reply');
    for (const unavailable of [null, capability({ available: false }), capability({ sessionId: 'other' }), capability({ canRead: () => false })]) {
      rerender(bar(unavailable, true, true, compact));
      expect(screen.queryByRole('button', { name: 'Read aloud' })).toBeNull();
    }
    rerender(bar(value, false, true, compact));
    fireEvent.click(screen.getByRole('button', { name: 'Read aloud' }));
    expect(value.toggle).toHaveBeenCalledTimes(2);
    rerender(bar(value, true, false, compact));
    expect(screen.queryByRole('button', { name: 'Read aloud' })).toBeNull();
  });

  it.each([
    { phase: 'preparing', compact: false }, { phase: 'playing', compact: false },
    { phase: 'preparing', compact: true }, { phase: 'playing', compact: true },
  ] as const)('keeps the $phase action cancellable (compact=$compact)', ({ phase, compact }) => {
    const value = capability({ messageId: 'reply', phase });
    render(bar(value, true, true, compact));
    const stop = screen.getByRole('button', { name: 'Stop reading' });
    expect(stop.getAttribute('aria-pressed')).toBe('true');
    expect(stop.getAttribute('aria-busy')).toBe(String(phase === 'preparing'));
    fireEvent.click(stop);
    expect(value.toggle).toHaveBeenCalledOnce();
  });

  it.each([false, true])('disables concurrent message playback during continuous voice mode (compact=%s)', (compact) => {
    const value = capability({ disabled: true });
    render(bar(value, true, true, compact));
    const button = screen.getByRole('button', { name: 'Read aloud' });
    expect(button.hasAttribute('disabled')).toBe(true);
    fireEvent.click(button);
    expect(value.toggle).not.toHaveBeenCalled();
  });
});

describe('message copy feedback', () => {
  let pending: Array<{ resolve: () => void; reject: (error: Error) => void }> = [];
  let clipboard: PropertyDescriptor | undefined;
  const writeText = vi.fn<(text: string) => Promise<void>>(() => new Promise<void>((resolve, reject) => { pending.push({ resolve, reject }); }));
  const copyButton = () => screen.getByRole('button', { name: 'chat.messageActionBar.copy' });
  const copiedShown = () => copyButton().querySelector('.lucide-check') !== null;
  const settle = async (outcome: 'resolve' | 'reject') => {
    const write = pending.shift()!;
    await act(async () => {
      if (outcome === 'resolve') write.resolve();
      else write.reject(new Error('clipboard denied'));
    });
  };
  const renderBar = (strict: boolean) => {
    const bar = <MessageActionBar pluginUi={EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES} copyText="reply body" align="left" />;
    const view = render(strict ? <StrictMode>{bar}</StrictMode> : bar);
    expect(vi.getTimerCount()).toBe(0);
    return view;
  };

  beforeEach(() => {
    vi.useFakeTimers();
    pending = [];
    writeText.mockClear();
    clipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
  });

  afterEach(() => {
    vi.useRealTimers();
    if (clipboard) Object.defineProperty(navigator, 'clipboard', clipboard);
    else Reflect.deleteProperty(navigator, 'clipboard');
  });

  it.each([false, true])('shows copied for exactly two seconds while mounted (strict=%s)', async (strict) => {
    const view = renderBar(strict);
    fireEvent.click(copyButton());
    expect(writeText).toHaveBeenCalledWith('reply body');
    expect(copiedShown()).toBe(false);
    await settle('resolve');
    expect(copiedShown()).toBe(true);
    act(() => { vi.advanceTimersByTime(1999); });
    expect(copiedShown()).toBe(true);
    act(() => { vi.advanceTimersByTime(1); });
    expect(copiedShown()).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
    view.unmount();
  });

  it('restarts the two-second reset when copied again', async () => {
    const view = renderBar(false);
    fireEvent.click(copyButton());
    await settle('resolve');
    act(() => { vi.advanceTimersByTime(1500); });
    fireEvent.click(copyButton());
    await settle('resolve');
    expect(writeText).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(1);
    act(() => { vi.advanceTimersByTime(1999); });
    expect(copiedShown()).toBe(true);
    act(() => { vi.advanceTimersByTime(1); });
    expect(copiedShown()).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
    view.unmount();
  });

  it('keeps the copy icon and schedules nothing when the clipboard write fails', async () => {
    const view = renderBar(false);
    fireEvent.click(copyButton());
    await settle('reject');
    expect(copiedShown()).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
    view.unmount();
  });

  it.each([false, true])('cancels the pending reset when unmounted after copying (strict=%s)', async (strict) => {
    const view = renderBar(strict);
    fireEvent.click(copyButton());
    await settle('resolve');
    expect(copiedShown()).toBe(true);
    expect(vi.getTimerCount()).toBe(1);
    view.unmount();
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([false, true])('schedules no reset when the clipboard write finishes after unmount (strict=%s)', async (strict) => {
    const view = renderBar(strict);
    fireEvent.click(copyButton());
    view.unmount();
    await settle('resolve');
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('MessageActionBar', () => {
  const writeText = vi.fn(async () => undefined);

  beforeEach(() => {
    vi.clearAllMocks();
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    });
  });

  it('keeps companion quote and copy visible and opens a topic from More with a persistent focus target', async () => {
    const onAddToChat = vi.fn();
    let opener: Element | null = null;
    const openTopic = vi.fn(() => { opener = document.activeElement; });
    render(<MessageActionBar pluginUi={EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES} copyText="private reply" align="left" 
      simplifiedBotConversation companionFooter onAddToChat={onAddToChat}
      replyAction={{ label: 'Open topic', count: 3, onClick: openTopic }} />);
    fireEvent.click(screen.getByRole('button', { name: 'chat.messageActionBar.reply' }));
    expect(onAddToChat).toHaveBeenCalledOnce();
    expect(openTopic).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'chat.messageActionBar.copy' }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith('private reply'));
    expect(screen.queryByRole('button', { name: 'Open topic' })).toBeNull();
    const more = screen.getByRole('button', { name: 'chat.messageActionBar.moreActions' });
    fireEvent.pointerDown(more, { button: 0, ctrlKey: false });
    fireEvent.click(screen.getByRole('menuitem', { name: 'Open topic' }));
    await waitFor(() => expect(openTopic).toHaveBeenCalledOnce());
    expect(opener).toBe(more);
    expect(screen.queryByRole('menu')).toBeNull();
  });

  it('keeps fork beside copy and groups the remaining actions under ellipsis', async () => {
    const onFork = vi.fn(async () => undefined);
    const onAddToChat = vi.fn();
    const onRewind = vi.fn();
    const onDelete = vi.fn(async () => undefined);
    const deepLink = 'cindy://session/session-a?message=message-a';

    render(
      <MessageActionBar pluginUi={EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES}
        copyText="message body"
        copyLinkText={deepLink}
        align="right"
       
        onFork={onFork}
        onAddToChat={onAddToChat}
        onRewind={onRewind}
        onDelete={onDelete}
      />,
    );

    const trigger = screen.getByRole('button', {
      name: 'chat.messageActionBar.moreActions',
    });
    expect(trigger).toBeTruthy();
    expect(screen.getByRole('button', {
      name: 'chat.messageActionBar.fork',
    })).toBeTruthy();
    expect(screen.queryByRole('button', {
      name: 'chat.messageActionBar.rewind',
    })).toBeNull();
    expect(screen.queryByRole('menuitem', {
      name: 'chat.messageActionBar.fork',
    })).toBeNull();

    expect(screen.getByRole('button', {
      name: 'chat.messageActionBar.fork',
    }).querySelector('.lucide-split')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'chat.messageActionBar.fork' }));
    await waitFor(() => expect(onFork).toHaveBeenCalledTimes(1));

    fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false });
    expect(screen.getByRole('menuitem', {
      name: 'chat.quote.addToChat',
    }).querySelector('.lucide-message-square-plus')).toBeTruthy();
    expect(screen.getByRole('menuitem', {
      name: 'chat.messageActionBar.copyLink',
    }).querySelector('.lucide-link2')).toBeTruthy();
    expect(screen.getByRole('menuitem', {
      name: 'chat.messageActionBar.rewind',
    }).querySelector('.lucide-undo2')).toBeTruthy();
    expect(screen.getByRole('menuitem', {
      name: 'chat.messageActionBar.delete',
    }).querySelector('.lucide-trash2')).toBeTruthy();

    fireEvent.click(
      screen.getByRole('menuitem', {
        name: 'chat.quote.addToChat',
      }),
    );
    expect(onAddToChat).toHaveBeenCalledTimes(1);

    fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false });
    fireEvent.click(
      screen.getByRole('menuitem', {
        name: 'chat.messageActionBar.copyLink',
      }),
    );
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(deepLink));

    fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false });
    fireEvent.click(
      screen.getByRole('menuitem', {
        name: 'chat.messageActionBar.rewind',
      }),
    );
    expect(onRewind).toHaveBeenCalledTimes(1);

    fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false });
    fireEvent.click(
      screen.getByRole('menuitem', {
        name: 'chat.messageActionBar.delete',
      }),
    );
    await waitFor(() => expect(onDelete).toHaveBeenCalledTimes(1));
  });

  it.each(['left', 'right'] as const)('preserves edit and rewind callbacks with %s alignment', (align) => {
    const onEdit = vi.fn();
    const onRewind = vi.fn();
    render(<MessageActionBar pluginUi={EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES} copyText="body" align={align} onEdit={onEdit} onRewind={onRewind} />);
    fireEvent.click(screen.getByRole('button', { name: 'chat.messageActionBar.edit' }));
    expect(onEdit).toHaveBeenCalledTimes(1);
    fireEvent.pointerDown(screen.getByRole('button', { name: 'chat.messageActionBar.moreActions' }), { button: 0, ctrlKey: false });
    fireEvent.click(screen.getByRole('menuitem', { name: 'chat.messageActionBar.rewind' }));
    expect(onRewind).toHaveBeenCalledTimes(1);
  });

  it('disables editing with the queued-turn explanation', () => {
    const onEdit = vi.fn();
    render(<MessageActionBar pluginUi={EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES} copyText="body"
      align="right" onEdit={onEdit} editDisabledReason="Rewind the full turn first" />);
    const edit = screen.getByRole('button', { name: 'chat.messageActionBar.edit' }) as HTMLButtonElement;
    expect(edit.disabled).toBe(true);
    expect(edit.getAttribute('aria-description')).toBe('Rewind the full turn first');
    expect(edit.closest('[title]')).toBeNull();
    fireEvent.click(edit);
    expect(onEdit).not.toHaveBeenCalled();
  });

  it('moves edit into the More menu while the task is running', () => {
    const onEdit = vi.fn();
    render(<MessageActionBar pluginUi={EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES} copyText="body" align="right" onEdit={onEdit} editInMenu />);
    expect(screen.queryByRole('button', { name: 'chat.messageActionBar.edit' })).toBeNull();
    fireEvent.pointerDown(screen.getByRole('button', { name: 'chat.messageActionBar.moreActions' }), { button: 0, ctrlKey: false });
    fireEvent.click(screen.getByRole('menuitem', { name: 'chat.messageActionBar.edit' }));
    expect(onEdit).toHaveBeenCalledTimes(1);
  });

  it.each(['left', 'right'] as const)('does not invent user actions without callbacks with %s alignment', (align) => {
    render(<MessageActionBar pluginUi={EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES} copyText="body" align={align} />);
    expect(screen.queryByRole('button', { name: 'chat.messageActionBar.edit' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'chat.messageActionBar.moreActions' })).toBeNull();
  });

  it('refreshes the visible teammate timestamp on window focus without hover', () => {
    vi.useFakeTimers();
    const createdAt = '2026-07-22T10:00:00Z';
    vi.setSystemTime(new Date(createdAt));
    const view = render(<MessageActionBar pluginUi={EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES}
      copyText="message body" align="left"  simplifiedBotConversation createdAt={createdAt} />);
    try {
      expect(view.container.querySelector('time')?.textContent).toBe('just now');
      vi.setSystemTime(new Date('2026-07-22T10:23:00Z'));
      act(() => window.dispatchEvent(new Event('focus')));
      expect(view.container.querySelector('time')?.textContent).toBe('23 minutes ago');
    } finally {
      view.unmount();
      vi.useRealTimers();
    }
  });

  it('refreshes the relative timestamp when pointer hover reveals the bar', () => {
    vi.useFakeTimers();
    const createdAt = '2026-07-22T10:00:00Z';
    vi.setSystemTime(new Date(createdAt));
    const view = render(
      <div className="group/message">
        <MessageActionBar pluginUi={EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES} copyText="message body" align="left" createdAt={createdAt} />
      </div>,
    );
    try {
      expect(view.container.querySelector('time')?.textContent).toBe('just now');
      vi.setSystemTime(new Date('2026-07-22T10:23:00Z'));
      expect(view.container.querySelector('time')?.textContent).toBe('just now');
      act(() => { fireEvent.pointerEnter(view.container.firstElementChild!); });
      expect(view.container.querySelector('time')?.textContent).toBe('23 minutes ago');
      act(() => { vi.advanceTimersByTime(120_000); });
      expect(view.container.querySelector('time')?.textContent).toBe('25 minutes ago');
    } finally {
      view.unmount();
      vi.useRealTimers();
    }
  });

  it('keeps teammate actions visible, exposes Reply, shows usage, and hides fork', async () => {
    const onFork = vi.fn(async () => undefined);
    const onAddToChat = vi.fn();
    const onDelete = vi.fn(async () => undefined);
    const deepLink = 'cindy://session/session-a?message=message-a';

    const { container } = render(
      <MessageActionBar pluginUi={EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES}
        copyText="message body"
        copyLinkText={deepLink}
        align="left"
        
        simplifiedBotConversation
        onFork={onFork}
        onAddToChat={onAddToChat}
        onDelete={onDelete}
        turnMoney={{ amount: 1.5, currency: 'CNY', approximate: false, kind: 'actual-cost' }}
        turnUsageDetails={{
          inputTokens: 10,
          outputTokens: 5,
          cacheReadTokens: 0,
          cacheCreateTokens: 0,
          totalTokens: 15,
          cacheHitRate: 0,
        }}
      />,
    );

    const actionBar = container.firstElementChild;
    expect(actionBar?.classList.contains('opacity-100')).toBe(true);
    expect(actionBar?.classList.contains('pointer-events-none')).toBe(false);
    expect(screen.queryByRole('button', { name: 'chat.messageActionBar.fork' })).toBeNull();
    expect(screen.getByText('¥1.50')).toBeTruthy();
    expect(screen.queryByText('chat.messageActionBar.turnTokens')).toBeNull();

    const reply = screen.getByRole('button', { name: 'chat.messageActionBar.reply' });
    expect(reply.querySelector('.lucide-chat-reply')).toBeTruthy();
    fireEvent.click(reply);
    expect(onAddToChat).toHaveBeenCalledTimes(1);

    const trigger = screen.getByRole('button', {
      name: 'chat.messageActionBar.moreActions',
    });
    fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false });
    expect(screen.queryByRole('menuitem', { name: 'chat.quote.addToChat' })).toBeNull();
    expect(screen.getByRole('menuitem', {
      name: 'chat.messageActionBar.copyLink',
    })).toBeTruthy();
    expect(screen.getByRole('menuitem', {
      name: 'chat.messageActionBar.delete',
    })).toBeTruthy();
  });

  it('does not restore pointer focus to the ellipsis trigger after close', async () => {
    render(
      <MessageActionBar pluginUi={EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES}
        copyText="message body"
        align="left"
       
        onAddToChat={vi.fn()}
      />,
    );

    const trigger = screen.getByRole('button', {
      name: 'chat.messageActionBar.moreActions',
    });
    fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false });
    fireEvent.click(
      screen.getByRole('menuitem', {
        name: 'chat.quote.addToChat',
      }),
    );

    await waitFor(() => expect(document.activeElement).not.toBe(trigger));
  });

  it('keeps the ellipsis icon static while the direct fork action is running', async () => {
    let resolveFork!: () => void;
    const onFork = vi.fn(
      () => new Promise<void>((resolve) => {
        resolveFork = resolve;
      }),
    );
    const onEdit = vi.fn();

    render(
      <MessageActionBar pluginUi={EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES}
        copyText="message body"
        align="right"
       
        onFork={onFork}
        onAddToChat={vi.fn()}
        onEdit={onEdit}
      />,
    );

    const forkButton = screen.getByRole('button', {
      name: 'chat.messageActionBar.fork',
    });
    const moreButton = screen.getByRole('button', {
      name: 'chat.messageActionBar.moreActions',
    });
    const editButton = screen.getByRole('button', {
      name: 'chat.messageActionBar.edit',
    });

    fireEvent.click(forkButton);
    await waitFor(() => expect(forkButton.querySelector('.animate-spinner')).toBeTruthy());
    expect(moreButton.querySelector('.lucide-ellipsis')).toBeTruthy();
    expect(moreButton.querySelector('.lucide-loader-circle')).toBeNull();
    expect((moreButton as HTMLButtonElement).disabled).toBe(false);
    expect((editButton as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(editButton);
    expect(onEdit).not.toHaveBeenCalled();

    resolveFork();
    await waitFor(() => {
      expect(forkButton.querySelector('.animate-spinner')).toBeNull();
      expect((editButton as HTMLButtonElement).disabled).toBe(false);
    });
  });

  it('keeps the busy fork bar visible without a tooltip covering recovery dialogs', async () => {
    let confirmFork!: () => void;
    let resolveFork!: () => void;
    const onFork = vi.fn(async (options?: { onConfirmed?: () => void }) => {
      await new Promise<void>((resolve) => {
        confirmFork = resolve;
      });
      options?.onConfirmed?.();
      await new Promise<void>((resolve) => {
        resolveFork = resolve;
      });
    });
    const bar = () => (
      <MessageActionBar pluginUi={EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES} copyText="message body" align="left"  onFork={onFork} />
    );

    const { container, rerender } = render(bar());
    expect(screen.queryByRole('tooltip')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'chat.messageActionBar.fork' }));
    expect(screen.queryByRole('tooltip')).toBeNull();
    await act(async () => {
      confirmFork();
    });
    expect(screen.queryByRole('tooltip')).toBeNull();

    vi.useFakeTimers();
    try {
      rerender(bar());
      act(() => {
        vi.advanceTimersByTime(1000);
      });
      expect(screen.queryByRole('tooltip')).toBeNull();
      expect((container.firstElementChild as HTMLElement).classList.contains('opacity-100')).toBe(true);
    } finally {
      vi.useRealTimers();
    }

    await act(async () => {
      resolveFork();
    });
    expect(screen.queryByRole('tooltip')).toBeNull();
    expect((container.firstElementChild as HTMLElement).classList.contains('opacity-0')).toBe(true);
  });

  it('restores focus to the ellipsis trigger for keyboard users', async () => {
    render(
      <MessageActionBar pluginUi={EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES}
        copyText="message body"
        align="left"
       
        onAddToChat={vi.fn()}
      />,
    );

    const trigger = screen.getByRole('button', {
      name: 'chat.messageActionBar.moreActions',
    });
    act(() => trigger.focus());
    fireEvent.keyDown(trigger, { key: 'ArrowDown' });
    const item = await screen.findByRole('menuitem', {
      name: 'chat.quote.addToChat',
    });
    fireEvent.keyDown(item, { key: 'Escape' });

    await waitFor(() => expect(document.activeElement).toBe(trigger));
  });

  it('shows a pending video settlement without inventing zero, then displays the exact final zero', () => {
    const details = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreateTokens: 0,
      totalTokens: 0, cacheHitRate: null };
    const props = { pluginUi: EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES, copyText: 'video result', align: 'left' as const };
    const { rerender } = render(<MessageActionBar {...props} turnUsageDetails={{ ...details,
      videoSettlements: [{ model: 'video-model', currency: 'CNY', state: 'pending' }] }} />);
    expect(screen.getByText('chat.messageActionBar.videoSettlementPending')).toBeTruthy();
    expect(screen.queryByText('Video charge ¥0')).toBeNull();
    rerender(<MessageActionBar {...props} turnUsageDetails={{ ...details,
      videoSettlements: [{ model: 'video-model', currency: 'CNY', state: 'complete', chargedAmount: '0' }] }} />);
    expect(screen.queryByText('chat.messageActionBar.videoSettlementPending')).toBeNull();
    expect(screen.getByText('Video charge ¥0')).toBeTruthy();
  });

  it.each([
    [null, 'Worth ¥0.26'],
    ['CNY', '¥1.00 + Worth ¥0.26'],
    ['USD', '$1.00 + Worth ¥0.26'],
  ] as const)('labels estimated media value separately with chat currency %s', (currency, label) => {
    const media = { amount: 0.26, currency: 'CNY', approximate: true, kind: 'value-estimate' } as const;
    const chat = currency && { amount: 1, currency, approximate: false, kind: 'actual-cost' } as const;
    render(<MessageActionBar pluginUi={EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES} copyText="image" align="left"
      userTurnMoney={chat ? currency === 'USD' ? chat : { ...chat, amount: 1.26, approximate: true } : media}
      userTurnCostIsEstimate={currency !== 'USD'}
      turnUsageDetails={{ inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreateTokens: 0,
        totalTokens: 0, cacheHitRate: null, additionalCosts: [media],
        userTurnConversationAmounts: chat ? [chat] : undefined,
        userTurnAmounts: currency === 'USD' && chat ? [media, chat] : undefined }} />);
    expect(screen.getByText(label)).toBeTruthy();
  });

  it('renders the user-turn total and aggregated details on separate lines', () => {
    render(
      <MessageActionBar pluginUi={EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES}
        copyText="message body"
        align="left"
       
        userTurnMoney={{
          amount: 2,
          currency: 'CNY',
          approximate: false,
          kind: 'actual-cost',
        }}
        turnMoney={{
          amount: 1,
          currency: 'CNY',
          approximate: false,
          kind: 'actual-cost',
        }}
        turnUsageDetails={{
          inputTokens: 10,
          outputTokens: 5,
          cacheReadTokens: 0,
          cacheCreateTokens: 0,
          totalTokens: 15,
          cacheHitRate: 0,
          models: ['claude-fable-5[1m]', 'claude-opus-5[1m]'],
          perModelCost: [
            {
              model: 'own-key',
              money: { amount: 3, currency: 'USD', approximate: false, kind: 'actual-cost' },
            },
            {
              model: 'claude-fable-5',
              money: { amount: 0.75, currency: 'CNY', approximate: false, kind: 'actual-cost' },
            },
            {
              model: 'claude-opus-5',
              money: { amount: 1.25, currency: 'CNY', approximate: false, kind: 'actual-cost' },
            },
          ],
        }}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: '¥2.00 + $3.00' }));
    const tooltip = screen.getByText(
      (_, element) =>
        element?.classList.contains('whitespace-pre-line') === true &&
        element.textContent?.includes('chat.messageActionBar.userTurnCostDetailsTitle') === true,
    );
    expect(tooltip.textContent).toBe(
      [
        'chat.messageActionBar.userTurnCostDetailsTitle',
        'usageDetails.costLine',
        'usageDetails.costBreakdownHeader',
        'usageDetails.modelCostLine',
        'usageDetails.modelCostLine',
        'usageDetails.modelCostLine',
        'usageDetails.tokenLine',
        'usageDetails.cacheLine',
      ].join('\n'),
    );
  });

  describe('token fallback when no money is available', () => {
    const details = {
      inputTokens: 12_400,
      outputTokens: 8_900,
      cacheReadTokens: 2_000_000,
      cacheCreateTokens: 86_400,
      totalTokens: 2_107_700,
      cacheHitRate: 0.95,
    };

    it.each([
      { compact: true },
      { compact: true, simplifiedBotConversation: true },
      { align: 'right' as const },
      { align: 'right' as const, simplifiedBotConversation: true, companionFooter: true },
    ])('skips hidden usage work and restores current usage when mode changes: %j', (mode) => {
      const build = vi.spyOn(usageTooltip, 'buildTurnUsageTooltipLines');
      try {
        const props = { pluginUi: EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES, copyText: 'body',
          align: 'left' as const, turnUsageDetails: details };
        const { rerender } = render(<MessageActionBar {...props} {...mode} />);
        expect(screen.queryByText('chat.messageActionBar.turnTokens')).toBeNull();
        expect(build).not.toHaveBeenCalled();
        rerender(<MessageActionBar {...props} />);
        expect(screen.getByText('chat.messageActionBar.turnTokens')).toBeTruthy();
        expect(build).toHaveBeenCalledWith(expect.objectContaining({ details }));
      } finally { build.mockRestore(); }
    });

    it('无金额 + 有轨迹 → 点击 token 数打开同一张轨迹图与 token 明细', () => {
      const trace = { durationMs: 9_000, requests: 3, speed: [[1000, 40], [8000, 50]] as Array<[number, number]>,
        marks: [[3000, 516, 1], [6000, 0, 1], [9000, 200, 1]] as Array<[number, number, number]>,
        reportedOutputTokens: 2_000 };
      render(
        <MessageActionBar pluginUi={EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES}
          copyText="message body"
          align="left"
         
          turnUsageDetails={{ ...details, trace }}
        />,
      );
      expect(screen.queryByTestId('turn-generation-trace')).toBeNull();
      fireEvent.click(screen.getByRole('button', { name: 'chat.messageActionBar.turnTokens' }));
      const panel = screen.getByRole('dialog');
      expect(within(panel).getByTestId('turn-generation-trace')).toBeTruthy();
      expect(panel.textContent).toContain('usageDetails.tokenLine');
      expect(within(panel).queryByTestId('usage-cost-details')).toBeNull();
    });

    it('无金额 + 有 token 明细 → 显示 token,tooltip 说明取不到报价', () => {
      render(
        <MessageActionBar pluginUi={EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES}
          copyText="message body"
          align="left"
         
          turnUsageDetails={details}
        />,
      );

      expect(screen.getByText('chat.messageActionBar.turnTokens')).toBeTruthy();
      const tooltip = screen.getByText(
        (_, element) =>
          element?.classList.contains('whitespace-pre-line') === true &&
          element.textContent?.includes('usageDetails.tokenLine') === true,
      );
      expect(tooltip.textContent).toBe(
        [
          'usageDetails.tokenLine',
          'usageDetails.cacheLine',
          'usageDetails.noBilledCost',
        ].join('\n'),
      );
      expect(tooltip.textContent).not.toContain('usageDetails.costLine');
    });

    it('有金额 → 仍显示金额,不出现 token 回退', () => {
      render(
        <MessageActionBar pluginUi={EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES}
          copyText="message body"
          align="left"
         
          turnMoney={{ amount: 1.5, currency: 'CNY', approximate: false, kind: 'actual-cost' }}
          turnUsageDetails={details}
        />,
      );

      expect(screen.queryByText('chat.messageActionBar.turnTokens')).toBeNull();
      expect(screen.getByText('¥1.50')).toBeTruthy();
    });

    it('金额为 0 → 视同无金额,走 token 回退(绝不显示 ¥0.00)', () => {
      render(
        <MessageActionBar pluginUi={EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES}
          copyText="message body"
          align="left"
         
          turnMoney={{ amount: 0, currency: 'CNY', approximate: false, kind: 'actual-cost' }}
          turnUsageDetails={details}
        />,
      );

      expect(screen.getByText('chat.messageActionBar.turnTokens')).toBeTruthy();
      expect(screen.queryByText('¥0.00')).toBeNull();
    });

    it('既无金额也无明细 → 那一格不渲染', () => {
      render(<MessageActionBar pluginUi={EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES} copyText="message body" align="left" />);
      expect(screen.queryByText('chat.messageActionBar.turnTokens')).toBeNull();
    });

    it('明细存在但 totalTokens 为 0 → 不渲染(没有可展示的事实)', () => {
      render(
        <MessageActionBar pluginUi={EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES}
          copyText="message body"
          align="left"
         
          turnUsageDetails={{
            inputTokens: 0,
            outputTokens: 0,
            cacheReadTokens: 0,
            cacheCreateTokens: 0,
            totalTokens: 0,
            cacheHitRate: null,
          }}
        />,
      );
      expect(screen.queryByText('chat.messageActionBar.turnTokens')).toBeNull();
    });

    it('user 侧(align=right)不出现 token 格', () => {
      render(
        <MessageActionBar pluginUi={EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES}
          copyText="message body"
          align="right"
         
          turnUsageDetails={details}
        />,
      );
      expect(screen.queryByText('chat.messageActionBar.turnTokens')).toBeNull();
    });
  });

  describe('companion one-to-one usage', () => {
    const details = {
      inputTokens: 12_400,
      outputTokens: 8_900,
      cacheReadTokens: 2_000_000,
      cacheCreateTokens: 86_400,
      totalTokens: 2_107_700,
      cacheHitRate: 0.95,
    };
    const renderCompanion = (props: Partial<Parameters<typeof MessageActionBar>[0]> = {}) => render(
      <MessageActionBar pluginUi={EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES}
        copyText="message body"
        align="left"
        simplifiedBotConversation
        companionFooter
        onFork={vi.fn(async () => undefined)}
        {...props}
      />,
    );

    it('有金额 → 显示金额，不出现 token 回退，且仍不显示 Fork', () => {
      renderCompanion({
        turnMoney: { amount: 1.5, currency: 'CNY', approximate: false, kind: 'actual-cost' },
        turnUsageDetails: details,
      });

      expect(screen.getByText('¥1.50')).toBeTruthy();
      expect(screen.queryByText('chat.messageActionBar.turnTokens')).toBeNull();
      expect(screen.queryByRole('button', { name: 'chat.messageActionBar.fork' })).toBeNull();
    });

    it('无金额但有 token 明细 → 显示 token 与明细', () => {
      renderCompanion({ turnUsageDetails: details });

      expect(screen.getByText('chat.messageActionBar.turnTokens')).toBeTruthy();
      const tooltip = screen.getByText(
        (_, element) =>
          element?.classList.contains('whitespace-pre-line') === true &&
          element.textContent?.includes('usageDetails.tokenLine') === true,
      );
      expect(tooltip.textContent).toBe(
        [
          'usageDetails.tokenLine',
          'usageDetails.cacheLine',
          'usageDetails.noBilledCost',
        ].join('\n'),
      );
    });

    it('金额为 0 → 视同无金额，走 token 回退（绝不显示 ¥0.00）', () => {
      renderCompanion({
        turnMoney: { amount: 0, currency: 'CNY', approximate: false, kind: 'actual-cost' },
        turnUsageDetails: details,
      });

      expect(screen.getByText('chat.messageActionBar.turnTokens')).toBeTruthy();
      expect(screen.queryByText('¥0.00')).toBeNull();
    });

    it('既无金额也无明细 → 不渲染消耗', () => {
      renderCompanion();

      expect(screen.queryByText('chat.messageActionBar.turnTokens')).toBeNull();
      expect(screen.queryByText(/^¥/)).toBeNull();
    });

    it('compact 伙伴群聊栏仍不显示消耗', () => {
      renderCompanion({
        compact: true,
        turnMoney: { amount: 1.5, currency: 'CNY', approximate: false, kind: 'actual-cost' },
        turnUsageDetails: details,
      });

      expect(screen.queryByText('¥1.50')).toBeNull();
      expect(screen.queryByText('chat.messageActionBar.turnTokens')).toBeNull();
    });
  });

  describe('ultra-narrow compact menu folding', () => {
    it('moves hidden secondary compact actions into the more menu only when display is none', async () => {
      const onQuote = vi.fn();
      const onReply = vi.fn();
      const { container } = render(
        <MessageActionBar
          pluginUi={EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES}
          copyText="message body"
          align="left"
          compact
          simplifiedBotConversation
          quoteAction={{ onClick: onQuote, label: 'Quote reply' }}
          replyAction={{ onClick: onReply, label: 'Start topic' }}
        />,
      );

      const secondary = container.querySelectorAll<HTMLElement>('[data-chat-toolbar-secondary]');
      expect(secondary.length).toBe(2);

      const moreTrigger = screen.getByRole('button', { name: 'chat.messageActionBar.moreActions' });
      fireEvent.pointerDown(moreTrigger, { button: 0, ctrlKey: false });
      fireEvent.click(moreTrigger);
      expect(screen.queryByRole('menuitem', { name: 'Quote reply' })).toBeNull();
      expect(screen.queryByRole('menuitem', { name: 'Start topic' })).toBeNull();
      fireEvent.keyDown(document.activeElement ?? moreTrigger, { key: 'Escape' });

      secondary.forEach((button) => { button.style.display = 'none'; });
      fireEvent.pointerDown(moreTrigger, { button: 0, ctrlKey: false });
      fireEvent.click(moreTrigger);
      const quoteItem = await screen.findByRole('menuitem', { name: 'Quote reply' });
      expect(screen.getByRole('menuitem', { name: 'Start topic' })).toBeTruthy();
      fireEvent.click(quoteItem);
      expect(onQuote).toHaveBeenCalledTimes(1);
    });
  });
});

it.each([
  ['left', 'Start topic'], ['left', 'Open topic'], ['right', 'Start topic'], ['right', 'Open topic'],
] as const)('offers a companion topic once on the %s as %s while keeping quote separate', (align, label) => {
  const open = vi.fn();
  const quote = vi.fn();
  render(<MessageActionBar pluginUi={EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES} copyText="reply" align={align}
    simplifiedBotConversation companionFooter onAddToChat={quote} onShareAsImage={vi.fn()} onDelete={vi.fn()}
    replyAction={{ inline: true, label, onClick: open }} />);
  fireEvent.pointerDown(screen.getByRole('button', { name: 'chat.messageActionBar.moreActions' }), { button: 0, ctrlKey: false });
  expect(screen.getAllByRole('menuitem').map(item => item.textContent)).toEqual(['chat.shareImage.entry', 'chat.messageActionBar.delete']);
  fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' });
  expect(screen.queryByRole('menu')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: label }));
  expect(open).toHaveBeenCalledOnce();
  expect(quote).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: 'chat.messageActionBar.reply' }));
  expect(quote).toHaveBeenCalledOnce();
});

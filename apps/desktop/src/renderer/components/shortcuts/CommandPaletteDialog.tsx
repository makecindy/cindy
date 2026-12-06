import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import {
  Archive,
  BellOff,
  CheckCircle2,
  Clock,
  Columns2,
  Copy,
  FileCode2,
  FileText,
  FolderOpen,
  Gauge,
  GitFork,
  Globe,
  Inbox,
  Keyboard,
  Link2,
  ListChecks,
  MessageSquare,
  PanelLeft,
  PanelRight,
  Pencil,
  Pin,
  Plus,
  Search,
  Settings,
  Sparkles,
  Tag,
  Terminal,
  Trash2,
  ExternalLink,
  Zap,
  type LucideIcon,
} from 'lucide-react';
import { useTranslation } from 'react-i18next';
import * as Dialog from '@radix-ui/react-dialog';
import { useLocation, useNavigate } from 'react-router-dom';

import {
  formatAppShortcutCombo,
  isAppShortcutAvailableOnPlatform,
  type AppShortcutId,
} from '../../../shared/appShortcuts';
import {
  getAppShortcutCombos,
  getAppShortcutLinuxX11,
  getAppShortcutPlatform,
  subscribeAppShortcuts,
} from '@/lib/appShortcutStore';
import { dispatchDesktopShortcutCommand } from '@/lib/desktopShortcutCommands';
import { dispatchInputDeviceAction } from '@/lib/inputDeviceActions';
import { useCCSessions } from '@/hooks/useCCSessions';
import { useRemoteProjectSessions } from '@/features/device-link/remoteProjectsStore';
import { isOrcaWorkerSession, resolveSessionRoute } from '@/lib/orcaSessionIdentity';
import { getSessionDisplayTitle } from '@/features/cc-agent/lib/sessionDisplayTitle';
import { makeGenericNewMakerRouteState } from '@/features/cc-agent/lib/genericNewMakerRouteState';
import { useTaskListMode } from '@/hooks/useTaskListMode';
import { WINDOW_NO_DRAG_STYLE } from '@/components/layout/windowDrag';
import { Button } from '@/components/ui/button';
import { Kbd } from '@/components/ui/kbd';
import { SearchInput } from '@/components/ui/search-input';
import { cn } from '@/lib/utils';

export type CommandPaletteMode = 'all' | 'commands';

export interface CommandPaletteDialogProps {
  open: boolean;
  mode: CommandPaletteMode;
  activeSessionId: string | null;
  onClose: () => void;
}

interface PaletteEntry {
  id: string;
  section: 'tasks' | 'commands';
  label: string;
  subtitle?: string;
  keywords?: string;
  icon: LucideIcon;
  shortcutId?: AppShortcutId;
  run: () => void;
}

function directoryLeaf(workingDir?: string | null): string {
  if (!workingDir) return '';
  const trimmed = workingDir.replace(/[\\/]+$/, '');
  const parts = trimmed.split(/[\\/]/);
  return parts[parts.length - 1] ?? '';
}

function matchesQuery(entry: PaletteEntry, terms: string[], shortcutText: string): boolean {
  if (terms.length === 0) return true;
  const haystack = `${entry.label} ${entry.subtitle ?? ''} ${entry.keywords ?? ''} ${shortcutText}`.toLowerCase();
  return terms.every((term) => haystack.includes(term));
}

export function CommandPaletteDialog({ open, ...props }: CommandPaletteDialogProps) {
  return open ? <CommandPaletteContent {...props} /> : null;
}

function CommandPaletteContent({
  mode,
  activeSessionId,
  onClose,
}: Omit<CommandPaletteDialogProps, 'open'>) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const location = useLocation();
  const { mode: taskListMode } = useTaskListMode();
  const { sessions: localSessions } = useCCSessions();
  const remoteSessions = useRemoteProjectSessions();

  const platform = getAppShortcutPlatform();
  const linuxX11 = getAppShortcutLinuxX11();
  const shortcutVersion = useSyncExternalStore(
    subscribeAppShortcuts,
    () =>
      JSON.stringify(
        (['command-palette', 'command-palette-commands', 'archive-or-complete-task'] as const).map(
          (id) => getAppShortcutCombos(id),
        ),
      ),
    () => '',
  );

  const [query, setQuery] = useState(mode === 'commands' ? '>' : '');
  const [activeIndex, setActiveIndex] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);

  const restoreFocusRef = useRef(true);

  const previousModeRef = useRef(mode);
  useEffect(() => {
    if (previousModeRef.current === mode) return;
    previousModeRef.current = mode;
    setQuery(mode === 'commands' ? '>' : '');
    inputRef.current?.focus();
  }, [mode]);

  const formatShortcut = useCallback(
    (id?: AppShortcutId): string => {
      if (!id || !isAppShortcutAvailableOnPlatform(id, platform, linuxX11)) return '';
      const combo = getAppShortcutCombos(id)[0];
      return combo ? formatAppShortcutCombo(combo, platform) : '';
    },
    // shortcutVersion triggers refresh when bindings change
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [linuxX11, platform, shortcutVersion],
  );

  const commandsOnly = mode === 'commands' || query.trimStart().startsWith('>');
  const normalizedQuery = (commandsOnly ? query.replace(/^\s*>\s*/, '') : query).trim().toLowerCase();
  const queryTerms = useMemo(
    () => (normalizedQuery ? normalizedQuery.split(/\s+/).filter(Boolean) : []),
    [normalizedQuery],
  );

  const commandEntries = useMemo<PaletteEntry[]>(() => {
    const hasTask = Boolean(activeSessionId);
    const pathname = location.pathname;
    const list: PaletteEntry[] = [
      {
        id: 'cmd:new-maker',
        section: 'commands',
        label: t('settings.shortcuts.items.new-maker.label'),
        subtitle: t('settings.shortcuts.items.new-maker.description'),
        keywords: 'new task session create',
        icon: Plus,
        shortcutId: 'new-maker',
        run: () => navigate('/cc-agent/new', { state: makeGenericNewMakerRouteState(pathname) }),
      },
      {
        id: 'cmd:toggle-inbox',
        section: 'commands',
        label: t('settings.shortcuts.items.toggle-inbox.label'),
        subtitle: t('settings.shortcuts.items.toggle-inbox.description'),
        keywords: 'inbox task list',
        icon: Inbox,
        shortcutId: 'toggle-inbox',
        run: () => {
          dispatchDesktopShortcutCommand({ type: 'toggle-inbox' });
        },
      },
      {
        id: 'cmd:search-tasks',
        section: 'commands',
        label: t('settings.shortcuts.items.search-tasks.label'),
        subtitle: t('settings.shortcuts.items.search-tasks.description'),
        keywords: 'search filter tasks sidebar',
        icon: Search,
        shortcutId: 'search-tasks',
        run: () => {
          dispatchDesktopShortcutCommand({ type: 'search-tasks' });
        },
      },
      {
        id: 'cmd:session-next-attention',
        section: 'commands',
        label: t('settings.shortcuts.items.session-next-attention.label'),
        subtitle: t('settings.shortcuts.items.session-next-attention.description'),
        keywords: 'unread attention waiting next',
        icon: Sparkles,
        shortcutId: 'session-next-attention',
        run: () => {
          dispatchDesktopShortcutCommand({ type: 'session-next-attention' });
        },
      },
      {
        id: 'cmd:toggle-sidebar',
        section: 'commands',
        label: t('settings.shortcuts.items.toggle-sidebar.label'),
        subtitle: t('settings.shortcuts.items.toggle-sidebar.description'),
        keywords: 'left sidebar panel toggle',
        icon: PanelLeft,
        shortcutId: 'toggle-sidebar',
        run: () => dispatchInputDeviceAction({ type: 'command', commandId: 'toggleSidebar' }),
      },
      {
        id: 'cmd:toggle-right-sidebar',
        section: 'commands',
        label: t('settings.shortcuts.items.toggle-right-sidebar.label'),
        subtitle: t('settings.shortcuts.items.toggle-right-sidebar.description'),
        keywords: 'right sidebar panel tools toggle',
        icon: PanelRight,
        shortcutId: 'toggle-right-sidebar',
        run: () => dispatchInputDeviceAction({ type: 'command', commandId: 'toggleRightSidebar' }),
      },
      ...(hasTask
        ? [
            {
              id: 'cmd:archive-or-complete-task',
              section: 'commands' as const,
              label:
                taskListMode === 'inbox'
                  ? t('shortcuts.palette.completeTask')
                  : t('shortcuts.palette.archiveTask'),
              subtitle: t('settings.shortcuts.items.archive-or-complete-task.description'),
              keywords: 'archive complete done inbox',
              icon: taskListMode === 'inbox' ? CheckCircle2 : Archive,
              shortcutId: 'archive-or-complete-task' as const,
              run: () => {
                dispatchDesktopShortcutCommand({ type: 'archive-or-complete-task' });
              },
            },
            {
              id: 'cmd:snooze-task',
              section: 'commands' as const,
              label: t('settings.shortcuts.items.snooze-task.label'),
              subtitle: t('settings.shortcuts.items.snooze-task.description'),
              keywords: 'snooze later remind',
              icon: Clock,
              shortcutId: 'snooze-task' as const,
              run: () => {
                dispatchDesktopShortcutCommand({ type: 'snooze-task' });
              },
            },
            {
              id: 'cmd:edit-task-tags',
              section: 'commands' as const,
              label: t('settings.shortcuts.items.edit-task-tags.label'),
              subtitle: t('settings.shortcuts.items.edit-task-tags.description'),
              keywords: 'tag label',
              icon: Tag,
              shortcutId: 'edit-task-tags' as const,
              run: () => {
                dispatchDesktopShortcutCommand({ type: 'edit-task-tags' });
              },
            },
            {
              id: 'cmd:rename-task',
              section: 'commands' as const,
              label: t('settings.shortcuts.items.rename-task.label'),
              subtitle: t('settings.shortcuts.items.rename-task.description'),
              keywords: 'rename title edit',
              icon: Pencil,
              shortcutId: 'rename-task' as const,
              run: () => {
                dispatchDesktopShortcutCommand({ type: 'rename-task' });
              },
            },
            {
              id: 'cmd:toggle-task-pin',
              section: 'commands' as const,
              label: t('settings.shortcuts.items.toggle-task-pin.label'),
              subtitle: t('settings.shortcuts.items.toggle-task-pin.description'),
              keywords: 'pin unpin star',
              icon: Pin,
              shortcutId: 'toggle-task-pin' as const,
              run: () => dispatchInputDeviceAction({ type: 'command', commandId: 'toggleTaskPin' }),
            },
            {
              id: 'cmd:toggle-task-mute',
              section: 'commands' as const,
              label: t('settings.shortcuts.items.toggle-task-mute.label'),
              subtitle: t('settings.shortcuts.items.toggle-task-mute.description'),
              keywords: 'mute unmute notifications',
              icon: BellOff,
              shortcutId: 'toggle-task-mute' as const,
              run: () => {
                dispatchDesktopShortcutCommand({ type: 'toggle-task-mute' });
              },
            },
            {
              id: 'cmd:fork-task',
              section: 'commands' as const,
              label: t('settings.shortcuts.items.fork-task.label'),
              subtitle: t('settings.shortcuts.items.fork-task.description'),
              keywords: 'fork branch clone duplicate',
              icon: GitFork,
              shortcutId: 'fork-task' as const,
              run: () => dispatchInputDeviceAction({ type: 'command', commandId: 'forkTask' }),
            },
            {
              id: 'cmd:copy-session-link',
              section: 'commands' as const,
              label: t('settings.shortcuts.items.copy-session-link.label'),
              subtitle: t('settings.shortcuts.items.copy-session-link.description'),
              keywords: 'copy link url deeplink',
              icon: Link2,
              shortcutId: 'copy-session-link' as const,
              run: () => {
                dispatchDesktopShortcutCommand({ type: 'copy-session-link' });
              },
            },
            {
              id: 'cmd:copy-conversation-markdown',
              section: 'commands' as const,
              label: t('settings.shortcuts.items.copy-conversation-markdown.label'),
              subtitle: t('settings.shortcuts.items.copy-conversation-markdown.description'),
              keywords: 'copy markdown transcript export',
              icon: Copy,
              shortcutId: 'copy-conversation-markdown' as const,
              run: () =>
                dispatchInputDeviceAction({
                  type: 'command',
                  commandId: 'copyConversationMarkdown',
                }),
            },
            {
              id: 'cmd:open-task-new-window',
              section: 'commands' as const,
              label: t('settings.shortcuts.items.open-task-new-window.label'),
              subtitle: t('settings.shortcuts.items.open-task-new-window.description'),
              keywords: 'window popout detach',
              icon: ExternalLink,
              shortcutId: 'open-task-new-window' as const,
              run: () => {
                dispatchDesktopShortcutCommand({ type: 'open-task-new-window' });
              },
            },
            {
              id: 'cmd:open-terminal',
              section: 'commands' as const,
              label: t('settings.shortcuts.items.open-terminal.label'),
              subtitle: t('settings.shortcuts.items.open-terminal.description'),
              keywords: 'terminal shell cli',
              icon: Terminal,
              shortcutId: 'open-terminal' as const,
              run: () => dispatchInputDeviceAction({ type: 'command', commandId: 'toggleTerminal' }),
            },
            {
              id: 'cmd:toggle-review-tab',
              section: 'commands' as const,
              label: t('settings.shortcuts.items.toggle-review-tab.label'),
              subtitle: t('settings.shortcuts.items.toggle-review-tab.description'),
              keywords: 'git diff review changes',
              icon: FileCode2,
              shortcutId: 'toggle-review-tab' as const,
              run: () =>
                dispatchInputDeviceAction({ type: 'command', commandId: 'toggleReviewTab' }),
            },
            {
              id: 'cmd:open-file-browser',
              section: 'commands' as const,
              label: t('settings.shortcuts.items.open-file-browser.label'),
              subtitle: t('settings.shortcuts.items.open-file-browser.description'),
              keywords: 'files folder explorer doc',
              icon: FolderOpen,
              shortcutId: 'open-file-browser' as const,
              run: () => {
                dispatchDesktopShortcutCommand({ type: 'open-file-browser' });
              },
            },
            {
              id: 'cmd:open-browser-tab',
              section: 'commands' as const,
              label: t('settings.shortcuts.items.open-browser-tab.label'),
              subtitle: t('settings.shortcuts.items.open-browser-tab.description'),
              keywords: 'browser web preview',
              icon: Globe,
              shortcutId: 'open-browser-tab' as const,
              run: () => dispatchInputDeviceAction({ type: 'command', commandId: 'openBrowserTab' }),
            },
            {
              id: 'cmd:switch-split-pane',
              section: 'commands' as const,
              label: t('settings.shortcuts.items.switch-split-pane.label'),
              subtitle: t('settings.shortcuts.items.switch-split-pane.description'),
              keywords: 'split pane focus',
              icon: Columns2,
              shortcutId: 'switch-split-pane' as const,
              run: () => {
                dispatchDesktopShortcutCommand({ type: 'switch-split-pane' });
              },
            },
            {
              id: 'cmd:delete-task',
              section: 'commands' as const,
              label: t('settings.shortcuts.items.delete-task.label'),
              subtitle: t('settings.shortcuts.items.delete-task.description'),
              keywords: 'delete remove trash',
              icon: Trash2,
              shortcutId: 'delete-task' as const,
              run: () => {
                dispatchDesktopShortcutCommand({ type: 'delete-task' });
              },
            },
          ]
        : []),
      {
        id: 'cmd:focus-composer',
        section: 'commands',
        label: t('settings.shortcuts.items.focus-composer.label'),
        subtitle: t('settings.shortcuts.items.focus-composer.description'),
        keywords: 'input focus composer chat',
        icon: MessageSquare,
        shortcutId: 'focus-composer',
        run: () => dispatchInputDeviceAction({ type: 'command', commandId: 'composer.focus' }),
      },
      {
        id: 'cmd:open-model-picker',
        section: 'commands',
        label: t('settings.shortcuts.items.open-model-picker.label'),
        subtitle: t('settings.shortcuts.items.open-model-picker.description'),
        keywords: 'model switch ai llm',
        icon: Sparkles,
        shortcutId: 'open-model-picker',
        run: () => {
          dispatchDesktopShortcutCommand({ type: 'open-model-picker' });
        },
      },
      {
        id: 'cmd:toggle-plan-mode',
        section: 'commands',
        label: t('settings.shortcuts.items.toggle-plan-mode.label'),
        subtitle: t('settings.shortcuts.items.toggle-plan-mode.description'),
        keywords: 'plan mode',
        icon: ListChecks,
        shortcutId: 'toggle-plan-mode',
        run: () =>
          dispatchInputDeviceAction({ type: 'command', commandId: 'composer.togglePlanMode' }),
      },
      {
        id: 'cmd:toggle-fast-mode',
        section: 'commands',
        label: t('settings.shortcuts.items.toggle-fast-mode.label'),
        subtitle: t('settings.shortcuts.items.toggle-fast-mode.description'),
        keywords: 'fast mode speed',
        icon: Zap,
        shortcutId: 'toggle-fast-mode',
        run: () =>
          dispatchInputDeviceAction({ type: 'command', commandId: 'composer.toggleFastMode' }),
      },
      {
        id: 'cmd:increase-reasoning-effort',
        section: 'commands',
        label: t('settings.shortcuts.items.increase-reasoning-effort.label'),
        subtitle: t('settings.shortcuts.items.increase-reasoning-effort.description'),
        keywords: 'thinking reasoning effort higher',
        icon: Gauge,
        shortcutId: 'increase-reasoning-effort',
        run: () =>
          dispatchInputDeviceAction({
            type: 'command',
            commandId: 'composer.increaseReasoningEffort',
          }),
      },
      {
        id: 'cmd:decrease-reasoning-effort',
        section: 'commands',
        label: t('settings.shortcuts.items.decrease-reasoning-effort.label'),
        subtitle: t('settings.shortcuts.items.decrease-reasoning-effort.description'),
        keywords: 'thinking reasoning effort lower',
        icon: Gauge,
        shortcutId: 'decrease-reasoning-effort',
        run: () =>
          dispatchInputDeviceAction({
            type: 'command',
            commandId: 'composer.decreaseReasoningEffort',
          }),
      },
      {
        id: 'cmd:shortcut-cheatsheet',
        section: 'commands',
        label: t('settings.shortcuts.items.shortcut-cheatsheet.label'),
        subtitle: t('settings.shortcuts.items.shortcut-cheatsheet.description'),
        keywords: 'shortcuts cheatsheet help keys',
        icon: Keyboard,
        shortcutId: 'shortcut-cheatsheet',
        run: () => {
          dispatchDesktopShortcutCommand({ type: 'open-shortcut-cheatsheet' });
        },
      },
      {
        id: 'cmd:open-settings',
        section: 'commands',
        label: t('settings.shortcuts.items.open-settings.label'),
        subtitle: t('settings.shortcuts.items.open-settings.description'),
        keywords: 'settings preferences config',
        icon: Settings,
        shortcutId: 'open-settings',
        run: () => navigate('/settings'),
      },
      {
        id: 'cmd:open-shortcut-settings',
        section: 'commands',
        label: t('shortcuts.palette.openShortcutSettings'),
        subtitle: t('settings.shortcuts.title'),
        keywords: 'customize keybindings shortcuts settings',
        icon: Keyboard,
        run: () => navigate('/settings?tab=shortcuts'),
      },
      {
        id: 'cmd:open-automations',
        section: 'commands',
        label: t('shortcuts.palette.openAutomations'),
        keywords: 'automations schedule cron',
        icon: Clock,
        run: () => navigate('/cc-agent/scheduled'),
      },
      {
        id: 'cmd:open-skills',
        section: 'commands',
        label: t('shortcuts.palette.openSkills'),
        keywords: 'skills plugins',
        icon: FileText,
        run: () => navigate('/skillhub/local'),
      },
    ];
    return list;
  }, [activeSessionId, location.pathname, navigate, t, taskListMode]);

  const taskEntries = useMemo<PaletteEntry[]>(() => {
    if (commandsOnly) return [];
    const merged = new Map<string, (typeof localSessions)[number]>();
    for (const session of localSessions) {
      if (session.status === 'deleted' || isOrcaWorkerSession(session)) continue;
      merged.set(session.id, session);
    }
    for (const session of remoteSessions) {
      if (session.status === 'deleted' || isOrcaWorkerSession(session)) continue;
      if (!merged.has(session.id)) merged.set(session.id, session);
    }
    const sorted = [...merged.values()].sort((a, b) => {
      const aTime = Date.parse(a.updatedAt ?? '') || 0;
      const bTime = Date.parse(b.updatedAt ?? '') || 0;
      return bTime - aTime;
    });
    const unnamed = t('ccAgent.common.unnamedSession');
    return sorted.map((session) => {
      const title = getSessionDisplayTitle(session, unnamed, t)?.trim() || unnamed;
      const dir = directoryLeaf(session.projectDir ?? session.workingDir);
      const tags = session.tags?.join(' ') ?? '';
      return {
        id: `task:${session.id}`,
        section: 'tasks',
        label: title,
        subtitle: dir || undefined,
        keywords: `${tags} ${session.workingDir ?? ''}`,
        icon: MessageSquare,
        run: () => {
          void resolveSessionRoute(session.id, session).then((route) => {
            navigate(route);
          });
        },
      };
    });
  }, [commandsOnly, localSessions, navigate, remoteSessions, t]);

  const filteredItems = useMemo(() => {
    const matchedTasks = commandsOnly
      ? []
      : taskEntries
          .filter((entry) => matchesQuery(entry, queryTerms, ''))
          .slice(0, queryTerms.length > 0 ? 12 : 6);
    const matchedCommands = commandEntries
      .filter((entry) => matchesQuery(entry, queryTerms, formatShortcut(entry.shortcutId)))
      .slice(0, commandsOnly || queryTerms.length > 0 ? 30 : 8);
    return [...matchedTasks, ...matchedCommands];
  }, [commandEntries, commandsOnly, formatShortcut, queryTerms, taskEntries]);

  useEffect(() => {
    setActiveIndex(0);
  }, [query, commandsOnly]);

  useEffect(() => {
    if (activeIndex >= filteredItems.length && filteredItems.length > 0) {
      setActiveIndex(filteredItems.length - 1);
    }
  }, [activeIndex, filteredItems.length]);

  useEffect(() => {
    const container = listRef.current;
    if (!container) return;
    const activeEl = container.querySelector<HTMLElement>(`[data-palette-index="${activeIndex}"]`);
    activeEl?.scrollIntoView({ block: 'nearest' });
  }, [activeIndex]);

  const executeEntry = useCallback(
    (entry: PaletteEntry | undefined) => {
      if (!entry) return;
      restoreFocusRef.current = false;
      onClose();
      // Run on next frame so the dialog unmounts before commands like focus-composer / rename run.
      requestAnimationFrame(() => {
        entry.run();
      });
    },
    [onClose],
  );

  const firstTaskIdx = filteredItems.findIndex((item) => item.section === 'tasks');
  const firstCommandIdx = filteredItems.findIndex((item) => item.section === 'commands');

  return (
    <Dialog.Root
      open
      onOpenChange={(nextOpen) => {
        if (!nextOpen) onClose();
      }}
    >
      <Dialog.Portal>
        <Dialog.Overlay className="modal-scrim fixed inset-0 z-modal" />
        <Dialog.Content
          aria-describedby={undefined}
          data-testid="command-palette-dialog"
          style={WINDOW_NO_DRAG_STYLE}
          className="modal-panel fixed inset-x-4 top-[12vh] z-modal mx-auto flex max-h-[84vh] max-w-[560px] flex-col overflow-hidden"
          onPointerDownOutside={(event) => event.preventDefault()}
          onEscapeKeyDown={(event) => {
            if (event.isComposing) {
              event.preventDefault();
              return;
            }
            event.stopPropagation();
          }}
          onKeyDown={(event) => {
            if (event.key === 'Enter') event.stopPropagation();
          }}
          onOpenAutoFocus={(event) => {
            event.preventDefault();
            previousFocusRef.current =
              document.activeElement instanceof HTMLElement ? document.activeElement : null;
            const input = inputRef.current;
            input?.focus();
            if (input) input.setSelectionRange(input.value.length, input.value.length);
          }}
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            if (restoreFocusRef.current && document.activeElement === document.body) {
              previousFocusRef.current?.focus();
            }
          }}
        >
          <Dialog.Title className="sr-only">{t('shortcuts.palette.title')}</Dialog.Title>
          <div className="border-b border-[var(--cmd-palette-border)] p-3">
            <SearchInput
              surface="panel"
              inputRef={inputRef}
              value={query}
              onChange={setQuery}
              placeholder={
                commandsOnly
                  ? t('shortcuts.palette.commandsPlaceholder')
                  : t('shortcuts.palette.placeholder')
              }
              aria-label={t('shortcuts.palette.title')}
              onKeyDown={(event) => {
                if (event.nativeEvent.isComposing) return;
                if (event.key === 'ArrowDown') {
                  event.preventDefault();
                  if (filteredItems.length > 0) {
                    setActiveIndex((prev) => (prev + 1) % filteredItems.length);
                  }
                  return;
                }
                if (event.key === 'ArrowUp') {
                  event.preventDefault();
                  if (filteredItems.length > 0) {
                    setActiveIndex((prev) => (prev - 1 + filteredItems.length) % filteredItems.length);
                  }
                  return;
                }
                if (event.key === 'Enter') {
                  event.preventDefault();
                  executeEntry(filteredItems[activeIndex]);
                }
              }}
            />
          </div>

          <div ref={listRef} className="max-h-[380px] overflow-y-auto p-1.5" role="listbox">
            {filteredItems.length === 0 ? (
              <div className="px-3 py-8 text-center text-13 text-[var(--cmd-palette-item-meta)]">
                {t('shortcuts.palette.empty')}
              </div>
            ) : (
              filteredItems.map((item, index) => {
                const Icon = item.icon;
                const isSelected = index === activeIndex;
                const shortcutText = formatShortcut(item.shortcutId);
                return (
                  <div key={item.id}>
                    {index === firstTaskIdx && (
                      <div className="px-2.5 pb-1 pt-1.5 text-11 font-medium text-[var(--cmd-palette-item-meta)]">
                        {t('shortcuts.palette.sections.tasks')}
                      </div>
                    )}
                    {index === firstCommandIdx && (
                      <div
                        className={cn(
                          'px-2.5 pb-1 text-11 font-medium text-[var(--cmd-palette-item-meta)]',
                          firstTaskIdx >= 0 ? 'mt-1.5 border-t border-[var(--cmd-palette-border)] pt-2' : 'pt-1.5',
                        )}
                      >
                        {t('shortcuts.palette.sections.commands')}
                      </div>
                    )}
                    <button
                      type="button"
                      role="option"
                      aria-selected={isSelected}
                      data-palette-index={index}
                      onMouseEnter={() => setActiveIndex(index)}
                      onFocus={() => setActiveIndex(index)}
                      onKeyDown={(event) => {
                        if (event.nativeEvent.isComposing) return;
                        if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
                        const direction = event.key === 'ArrowDown' ? 1 : -1;
                        const nextIndex = (index + direction + filteredItems.length) % filteredItems.length;
                        event.preventDefault();
                        listRef.current
                          ?.querySelector<HTMLButtonElement>(`[data-palette-index="${nextIndex}"]`)
                          ?.focus();
                      }}
                      onClick={() => executeEntry(item)}
                      className={cn(
                        'flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-left transition-colors',
                        'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]',
                        isSelected
                          ? 'bg-[var(--cmd-palette-item-hover)] text-[var(--cmd-palette-item-text)]'
                          : 'text-[var(--cmd-palette-item-text)] hover:bg-[var(--cmd-palette-item-hover)]',
                      )}
                    >
                      <Icon
                        size={15}
                        className="shrink-0 text-[var(--cmd-palette-item-meta)]"
                        aria-hidden
                      />
                      <span className="flex min-w-0 flex-1 flex-col">
                        <span className="truncate text-13 font-medium">{item.label}</span>
                        {item.subtitle && (
                          <span className="truncate text-12 text-[var(--cmd-palette-item-meta)]">
                            {item.subtitle}
                          </span>
                        )}
                      </span>
                      {shortcutText && <Kbd className="shrink-0">{shortcutText}</Kbd>}
                    </button>
                  </div>
                );
              })
            )}
          </div>

          <div className="flex items-center justify-between border-t border-[var(--cmd-palette-border)] px-3 py-2 text-11 text-[var(--cmd-palette-item-meta)]">
            <span className="flex items-center gap-2">
              <span className="inline-flex items-center gap-1">
                <Kbd>↑</Kbd>
                <Kbd>↓</Kbd>
                {t('shortcuts.palette.footerNavigate')}
              </span>
              <span className="inline-flex items-center gap-1">
                <Kbd>↵</Kbd>
                {t('shortcuts.palette.footerRun')}
              </span>
              <Dialog.Close asChild>
                <Button
                  variant="secondary"
                  tone="quiet"
                  size="xs"
                  compact
                  className="gap-1 text-11"
                  aria-keyshortcuts="Escape"
                >
                  <Kbd aria-hidden>Esc</Kbd>
                  {t('shortcuts.palette.footerClose')}
                </Button>
              </Dialog.Close>
            </span>
            {!commandsOnly && <span>{t('shortcuts.palette.commandPrefixHint')}</span>}
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

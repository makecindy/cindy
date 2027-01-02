import { memo, useCallback, useEffect, useRef, useState } from 'react';
import { ctx, mountPage, subscription } from '../../ui-page/harness';
import { ChatInput } from '../../../src/renderer/components/new-chat/ChatInput';
import { useAttachments } from '../../../src/renderer/hooks/useAttachments';
import { PluginUiProvider } from '../../../src/renderer/cindy-brain/PluginUiContributions';
import { getDefaultVoiceInputSettings } from '../../../src/shared/voiceInputData';
import {
  SidebarScrollAnchorProbe,
  useSidebarScrollAnchor,
} from '../../../src/renderer/features/cc-agent/sidebar/SidebarScrollAnchor';
import {
  resolveSidebarSessionClickAction,
  type SidebarClickModifiers,
} from '../../../src/renderer/lib/sidebarNewWindowActivation';
import type { UnifiedCommand } from '../../../src/renderer/lib/slashCommands';

interface FixtureTask {
  id: string;
  title: string;
  workingDir: string;
}

const INITIAL_TASKS: FixtureTask[] = Array.from({ length: 120 }, (_, i) => ({
  id: `task-${i}`,
  title: i === 45 ? 'Alpha Focus' : i === 46 ? 'Beta Focus' : i === 47 ? 'Gamma Focus' : `Task ${i}`,
  workingDir: i % 3 === 0 ? '/fixture/alpha' : i % 3 === 1 ? '/fixture/beta' : '/fixture/gamma',
}));

const telemetry = {
  ipcCalls: { desktop: 0, builtin: 0, skills: 0 },
  openedNewWindows: [] as string[],
  sentMessages: [] as string[],
  diskHotSkillEnabled: false,
  rowRenders: {} as Record<string, number>,
};

const SidebarRow = memo(function SidebarRow({
  task,
  isActive,
  isSelected,
  onClick,
}: {
  task: FixtureTask;
  isActive: boolean;
  isSelected: boolean;
  onClick: (id: string, modifiers?: SidebarClickModifiers) => void;
}) {
  telemetry.rowRenders[task.id] = (telemetry.rowRenders[task.id] ?? 0) + 1;
  return (
    <button
      type="button"
      data-session-id={task.id}
      data-scroll-key={`t:${task.id}`}
      data-sidebar-session-row="true"
      aria-current={isActive ? 'page' : undefined}
      aria-pressed={isSelected || undefined}
      onClick={(e) =>
        onClick(task.id, {
          shiftKey: e.shiftKey,
          metaKey: e.metaKey,
          ctrlKey: e.ctrlKey,
          altKey: e.altKey,
          button: e.button,
        })
      }
      className={
        isActive
          ? 'flex h-8 w-full shrink-0 items-center rounded-full px-3 text-left text-sm bg-sidebar-item-active text-sidebar-item-active-foreground shadow-[inset_0_0_0_1px_var(--sidebar-item-active-border)]'
          : isSelected
            ? 'flex h-8 w-full shrink-0 items-center rounded-full px-3 text-left text-sm bg-[var(--chat-input-chip-bg)] text-foreground ring-1 ring-inset ring-[var(--focus-ring-soft)]'
            : 'flex h-8 w-full shrink-0 items-center rounded-full px-3 text-left text-sm text-foreground hover:bg-sidebar-item-hover'
      }
    >
      {task.title}
    </button>
  );
});

function Subject() {
  const [tasks, setTasks] = useState<FixtureTask[]>(INITIAL_TASKS);
  const [activeId, setActiveId] = useState<string>('task-45');
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set());
  const selectedIdsRef = useRef(selectedIds);
  selectedIdsRef.current = selectedIds;
  const selectionAnchorSessionIdRef = useRef<string | null>(null);
  const setSelectionAnchorSessionId = useCallback(
    (next: string | null | ((prev: string | null) => string | null)) => {
      selectionAnchorSessionIdRef.current =
        typeof next === 'function' ? next(selectionAnchorSessionIdRef.current) : next;
    },
    [],
  );
  const listRef = useRef<HTMLDivElement>(null);
  const scrollAnchor = useSidebarScrollAnchor(listRef, { disabled: false });
  const tasksRef = useRef(tasks);
  tasksRef.current = tasks;

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && selectedIdsRef.current.size > 0) {
        setSelectedIds(new Set());
        setSelectionAnchorSessionId(null);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [setSelectionAnchorSessionId]);

  const handleRowClick = useCallback(
    (id: string, modifiers?: SidebarClickModifiers) => {
      const action = resolveSidebarSessionClickAction({
        id,
        modifiers,
        selectedIds: selectedIdsRef.current,
        anchorId: selectionAnchorSessionIdRef.current,
        getVisibleIds: () => tasksRef.current.map((t) => t.id),
      });
      if (action.kind === 'update-selection') {
        setSelectedIds(action.selectedIds);
        setSelectionAnchorSessionId(action.anchorId);
        return;
      }
      if (action.kind === 'open-new-window') {
        telemetry.openedNewWindows.push(id);
        return;
      }
      if (action.clearSelection) setSelectedIds(new Set());
      setSelectionAnchorSessionId(action.anchorId);
      setActiveId(id);
    },
    [setSelectionAnchorSessionId],
  );

  const promoteBottom = useCallback(() => {
    setTasks((prev) => [prev[prev.length - 1], ...prev.slice(0, prev.length - 1)]);
  }, []);

  const activeTask = tasks.find((t) => t.id === activeId) ?? tasks[0];
  const attachmentState = useAttachments();

  return (
    <div className="flex h-screen bg-[var(--surface-base)] text-foreground">
      <aside className="flex w-72 shrink-0 flex-col border-r border-sidebar-border p-2">
        <div className="mb-2 flex items-center justify-between gap-2">
          <span className="text-12 text-[var(--text-secondary)]">侧栏点击切换验收样本</span>
          <button
            type="button"
            data-testid="promote-bottom"
            className="rounded px-2 py-0.5 text-12 bg-[var(--surface-elevated)]"
            onClick={promoteBottom}
          >
            置顶末项
          </button>
        </div>
        <div
          ref={listRef}
          data-testid="sidebar-scroll-list"
          className="flex flex-1 flex-col gap-1 overflow-y-auto"
          style={{ overflowAnchor: 'none' }}
        >
          <SidebarScrollAnchorProbe tracker={scrollAnchor} />
          {tasks.map((task) => (
            <SidebarRow
              key={task.id}
              task={task}
              isActive={task.id === activeId}
              isSelected={selectedIds.has(task.id)}
              onClick={handleRowClick}
            />
          ))}
        </div>
      </aside>
      <main className="flex min-w-0 flex-1 flex-col justify-between p-4">
        <div data-testid="active-session-banner" className="text-sm font-medium">
          {activeTask.id} · {activeTask.workingDir}
        </div>
        <ChatInput
          sessionId={activeTask.id}
          draftKey={activeTask.id}
          initialWorkingDir={activeTask.workingDir}
          runtimeAgentKind="claude-code"
          vendorKey="cc"
          attachmentState={attachmentState}
          onSend={async (text) => {
            telemetry.sentMessages.push(text);
            return true;
          }}
        />
      </main>
    </div>
  );
}

void mountPage({
  route: '/cc-agent/task-45',
  host: {
    maker: {
      listDesktopCommands: async () => {
        telemetry.ipcCalls.desktop += 1;
        return {
          success: true,
          commands: [{ kind: 'desktop', name: 'clear', description: 'Clear conversation' }],
        };
      },
      listAgentCommands: async () => {
        telemetry.ipcCalls.builtin += 1;
        return {
          success: true,
          commands: [{ kind: 'agent-builtin', name: 'compact', description: 'Compact context' }],
        };
      },
      listAgentSkills: async (_agentKind: string, params?: { workingDir?: string }) => {
        telemetry.ipcCalls.skills += 1;
        const skills: UnifiedCommand[] = [];
        if (params?.workingDir === '/fixture/alpha') {
          skills.push({ kind: 'agent-skill', name: 'alpha-deploy', source: 'skill', scope: 'repo', description: 'Deploy alpha' });
          if (telemetry.diskHotSkillEnabled) {
            skills.push({ kind: 'agent-skill', name: 'alpha-hot-disk', source: 'skill', scope: 'repo', description: 'Hot disk skill' });
          }
        } else if (params?.workingDir === '/fixture/beta') {
          skills.push({ kind: 'agent-skill', name: 'beta-lint', source: 'skill', scope: 'repo', description: 'Lint beta' });
        } else {
          skills.push({ kind: 'agent-skill', name: 'gamma-audit', source: 'skill', scope: 'repo', description: 'Audit gamma' });
        }
        return { success: true, skills };
      },
      onGoalStatusChanged: subscription('goal-status'),
      onDesktopCommandTriggered: subscription('desktop-command'),
      onSessionCredentialSwitchApplied: subscription('credential-applied'),
      onSessionCredentialSwitchFailed: subscription('credential-failed'),
      onPiPackagesChanged: subscription('pi-packages'),
      onPluginUiState: subscription('plugin-ui'),
      getGoalStatus: async () => null,
      getSessionAgentSwitchIntent: async () => null,
      scanAtResources: async () => ({ success: true, items: [], truncated: false }),
      listAtContext: async () => ({ success: true, items: [], truncated: false }),
      mcpApps: async () => ({ updates: [] }),
    },
    skillhub: {
      onLocalStateChanged: subscription('skillhub-local'),
    },
    voiceInput: {
      getDataSnapshot: () => ({
        settings: { ...getDefaultVoiceInputSettings(ctx.platform === 'win32' ? 'win32' : 'darwin'), playInteractionSound: false },
      }),
      onDataChanged: subscription('voice-data'),
      getMicrophonePermissionCached: () => ({ ok: true, status: 'granted' }),
      onGlobalShortcutTrigger: subscription('voice-shortcut'),
    },
    deviceLink: { onRemotePush: subscription('remote-push') },
    ghosts: { listSync: () => ({ ghosts: [] }), onChanged: subscription('ghosts') },
  },
  render: () => {
    (window as unknown as { __switchTelemetry: typeof telemetry }).__switchTelemetry = telemetry;
    return (
      <PluginUiProvider>
        <Subject />
      </PluginUiProvider>
    );
  },
});

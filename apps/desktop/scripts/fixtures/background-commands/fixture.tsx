import { Sparkle, Square } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { mountPage } from '../../ui-page/harness';
import type { UiPageContext } from '../../ui-page/harness';
import { BackgroundCommandsPopover } from '../../../src/renderer/features/cc-agent/BackgroundCommandsPopover';
import { BashCommandDetail } from '../../../src/renderer/features/right-sidebar/plugins/background-tasks/BashCommandDetail';
import type { RunningBashTask } from '../../../src/renderer/hooks/useBackgroundBashTasks';
import type { SessionTaskItem } from '../../../src/renderer/features/right-sidebar/plugins/background-tasks/listSessionTasks';
import type { ChatMessage } from '../../../src/renderer/lib/makerChatStore';

// Chat store, output reads, stopping and navigation are replaced at build time (ui-page.mjs
// `stubs`); the popover, the panel detail, their parts and styles are production code.
const ago = (ms: number) => new Date(Date.now() - ms).toISOString();

function bashCalls(data: Record<string, unknown>): ChatMessage[] {
  const calls = (data.calls ?? {}) as Record<string, { command: string; startedAgoMs: number }>;
  return Object.entries(calls).map(([toolUseId, call]) => ({
    clientId: `c-${toolUseId}`,
    role: 'tool_use',
    content: '',
    toolUseId,
    toolName: 'Bash',
    toolInput: { command: call.command, run_in_background: true },
    createdAt: ago(call.startedAgoMs),
  }) as ChatMessage);
}

function StatusRow({ data }: { data: Record<string, unknown> }) {
  const { t } = useTranslation();
  const tasks = data.tasks as RunningBashTask[];
  const working = tasks.filter((task) => !task.service).length;
  const status = working > 0
    ? t('chat.backgroundActivity.bashWorkStatus', { count: working })
    : t('chat.backgroundActivity.bashServiceStatus', { count: tasks.length });
  // Composer column and status row classes mirror RunningStatusBar inside CCAgentSessionView.
  return (
    <main className="flex h-screen flex-col justify-end bg-content-area px-6 pb-6 text-foreground">
      <div className="mx-auto w-full max-w-[700px]">
        <div className="grid select-none grid-cols-[minmax(0,1fr)_auto] items-center">
          <div
            data-ui-page-subject
            className={working > 0
              ? 'flex min-w-0 items-center gap-1.5 py-1.5 pl-2 text-[var(--status-bar-accent)]'
              : 'flex min-w-0 items-center gap-1.5 py-1.5 pl-2'}
          >
            <BackgroundCommandsPopover sessionId="s1" tasks={tasks}>
              <Sparkle size={14} className="shrink-0" aria-hidden="true" />
              <span className="truncate text-13 font-medium">{status}</span>
            </BackgroundCommandsPopover>
          </div>
          <div className="flex items-center gap-1 py-1.5 pr-2 text-13 font-medium text-[var(--text-primary)]">
            <Square size={12} aria-hidden="true" />
            {t('chat.backgroundActivity.stopAll')}
          </div>
        </div>
        <div className="h-[104px] rounded-[22px] border border-[var(--border-default)] bg-[var(--chat-input-bg)]" />
      </div>
    </main>
  );
}

function DetailPanel({ data }: { data: Record<string, unknown> }) {
  const raw = data.item as SessionTaskItem;
  // Ended commands carry their end time relative to now, like the start time of the Bash call.
  const item: SessionTaskItem = typeof data.endedAgoMs === 'number' && raw.update
    ? { ...raw, update: { ...raw.update, updatedAt: ago(data.endedAgoMs) } }
    : raw;
  // Right sidebar column of the background tasks tab.
  return (
    <main className="flex h-screen bg-content-area text-foreground">
      <div className="flex-1" />
      <aside
        data-ui-page-subject
        className="flex w-[404px] min-w-0 flex-col border-l border-[var(--border-default)] bg-[var(--surface)]"
      >
        <BashCommandDetail
          item={item}
          sessionId="s1"
          messages={bashCalls(data)}
          remote={Boolean(data.remote)}
          deviceName={data.deviceName as string | undefined}
          visible
          onBack={() => {}}
        />
      </aside>
    </main>
  );
}

void mountPage({
  host: { showItemInFolder: async () => ({ success: true }) },
  render: (ctx: UiPageContext) =>
    ctx.data.view === 'detail' ? <DetailPanel data={ctx.data} /> : <StatusRow data={ctx.data} />,
});

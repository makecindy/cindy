import { useEffect, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { mountPage, subscription } from '../../ui-page/harness';
import type { Session } from '../../../src/renderer/lib/ccAgent.types';
import { SystemCard } from '../../../src/renderer/components/chat/SystemCard';
import { TaskMoveBanner } from '../../../src/renderer/features/cc-agent/TaskMoveBanner';
import { TaskMoveDialog } from '../../../src/renderer/features/cc-agent/sidebar/TaskMoveDialog';
import { TaskMoveSubmenu } from '../../../src/renderer/features/cc-agent/sidebar/TaskMoveSubmenu';
import { askRunningTaskMove } from '../../../src/renderer/features/cc-agent/sidebar/runningTaskMove';
import { ConfirmDialogProvider, useConfirmDialog } from '../../../src/renderer/components/ui/confirm-dialog-provider';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '../../../src/renderer/components/ui/dropdown-menu';

const device = (deviceId: string, name: string, extra: Record<string, unknown> = {}) => ({
  deviceId,
  name,
  online: true,
  isSelf: false,
  controlEnabled: true,
  remoteControlEnabled: true,
  platform: 'darwin',
  ...extra,
});

const caps: Record<string, Record<string, unknown>> = {
  laptop: { taskMove: true, teamMigration: true, agents: ['cc'] },
  studio: { taskMove: true, teamMigration: true, agents: ['cc'], projects: ['~/Code/cindy'] },
  old: { agents: ['cc'] },
  codex: { taskMove: true, agents: ['codex'] },
};

const base = { supported: true, deviceId: 'laptop', moving: true, targetDeviceId: 'studio', targetSessionId: 'moved', targetDeviceName: 'Studio' };
const waitFailures: Record<string, Record<string, unknown>> = {
  offline: { ...base, stage: 'preparing', error: 'MIGRATION_TARGET_UNREACHABLE', cancellable: true },
  maintenance: { ...base, stage: 'preparing', error: 'MIGRATION_HOST_NOT_READY', cancellable: true },
  revoked: { ...base, stage: 'cancelled', error: 'MIGRATION_ACCESS_REVOKED' },
};
const statuses: Record<string, Record<string, unknown>> = {
  waiting: { ...base, stage: 'preparing', waitingForTurn: 1 },
  moving: { ...base, stage: 'transferring', running: true, cancellable: true, progress: { phase: 'sending', sentBytes: 37_000_000, totalBytes: 88_000_000, bytesPerSecond: 4_000_000 } },
  moved: { ...base, stage: 'complete', pausedBindings: [{ kind: 'schedule', name: 'Group report' }, { kind: 'share' }, { kind: 'im' }] },
  failed: { ...base, stage: 'cancelled', error: 'MIGRATION_NO_SPACE', errorSize: { needed: 3_200_000_000, limit: 2_000_000_000 } },
};

function RunningHereQuestion() {
  const { t } = useTranslation();
  const { confirmThree } = useConfirmDialog();
  const asked = useRef(false);
  useEffect(() => {
    if (asked.current) return;
    asked.current = true;
    void askRunningTaskMove(confirmThree, t, 'website');
  }, [confirmThree, t]);
  return <span hidden data-fixture-view="running-here" />;
}

const session = (id: string) =>
  ({ id, title: 'Refactor sidebar', status: 'active', agentKind: 'cc', workspaceKind: 'project' }) as Session;

mountPage({
  route: '/',
  host: ctx => ({
    deviceLink: {
      getState: async () => ({ linkStatus: 'online' }),
      onStatusChanged: subscription('deviceLink.status'),
      listDevices: async () => ({
        devices: [
          device('laptop', 'MacBook Pro', { isSelf: true }),
          device('studio', 'Studio'),
          device('mini', 'Mac mini', { online: false }),
          device('office', 'Office iMac', { remoteControlEnabled: false }),
          device('old', 'Old MacBook'),
          device('codex', 'Build box', { platform: 'linux' }),
          device('phone', 'iPhone', { platform: 'ios' }),
        ],
      }),
      taskMigration: async (
        deviceId: string | null,
        command: { action: string; sessionId?: string; changesOnly?: boolean },
      ) => {
        const id = deviceId ?? 'laptop';
        const gitMove = ctx.data.changesOnly === true;
        if (command.action === 'start' && ctx.data.refusal)
          throw new Error('[PRECONDITION_FAILED] ' + ctx.data.refusal);
        if (command.action === 'caps')
          return { supported: true, deviceId: id, ...caps[id], ...(gitMove && id === 'studio' ? { gitMove: true } : {}) };
        if (command.action === 'move-info')
          return {
            supported: true,
            deviceId: id,
            moveInfo: {
              running: ctx.data.running !== false,
              bindings: [{ kind: 'schedule', name: 'Nightly', moves: true }, { kind: 'goal' }, { kind: 'schedule', name: 'Group report' }, { kind: 'share' }, { kind: 'im' }],
            },
          };
        if (command.action === 'estimate')
          return {
            supported: true,
            deviceId: id,
            estimate:
              gitMove && command.changesOnly
                ? { fileCount: 5, bytes: 23_440, changesOnly: { commits: 1 } }
                : { fileCount: 1284, bytes: 88_000_000 },
          };
        if (ctx.data.view === 'cancel-refused') {
          if (command.action === 'status') return { ...base, stage: 'transferring', cancellable: true };
          if (command.action === 'cancel') throw new Error('[PRECONDITION_FAILED] ' + command.sessionId);
        }
        if (command.action === 'status') {
          const views = ctx.data.view === 'wait-failures' ? waitFailures : statuses;
          return views[command.sessionId ?? ''] ?? { supported: true, deviceId: id };
        }
        return { supported: true, deviceId: id };
      },
    },
  }),
  render: ctx =>
    ctx.data.view === 'running-here' ? (
      <ConfirmDialogProvider>
        <RunningHereQuestion />
      </ConfirmDialogProvider>
    ) : ctx.data.view === 'menu' ? (
      <main className="p-4" data-fixture-view="menu">
        <DropdownMenu defaultOpen modal={false}>
          <DropdownMenuTrigger>More</DropdownMenuTrigger>
          <DropdownMenuContent align="start" className="w-[240px]">
            <TaskMoveSubmenu
              session={session('menu')}
              disabled={false}
              localProjects={
                <>
                  <DropdownMenuItem className="h-8 gap-2">cindy</DropdownMenuItem>
                  <DropdownMenuItem className="h-8 gap-2">website</DropdownMenuItem>
                </>
              }
              onBrowseRemote={() => {}}
              onContinueElsewhere={() => {}}
            />
          </DropdownMenuContent>
        </DropdownMenu>
      </main>
    ) : ctx.data.view === 'cancel-refused' ? (
      <main className="flex flex-col gap-3 p-4" data-fixture-view="cancel-refused">
        <TaskMoveBanner session={session('MIGRATION_HOST_NOT_READY')} />
        <TaskMoveBanner session={session('MIGRATION_OUTCOME_UNKNOWN')} />
      </main>
    ) : ctx.data.view === 'wait-failures' ? (
      <main className="flex flex-col gap-3 p-4">
        {Object.keys(waitFailures).map(id => (
          <TaskMoveBanner key={id} session={session(id)} className="w-full max-w-[720px]" />
        ))}
      </main>
    ) : ctx.data.view === 'banners' ? (
      <main className="flex flex-col gap-3 p-4">
        {Object.keys(statuses).map(id => (
          <TaskMoveBanner key={id} session={session(id)} className="w-full max-w-[720px]" />
        ))}
        <SystemCard cardType="task-move" data={{ direction: 'out', from: 'MacBook Pro', to: 'Studio' }} />
        <SystemCard cardType="task-move" data={{ direction: 'in', from: 'MacBook Pro', to: 'Studio', model: { from: 'Opus 5.5', to: 'Sonnet 5.5' } }} />
      </main>
    ) : (
      <>
        {ctx.data.picked ? <span hidden data-fixture-view="picked" /> : null}
        {ctx.data.refusal ? <span hidden data-fixture-view="refusal" /> : null}
        <TaskMoveDialog
          session={session('dialog')}
          initialDeviceId={typeof ctx.data.picked === 'string' ? ctx.data.picked : undefined}
          onDismiss={() => {}}
        />
      </>
    ),
});

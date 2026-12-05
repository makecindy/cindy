import { mountPage, subscription } from '../../ui-page/harness';
import type { Session } from '../../../src/renderer/lib/ccAgent.types';
import { SystemCard } from '../../../src/renderer/components/chat/SystemCard';
import { TaskMoveBanner } from '../../../src/renderer/features/cc-agent/TaskMoveBanner';
import { TaskMoveDialog } from '../../../src/renderer/features/cc-agent/sidebar/TaskMoveDialog';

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
const statuses: Record<string, Record<string, unknown>> = {
  waiting: { ...base, stage: 'preparing', waitingForTurn: 1 },
  moving: { ...base, stage: 'transferring', running: true, cancellable: true, progress: { phase: 'sending', sentBytes: 37_000_000, totalBytes: 88_000_000, bytesPerSecond: 4_000_000 } },
  moved: { ...base, stage: 'complete', pausedBindings: [{ kind: 'schedule', name: 'Nightly' }, { kind: 'share' }, { kind: 'im' }] },
  failed: { ...base, stage: 'cancelled', error: 'MIGRATION_NO_SPACE', errorSize: { needed: 3_200_000_000, limit: 2_000_000_000 } },
};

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
      taskMigration: async (deviceId: string | null, command: { action: string; sessionId?: string }) => {
        const id = deviceId ?? 'laptop';
        if (command.action === 'caps') return { supported: true, deviceId: id, ...caps[id] };
        if (command.action === 'move-info')
          return {
            supported: true,
            deviceId: id,
            moveInfo: {
              running: ctx.data.running !== false,
              bindings: [{ kind: 'schedule', name: 'Nightly' }, { kind: 'goal' }, { kind: 'share' }, { kind: 'im' }],
            },
          };
        if (command.action === 'estimate')
          return { supported: true, deviceId: id, estimate: { fileCount: 1284, bytes: 88_000_000 } };
        if (command.action === 'status') return statuses[command.sessionId ?? ''] ?? { supported: true, deviceId: id };
        return { supported: true, deviceId: id };
      },
    },
  }),
  render: ctx =>
    ctx.data.view === 'banners' ? (
      <main className="flex flex-col gap-3 p-4">
        {Object.keys(statuses).map(id => (
          <TaskMoveBanner key={id} session={session(id)} className="w-full max-w-[720px]" />
        ))}
        <SystemCard cardType="task-move" data={{ direction: 'out', from: 'MacBook Pro', to: 'Studio' }} />
        <SystemCard cardType="task-move" data={{ direction: 'in', from: 'MacBook Pro', to: 'Studio', model: { from: 'Opus 5.5', to: 'Sonnet 5.5' } }} />
      </main>
    ) : (
      <TaskMoveDialog session={session('dialog')} onDismiss={() => {}} />
    ),
});

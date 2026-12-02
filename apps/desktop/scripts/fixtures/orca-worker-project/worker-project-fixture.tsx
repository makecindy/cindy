import { useEffect, useState } from 'react';
import {
  addSessionAttention,
  clearSessionAttention,
} from '../../../src/renderer/lib/sessionAttentionStore';
import {
  markWorkerAttention,
  clearWorkerAttention,
} from '../../../src/renderer/features/cc-agent/lib/workerAttentionStore';
import {
  RolePillDropdown,
  WorkerListToolbar,
} from '../../../src/renderer/features/cc-agent/RolePillDropdown';
import type { WorkerInfo } from '../../../src/renderer/features/cc-agent/hooks/useWorkers';
import { mountPage } from '../../ui-page/harness';
import {
  WorkerProjectField,
  useWorkerProjectSelection,
} from '../../../src/renderer/features/cc-agent/WorkerProjectField';
import type {
  WorkerProjectContext,
  WorkerProjectInfo,
} from '../../../src/shared/orca-worker-project';

const inherited: WorkerProjectInfo = {
  directory: '/projects/cindy/.cindy-worktrees/worker-picker',
  baseRepo: '/projects/cindy',
  branch: 'feat/worker-project-picker',
  headState: 'branch',
  exists: true,
  dirty: true,
  isWorktree: true,
};
const projects = [
  'cindy',
  'design-system',
  'mobile-app',
  'website',
  'notes',
  'missing-project',
].map((name) => ({
  path: `/projects/${name}`,
  name,
  description: `/projects/${name}`,
  missing: name === 'missing-project',
}));
function Fixture() {
  const selection = useWorkerProjectSelection(true, 'fixture-lead', true);
  return (
    <main className="mx-auto w-full max-w-[440px] p-4">
      <div className="rounded-xl border border-[var(--border-default)] bg-[var(--bg-primary)] p-4">
        <WorkerProjectField selection={selection} disabled={false} />
      </div>
    </main>
  );
}
const workers: WorkerInfo[] = ['frontend', 'reviewer'].map((role, index) => ({
  workerId: role,
  sessionId: role,
  role,
  agent: 'codex',
  ...(role === 'reviewer' ? { agentDeviceId: 'studio-mac' } : {}),
  model: role === 'reviewer' ? 'gpt-6.2-astra' : 'gpt-5',
  effort: 'high',
  label: null,
  status: 'idle',
  focused: index === 0,
  idleSince: null,
}));
function WorkersFixture() {
  return (
    <main className="mx-auto w-full max-w-[440px] p-4">
      <RolePillDropdown
        worker={workers[0]}
        workers={workers}
        selectedWorkerId="frontend"
        activeWorkerCount={2}
        onSwitchFocus={() => {}}
        onArchiveWorker={() => {}}
      />
    </main>
  );
}
/** 真实 store 驱动提醒，Worker 运行状态始终 idle，以覆盖原来的漏报。 */
function AttentionFixture({ kind, narrow }: { kind: 'error' | 'awaiting' | 'done'; narrow: boolean }) {
  const [selected, setSelected] = useState('frontend');
  useEffect(() => {
    if (kind === 'done') markWorkerAttention('reviewer');
    else addSessionAttention('reviewer', kind);
    return () => {
      clearSessionAttention('reviewer', { intent: 'explicit' });
      clearWorkerAttention('reviewer');
    };
  }, [kind]);
  return (
    <main className="mx-auto w-full max-w-[480px] space-y-12 p-5">
      <section data-testid="attention-tabs" className="relative min-h-[290px] overflow-hidden" style={narrow ? { width: 203 } : undefined}>
        <WorkerListToolbar
          worker={workers[0]}
          workers={workers}
          selectedWorkerId="frontend"
          activeWorkerCount={2}
          softLimit={5}
          hardLimit={8}
          clearAttentionWhenVisible={false}
          onSwitchFocus={() => {}}
          onArchiveWorker={() => {}}
          onEditWorker={() => {}}
          onOpenCreate={() => {}}
          onOpenSettings={() => {}}
        />
      </section>
      <section data-testid="attention-dropdown" className="relative min-h-[230px] overflow-hidden" style={narrow ? { width: 203 } : undefined}>
        <RolePillDropdown
          worker={workers.find((worker) => worker.workerId === selected) ?? workers[0]}
          workers={workers.map((worker) => ({ ...worker, focused: worker.workerId === selected }))}
          selectedWorkerId={selected}
          activeWorkerCount={2}
          onSwitchFocus={setSelected}
          onArchiveWorker={() => {}}
          onEditWorker={() => {}}
        />
      </section>
    </main>
  );
}
const baseWorker: WorkerInfo = {
  workerId: 'researcher',
  sessionId: 'researcher',
  role: 'researcher',
  agent: 'codex',
  model: 'openai/gpt-6.2-astra',
  effort: 'high',
  label: 'researcher',
  status: 'idle',
  focused: false,
  idleSince: null,
};

function WorkerInformationFixture({ narrow, offline }: { narrow: boolean; offline: boolean }) {
  const [selected, setSelected] = useState('regression');
  const rows: WorkerInfo[] = [
    baseWorker,
    {
      ...baseWorker,
      workerId: 'researcher-2',
      sessionId: 'researcher-2',
      label: 'researcher-2',
      status: 'done',
    },
    {
      ...baseWorker,
      workerId: 'regression',
      sessionId: 'regression',
      role: 'model-routing-regression-review',
      label: 'regression',
      status: 'running',
      agentDeviceId: 'mac-mini',
      executionDevice: {
        deviceId: 'mac-mini',
        remoteSessionId: 'actual-regression',
        deviceName: 'Mac mini',
        reachable: !offline,
        workingDir: null,
      },
    },
  ];
  if (narrow) {
    rows.push({
      ...baseWorker,
      workerId: 'long',
      sessionId: 'long',
      role: 'cross-platform-accessibility-researcher-with-a-long-role-name',
      model: 'gateway/gpt-enterprise-multimodal-evaluation-preview-2026-11-28',
      label: null,
      effort: 'medium',
      status: 'done',
    });
  }
  useEffect(() => {
    markWorkerAttention('researcher-2');
    if (narrow) markWorkerAttention('long');
    return () => {
      clearWorkerAttention('researcher-2');
      if (narrow) clearWorkerAttention('long');
    };
  }, [narrow]);
  return (
    <main className="mx-auto w-full max-w-[480px] px-2 py-4">
      <section data-testid="worker-information" style={narrow ? { width: 203 } : undefined} className="h-[min(400px,calc(100vh-32px))] overflow-hidden rounded-xl border border-border/40 bg-content-area">
        <div className="flex h-8 items-center border-b border-border/40 px-3">
          <WorkerListToolbar
            worker={rows.find((worker) => worker.workerId === selected) ?? null}
            workers={rows}
            selectedWorkerId={selected}
            activeWorkerCount={rows.length}
            softLimit={6}
            hardLimit={8}
            onSwitchFocus={setSelected}
            onOpenCreate={() => {}}
            onArchiveWorker={() => {}}
            onEditWorker={() => {}}
          />
        </div>
      </section>
    </main>
  );
}
void mountPage({
  host: (ctx) => ({
    notificationMarkSessionAttention: async () => {},
    notificationClearSessionAttention: async () => {},
    showOpenDirectoryDialog: async () => {
      if (ctx.case === 'same-repo') return { canceled: false, path: '/projects/cindy' };
      throw new Error('fixture dialog unavailable');
    },
    localDb: {
      orcaWorkflows: {
        projectLabel: async (id: string) => {
          const name = id === 'frontend' ? 'design-system'
            : id === 'reviewer' ? 'worker-demo'
            : id === 'long' ? 'cindy-xd-platform-cross-device-integration-tooling'
            : id.startsWith('researcher') ? 'xd-litellm' : null;
          return name ? { name, path: `/projects/${name}` } : null;
        },
        projectContext: async (
          _id: string,
          directory?: string,
        ): Promise<WorkerProjectContext | WorkerProjectInfo> => {
          const lead =
            ctx.case === 'missing'
              ? {
                  ...inherited,
                  directory: '/projects/missing-project',
                  baseRepo: null,
                  branch: null,
                  exists: false,
                  isWorktree: false,
                  dirty: false,
                }
              : ctx.case === 'dialogue'
                ? {
                    ...inherited,
                    baseRepo: null,
                    branch: null,
                    directory: '/tasks/dialogue',
                    isWorktree: false,
                  }
                : ctx.case === 'empty'
                  ? {
                      ...inherited,
                      directory: '/projects/cindy',
                      branch: null,
                      headState: 'unborn' as const,
                      isWorktree: false,
                    }
                  : ctx.case === 'detached'
                    ? {
                        ...inherited,
                        branch: 'abcdef0123456789abcdef0123456789abcdef0123',
                        headState: 'detached' as const,
                      }
                    : inherited;
          const selected = directory
            ? {
                ...inherited,
                directory,
                baseRepo: directory,
                branch: ctx.case === 'detached' ? lead.branch : 'main',
                headState: ctx.case === 'detached' ? lead.headState : ('branch' as const),
                isWorktree: false,
              }
            : lead;
          if (directory) return selected;
          return {
            recordedDirectory: ctx.case === 'dialogue' ? lead.directory : '/projects/cindy',
            inherited: lead,
            selected,
            dialogue: ctx.case === 'dialogue',
            projects,
          };
        },
      },
    },
    worktreeBranchSyncStatus: async ({ branch }: { branch: string }) => ({
      branch,
      remote: 'origin',
      remoteBranch: branch,
      remoteOnly: false,
      ahead: 0,
      behind: 3,
      dirtyFiles: 2,
      checkoutPath: inherited.directory,
    }),
    worktreeSyncBranch: async ({ branch }: { branch: string }) => ({
      updated: 3,
      status: {
        branch,
        remote: 'origin',
        remoteBranch: branch,
        remoteOnly: false,
        ahead: 0,
        behind: 0,
        dirtyFiles: 2,
      },
    }),
    getNewMakerWorktreeBranchPreference: async (baseRepo: string) =>
      ['/projects/design-system', '/projects/cindy'].includes(baseRepo)
        ? { baseRepo, sourceBranch: 'release/v2', revision: 1 }
        : null,
    worktreeListBranches: async () => ({
      remoteDefaultBranch: 'refs/remotes/origin/main',
      branches: ['main', 'feat/worker-project-picker', 'release/v2'],
    }),
  }),
  render: (ctx) => {
    if (ctx.case.startsWith('worker-information')) {
      localStorage.setItem('orca-worker-list-layout-v1', 'tabs');
      return (
        <WorkerInformationFixture
          narrow={ctx.case === 'worker-information-narrow'}
          offline={ctx.case === 'worker-information-offline'}
        />
      );
    }
    if (ctx.case.startsWith('attention-')) {
      localStorage.setItem('orca-worker-list-layout-v1', 'tabs');
      return (
        <AttentionFixture
          narrow={ctx.case.includes('-narrow-')}
          kind={
            ctx.case.endsWith('-error')
              ? 'error'
              : ctx.case.endsWith('-awaiting')
                ? 'awaiting'
                : 'done'
          }
        />
      );
    }
    return ctx.case === 'workers' ? <WorkersFixture /> : <Fixture />;
  },
});

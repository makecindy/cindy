import { useEffect, useState } from 'react';
import { ModelSelector } from '../../../src/renderer/components/new-chat/ModelSelector';
import { themeService } from '../../../src/renderer/themes/theme-service';
import type { ProviderView } from '@cindy/model-providers';
import { ANTIGRAVITY_MARK_DATA_URL } from '@cindy/maker-shared/branding';
import { beginProvidersRefresh, commitProvidersSnapshot } from '../../../src/renderer/lib/providersSnapshotStore';
import { getDataOwnerGeneration } from '../../../src/renderer/contexts/dataOwnerGeneration';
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
const baseWorker = {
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
} satisfies WorkerInfo;

const identityProvider = {
  id: 'fixture-provider', name: 'Fixture Provider', source: 'builtin', connected: true,
  logoKind: 'anthropic', agents: ['codex'], auth: { method: 'oauth' }, routing: { codex: {} },
  models: { codex: [{ id: 'openai/gpt-6.2-astra', name: 'GPT-6.2 Astra', icon: 'openai',
    contextWindow: 272000, efforts: ['high'], defaultEffort: 'high' }] },
} as unknown as ProviderView;
const identityRows: WorkerInfo[] = [
  { ...baseWorker, workerId: 'managed', sessionId: 'managed', role: 'researcher',
    label: 'researcher', providerId: identityProvider.id, modelGroupRouteName: 'QA route', status: 'running' },
  { ...baseWorker, workerId: 'remote', sessionId: 'remote', role: 'researcher',
    label: 'researcher-2', providerId: identityProvider.id, agentDeviceId: 'mac-mini', status: 'done' },
  { ...baseWorker, workerId: 'normal', sessionId: 'normal', role: '普通来源',
    label: null, providerId: identityProvider.id, status: 'idle' },
  { ...baseWorker, workerId: 'legacy', sessionId: 'legacy', role: 'Unknown source',
    label: null, model: 'a-very-long-model-name-that-should-never-break-at-hyphens', status: 'idle' },
  { ...baseWorker, workerId: 'plugin', sessionId: 'plugin', role: 'Plugin worker',
    label: null, agent: 'acp', providerId: 'acp-plugin:fixture:agy', model: 'gemini-pro', effort: null, status: 'idle' },
];
const paletteProviders = [
  { ...identityProvider, id: 'spectrum', name: 'Spectrum', logoKind: 'openai-spectrum',
    models: { codex: [{ id: baseWorker.model, name: 'Astra' }] } },
  { ...identityProvider, id: 'upload', name: 'Upload', logoKind: 'openai',
    customIcon: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><style>circle{fill:#a02040}@media(prefers-color-scheme:dark){circle{fill:#ffcc44}}</style><circle cx="8" cy="8" r="7"/></svg>',
    models: { codex: [{ id: baseWorker.model, name: 'Astra' }] } },
  { ...identityProvider, id: 'plain', name: 'Plain', logoKind: 'openai' },
] as unknown as ProviderView[];
const paletteRows: WorkerInfo[] = ['developer', 'tester', 'upload', 'plain'].map((role, index) => ({
  ...baseWorker, workerId: role, sessionId: role, role, label: null,
  providerId: ['spectrum', 'spectrum', 'upload', 'plain'][index],
  ...(index < 2 ? { modelGroupRouteName: 'QA route' } : {}),
}));
function WorkerPaletteFixture() {
  const [selected, setSelected] = useState('tester');
  const worker = paletteRows.find(row => row.workerId === selected)!;
  return <main className="mx-auto px-2 py-4">
    <section data-testid="palette-panel" className="mx-auto w-[500px] rounded-xl border border-border/40 bg-content-area">
      <div className="flex h-8 items-center border-b border-border/40 px-3">
        <WorkerListToolbar worker={worker} workers={paletteRows} selectedWorkerId={selected}
          activeWorkerCount={paletteRows.length} softLimit={6} hardLimit={8} clearAttentionWhenVisible={false}
          onSwitchFocus={setSelected} onOpenCreate={() => {}} onEditWorker={() => {}} onArchiveWorker={() => {}} />
      </div>
    </section>
    <button type="button" onClick={() => {
      const theme = themeService.getCurrentTheme()!;
      themeService.applyTheme({ ...theme, colors: { ...theme.colors, 'accent-cta-bg':
        theme.type === 'dark' ? 'rgb(255 255 255 / 8%)' : 'rgb(0 0 0 / 8%)' } });
    }}>Translucent selection</button>
  </main>;
}

function WorkerIdentityFixture({ narrow }: { narrow: boolean }) {
  const [selected, setSelected] = useState('managed');
  useEffect(() => {
    markWorkerAttention('remote');
    addSessionAttention('normal', 'error');
    addSessionAttention('legacy', 'awaiting');
    return () => {
      clearWorkerAttention('remote');
      clearSessionAttention('normal', { intent: 'explicit' });
      clearSessionAttention('legacy', { intent: 'explicit' });
    };
  }, []);
  const worker = identityRows.find(row => row.workerId === selected)!;
  return (
    <main className="mx-auto px-2 py-4">
      <section data-testid="identity-panel" style={{ width: narrow ? 203 : 360, height: 460 }}
        className="mx-auto overflow-hidden rounded-xl border border-border/40 bg-content-area">
        <div className="flex h-8 items-center border-b border-border/40 px-3">
          <WorkerListToolbar worker={worker} workers={identityRows} selectedWorkerId={selected}
            activeWorkerCount={identityRows.length} softLimit={6} hardLimit={8} clearAttentionWhenVisible={false}
            onSwitchFocus={setSelected} onOpenCreate={() => {}} onEditWorker={() => {}} onArchiveWorker={() => {}} />
        </div>
      </section>
      <div data-testid="identity-remote-composer" className="mx-auto mt-3 flex w-fit">
        <ModelSelector purpose="chat" modelId={baseWorker.model} currentProviderId={identityProvider.id}
          agentKind="codex" actualRoute effort="high"
          agentDevice={{ deviceId: 'mac-mini', name: 'Mac mini' }}
          onModelChange={() => {}} onEffortChange={() => {}} />
      </div>
    </main>
  );
}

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
        workingDir: '/projects/model-routing',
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
  host: (ctx) => {
    const owner = getDataOwnerGeneration();
    const providers = ctx.case === 'worker-palette' ? paletteProviders : [identityProvider];
    commitProvidersSnapshot(beginProvidersRefresh(), {
      dataOwnerId: owner.dataOwnerId, ownerGeneration: owner.generation,
      providers, providerOrder: providers.map(provider => provider.id),
    });
    return {
    deviceLink: {
      invoke: async (_device: string, channel: string, args: unknown[]) => {
        if (channel === 'maker:provider:list') return { providers: [identityProvider] };
        if (channel === 'local-db:sessions:get' && args[0] === 'actual-regression' && ctx.case !== 'worker-information-offline') {
          return { id: 'actual-regression', workspaceKind: 'project', projectDir: '/projects/model-routing' };
        }
        throw new Error('Unsupported fixture catalogue channel');
      },
    },
    maker: {
      getModelContextLimit: async () => ({ limit: 272000, isCustomized: false }),
      onProvidersChanged: () => () => {},
      listAvailableAgents: async () => ['codex'],
      getCapabilities: async () => ({ availableModels: [], hasFastMode: false, effortLevels: [], permissionModes: [] }),
      listProviders: async () => ({ dataOwnerId: owner.dataOwnerId, ownerGeneration: owner.generation,
        providers, providerOrder: providers.map(provider => provider.id) }),
      listPluginEngines: async () => [{
        key: 'fixture:agy', providerId: 'acp-plugin:fixture:agy', ghostId: 'fixture', harnessId: 'agy',
        name: 'Antigravity', iconDataUrl: ANTIGRAVITY_MARK_DATA_URL, availability: { state: 'available' }, models: [],
      }],
      onPluginEnginesChanged: () => () => {},
    },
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
            : id.startsWith('researcher') ? 'xd-litellm' : identityRows.some(row => row.sessionId === id) ? 'worker-demo' : null;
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
  }; },
  render: (ctx) => {
    if (ctx.case === 'worker-palette') {
      localStorage.setItem('orca-worker-list-layout-v1', 'tabs');
      return <WorkerPaletteFixture />;
    }
    if (ctx.case.startsWith('worker-model-identity')) {
      localStorage.setItem('orca-worker-list-layout-v1', 'tabs');
      return <WorkerIdentityFixture narrow={ctx.case.endsWith('narrow')} />;
    }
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

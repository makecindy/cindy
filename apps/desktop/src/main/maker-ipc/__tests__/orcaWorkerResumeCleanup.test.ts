import { readFileSync } from 'node:fs';

import type { Catalog } from '@cindy/model-providers';
import ts from 'typescript';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mockReadModelContextLimit = vi.fn<
  (agent: string, providerId: string, modelId: string, agentDeviceId?: string) => number | null
>(() => null);
const mockReadModelCompactionPct = vi.fn<
  (providerId: string, modelId: string, agentDeviceId?: string) => number | null
>(() => null);

vi.mock('../../maker-host/model-context-limit-store.js', () => ({
  readModelContextLimit: (agent: string, providerId: string, modelId: string, agentDeviceId?: string) =>
    mockReadModelContextLimit(agent, providerId, modelId, agentDeviceId),
  readModelCompactionPct: (providerId: string, modelId: string, agentDeviceId?: string) =>
    mockReadModelCompactionPct(providerId, modelId, agentDeviceId),
}));

import { createSessionContextBudget } from '../../maker-host/sessionContextBudgetCore';

describe('resumeOrcaWorkerSessionIfMissing runtime cleanup', () => {
  const source = readFileSync(new URL('../register.ts', import.meta.url), 'utf8');
  const fnStart = source.indexOf('  async function resumeOrcaWorkerSessionIfMissing(');
  const fnEnd = source.indexOf('  const orcaWorkerResumeScheduler = createOrcaWorkerResumeScheduler({', fnStart);
  if (fnStart < 0 || fnEnd <= fnStart) throw new Error('resumeOrcaWorkerSessionIfMissing not found');
  const fnSource = source.slice(fnStart, fnEnd);

  interface Overrides {
    cancelledAt?: 'pre' | 'post' | null;
    sessionStatus?: string;
    sessionStatusAfterBoot?: string;
    stagedSelection?: boolean;
  }

  function createRuntime(overrides: Overrides = {}) {
    const { cancelledAt = null, sessionStatus = 'active', sessionStatusAfterBoot, stagedSelection = false } = overrides;
    const closeSession = vi.fn(async () => undefined);
    const bootstrapSession = vi.fn(async (opts: { id: string }) => {
      booted = true;
      return { session: { id: opts.id } };
    });
    const markOrcaRoleIfNeeded = vi.fn(async () => undefined);
    let booted = false;
    const isCancelled = vi.fn(() => {
      if (cancelledAt === 'pre') return true;
      return cancelledAt === 'post' && booted;
    });
    let statusReads = 0;
    const readStatus = () => {
      statusReads += 1;
      if (statusReads === 1) return sessionStatus;
      return sessionStatusAfterBoot ?? sessionStatus;
    };
    const bindings = {
      maker: { getSession: () => undefined, closeSession },
      getDbClient: () => ({
        drizzle: {
          select: () => ({
            from: () => ({
              where: () => ({
                limit: async () => [
                  { id: 'worker-session-1', status: readStatus(), orcaRole: 'worker' },
                ],
              }),
            }),
          }),
        },
      }),
      sessions: { status: 'status' },
      eq: () => ({}),
      readSessionExtraDirsFromDb: async () => [],
      readSessionWritableDirsFromDb: async () => [],
      buildCreateOptsWithStderr: (opts: Record<string, unknown>) => opts,
      dbToMakerAgentKind: (value: unknown) => value,
      dbToMakerEngineKind: (value: unknown) => value,
      isPluginEngineKind: (value: unknown) => value === 'acp',
      permissionModeOrAsk: (value: unknown) => value,
      directoryGrantsForRuntime: () => ({}),
      ensureRemoteReadyForSessionStart: async () => undefined,
      getActiveCatalog: () => undefined,
      applySessionContextWindowBudgetToCreateOpts: async () => undefined,
      bootstrapSession,
      markOrcaRoleIfNeeded,
      agentSwitchPending: {
        get: () => (stagedSelection ? { targetAgentKind: 'claude-code', model: 'next', providerId: 'gateway' } : undefined),
      },
      log: { info: vi.fn(), warn: vi.fn() },
    };
    const js = ts.transpileModule(`${fnSource}\nreturn resumeOrcaWorkerSessionIfMissing;`, {
      compilerOptions: { target: ts.ScriptTarget.ES2022 },
    }).outputText;
    const resume = new Function(...Object.keys(bindings), js)(...Object.values(bindings)) as (
      target: { id: string; teamId: string; leadSessionId: string; sessionId: string },
      assertCurrentFn?: () => Promise<void>,
      isCancelledFn?: () => boolean,
    ) => Promise<boolean>;
    const target = {
      id: 'worker-1',
      teamId: 'team-1',
      leadSessionId: 'lead-1',
      sessionId: 'worker-session-1',
    };
    return { resume, target, closeSession, bootstrapSession, markOrcaRoleIfNeeded, isCancelled };
  }

  it('closes the freshly booted session and rethrows when authority is revoked mid-boot', async () => {
    const { resume, target, closeSession, bootstrapSession, markOrcaRoleIfNeeded } =
      createRuntime();
    const assertCurrent = vi.fn(async () => {
      if (assertCurrent.mock.calls.length === 3) throw new Error('Revoked');
    });

    await expect(resume(target, assertCurrent)).rejects.toThrow('Revoked');

    expect(bootstrapSession).toHaveBeenCalledTimes(1);
    expect(closeSession).toHaveBeenCalledWith('worker-session-1');
    expect(markOrcaRoleIfNeeded).not.toHaveBeenCalled();
  });

  it('closes the freshly booted session and returns false when cancelled after bootstrap', async () => {
    const { resume, target, closeSession, markOrcaRoleIfNeeded, isCancelled } = createRuntime({
      cancelledAt: 'post',
    });

    await expect(resume(target, undefined, isCancelled)).resolves.toBe(false);

    expect(closeSession).toHaveBeenCalledWith('worker-session-1');
    expect(markOrcaRoleIfNeeded).not.toHaveBeenCalled();
  });

  it('never boots when the resume is cancelled before the cold start', async () => {
    const { resume, target, closeSession, bootstrapSession, isCancelled } = createRuntime({
      cancelledAt: 'pre',
    });

    await expect(resume(target, undefined, isCancelled)).resolves.toBe(false);

    expect(bootstrapSession).not.toHaveBeenCalled();
    expect(closeSession).not.toHaveBeenCalled();
  });

  it('closes the freshly booted session and returns false when the session was archived mid-boot', async () => {
    const { resume, target, closeSession, markOrcaRoleIfNeeded } = createRuntime({
      sessionStatus: 'active',
      sessionStatusAfterBoot: 'archived',
    });

    await expect(resume(target)).resolves.toBe(false);

    expect(closeSession).toHaveBeenCalledWith('worker-session-1');
    expect(markOrcaRoleIfNeeded).not.toHaveBeenCalled();
  });

  it('never boots when the session is already archived before the cold start', async () => {
    const { resume, target, closeSession, bootstrapSession } = createRuntime({
      sessionStatus: 'archived',
    });

    await expect(resume(target)).resolves.toBe(false);

    expect(bootstrapSession).not.toHaveBeenCalled();
    expect(closeSession).not.toHaveBeenCalled();
  });

  it('does not boot the old route while a route choice is staged', async () => {
    const { resume, target, bootstrapSession } = createRuntime({ stagedSelection: true });

    await expect(resume(target)).resolves.toBe(false);

    expect(bootstrapSession).not.toHaveBeenCalled();
  });

  it('keeps the runtime on the healthy path', async () => {
    const { resume, target, closeSession, markOrcaRoleIfNeeded } = createRuntime();

    await expect(
      resume(
        target,
        async () => undefined,
        () => false,
      ),
    ).resolves.toBe(true);

    expect(markOrcaRoleIfNeeded).toHaveBeenCalledWith('worker-session-1', 'worker');
    expect(closeSession).not.toHaveBeenCalled();
  });

  describe('context window budget preservation on resume', () => {
    const localCatalog: Pick<Catalog, 'providers'> = {
      providers: [
        {
          id: 'xd',
          name: 'Local Default',
          kind: 'builtin',
          routing: { codex: {} },
          models: {
            codex: [
              {
                id: 'gpt-6.3-astra',
                name: 'Astra',
                contextWindow: 272_000,
                contextWindowMax: 1_000_000,
                contextWindowVerified: true,
              },
            ],
          },
        } as unknown as Catalog['providers'][number],
        {
          id: 'custom-1m',
          name: 'Local Custom',
          kind: 'user',
          routing: { codex: {} },
          models: {
            codex: [
              {
                id: 'gpt-6.3-astra',
                name: 'Astra',
                contextWindow: 536_000,
                contextWindowMax: 1_000_000,
                contextWindowVerified: true,
              },
            ],
          },
        } as unknown as Catalog['providers'][number],
      ],
    };

    beforeEach(() => {
      mockReadModelContextLimit.mockReset();
      mockReadModelCompactionPct.mockReset();
      mockReadModelContextLimit.mockImplementation((_agent, providerId, _modelId, agentDeviceId) =>
        !agentDeviceId && providerId === 'xd' ? 272_000 : null,
      );
      mockReadModelCompactionPct.mockReturnValue(null);
    });

    async function resumeWithRealBudget(rowOverrides: {
      agentKind?: string;
      model?: string;
      providerId?: string | null;
      agentDeviceId?: string | null;
      remoteHostId?: string | null;
      bootstrapAssignedAgentDeviceId?: string | null;
    }, storedBudget: number | null) {
      const row = {
        id: 'worker-session-1',
        status: 'active',
        orcaRole: 'worker',
        agentKind: rowOverrides.agentKind ?? 'codex',
        model: rowOverrides.model ?? 'gpt-6.3-astra',
        providerId: rowOverrides.providerId ?? 'xd',
        agentDeviceId: rowOverrides.agentDeviceId ?? null,
        remoteHostId: rowOverrides.remoteHostId ?? null,
        workingDir: '/workspace/proj',
        sdkSessionId: 'sdk-1',
      };
      const budget = createSessionContextBudget({
        resolveContextProviderId: (_catalog, _agent, providerId) => providerId ?? 'xd',
        readSessionContextWindowBudget: () => storedBudget,
        logger: { warn: vi.fn() },
      });
      let preBootstrapBudget: unknown;
      let bootedOpts: (Parameters<typeof budget.applySessionContextWindowBudgetToCreateOpts>[1] & Record<string, unknown>) | undefined;
      const bootstrapSession = vi.fn(async (opts: Parameters<typeof budget.applySessionContextWindowBudgetToCreateOpts>[1] & Record<string, unknown>) => {
        preBootstrapBudget = opts.contextWindowBudget;
        if (opts.agentDeviceId === undefined && !opts.remoteHostId && row.agentDeviceId) {
          opts.agentDeviceId = row.agentDeviceId;
        }
        if (rowOverrides.bootstrapAssignedAgentDeviceId !== undefined) {
          opts.agentDeviceId = rowOverrides.bootstrapAssignedAgentDeviceId;
        }
        if (opts.providerId === undefined) opts.providerId = row.providerId;
        await budget.applySessionContextWindowBudgetToCreateOpts(row.id, opts, localCatalog);
        bootedOpts = { ...opts };
        return { session: { id: row.id } };
      });
      const bindings = {
        maker: { getSession: () => undefined, closeSession: vi.fn(async () => undefined) },
        getDbClient: () => ({
          drizzle: {
            select: () => ({
              from: () => ({
                where: () => ({
                  limit: async () => [row],
                }),
              }),
            }),
          },
        }),
        sessions: { id: 'id', status: 'status' },
        eq: () => ({}),
        readSessionExtraDirsFromDb: async () => [],
        readSessionWritableDirsFromDb: async () => [],
        buildCreateOptsWithStderr: (opts: Record<string, unknown>) => opts,
        dbToMakerAgentKind: (value: unknown) => value,
        dbToMakerEngineKind: (value: unknown) => value,
        isPluginEngineKind: (value: unknown) => value === 'acp',
        permissionModeOrAsk: (value: unknown) => value,
        directoryGrantsForRuntime: () => ({}),
        ensureRemoteReadyForSessionStart: async () => undefined,
        getActiveCatalog: () => localCatalog,
        applySessionContextWindowBudgetToCreateOpts: budget.applySessionContextWindowBudgetToCreateOpts,
        bootstrapSession,
        markOrcaRoleIfNeeded: vi.fn(async () => undefined),
        agentSwitchPending: { get: () => undefined },
        log: { info: vi.fn(), warn: vi.fn() },
      };
      const js = ts.transpileModule(`${fnSource}\nreturn resumeOrcaWorkerSessionIfMissing;`, {
        compilerOptions: { target: ts.ScriptTarget.ES2022 },
      }).outputText;
      const resume = new Function(...Object.keys(bindings), js)(...Object.values(bindings)) as (
        target: { id: string; teamId: string; leadSessionId: string; sessionId: string },
      ) => Promise<boolean>;
      await expect(resume({
        id: 'worker-1',
        teamId: 'team-1',
        leadSessionId: 'lead-1',
        sessionId: row.id,
      })).resolves.toBe(true);
      expect(preBootstrapBudget).toBeUndefined();
      return bootedOpts!;
    }

    it.each(['share:team', 'device-mac-studio'])(
      'preserves a 536K saved budget for remote executor %s instead of clamping to the local 272K limit',
      async (agentDeviceId) => {
        const opts = await resumeWithRealBudget({ agentDeviceId, providerId: 'xd' }, 536_000);
        expect(opts.agentDeviceId).toBe(agentDeviceId);
        expect(opts.providerId).toBe('xd');
        expect(opts.contextWindowBudget).toBe(536_000);
      },
    );

    it('preserves a 536K saved budget when provider group assignment routes a worker to a shared provider during bootstrap', async () => {
      const opts = await resumeWithRealBudget(
        { agentDeviceId: null, providerId: 'xd', bootstrapAssignedAgentDeviceId: 'share:team' },
        536_000,
      );
      expect(opts.agentDeviceId).toBe('share:team');
      expect(opts.contextWindowBudget).toBe(536_000);
    });

    it('uses the persisted provider route for local workers and still enforces local limits on the local default route', async () => {
      const customOpts = await resumeWithRealBudget({ agentDeviceId: null, providerId: 'custom-1m' }, 536_000);
      expect(customOpts.providerId).toBe('custom-1m');
      expect(customOpts.contextWindowBudget).toBe(536_000);

      const defaultOpts = await resumeWithRealBudget({ agentDeviceId: null, providerId: 'xd' }, 536_000);
      expect(defaultOpts.providerId).toBe('xd');
      expect(defaultOpts.contextWindowBudget).toBe(272_000);
    });

    it('does not forward agentDeviceId when resuming an SSH remote-host worker', async () => {
      const sshOpts = await resumeWithRealBudget(
        { agentDeviceId: 'share:team', remoteHostId: 'ssh-host', providerId: 'xd' },
        536_000,
      );
      expect(sshOpts.agentDeviceId).toBeUndefined();
      expect(sshOpts.contextWindowBudget).toBe(272_000);
    });
  });
});

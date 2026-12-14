import { readFileSync } from 'node:fs';

import ts from 'typescript';
import { describe, expect, it, vi } from 'vitest';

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
});

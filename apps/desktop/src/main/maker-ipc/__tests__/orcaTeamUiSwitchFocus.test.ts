import { readFileSync } from 'node:fs';
import Database from 'better-sqlite3';
import ts from 'typescript';
import { describe, expect, it, vi } from 'vitest';
import {
  getDeviceLinkInvokeContext,
  runDeviceLinkInvokeContext,
  runOutsideDeviceLinkInvokeContext,
} from '../../device-link/invoke-context.js';
import { memberWriter, type MemberFence } from '../../device-link/memberWriteFence.js';
import { createDbClientForHandle } from '../../localDb/client/createDbClientForHandle.js';
import { clearCurrentDbClient, getCurrentDbClientSnapshot, setCurrentDbClient } from '../../localDb/client/current.js';
import { memberFenceVersion } from '../../localDb/orcaMemberFence.js';
import type { OrcaWorkerRecord } from '../../localDb/orcaTeamStore.js';
import { MAKER_INVOKE, MAKER_PUSH } from '../channels.js';
import { createEmbeddedMemberRoleWriter } from '../orcaEmbeddedMemberRoleCore.js';
import { registerOrcaTeamUiHandlers } from '../orcaTeamUiHandlers.js';
import { createOrcaWorkerResumeScheduler } from '../orcaWorkerResumeScheduler.js';
import { IpcHarness } from './helpers/ipcHarness.js';

function makeIdleWorker(): OrcaWorkerRecord {
  return {
    id: 'worker-1',
    teamId: 'team-1',
    leadSessionId: 'lead-1',
    sessionId: 'worker-session-1',
    role: 'developer',
    label: 'builder',
    worktreeBranch: null,
    status: 'idle',
    focused: false,
    idleSince: '2026-12-10T00:00:00.000Z',
    createdAt: '2026-12-10T00:00:00.000Z',
    updatedAt: '2026-12-10T00:00:00.000Z',
    session: {
      id: 'worker-session-1',
      title: 'builder',
      agentKind: 'codex',
      workingDir: '/workspace/demo',
      model: 'gpt-5',
      effort: 'medium',
      permissionMode: 'auto',
      fastMode: false,
    },
  };
}

describe('embedded maker:worker:switch-focus member authority on idle worker resume', () => {
  it('passes member access to resumeFocusedWorker and refuses resume once authority is revoked', async () => {
    const harness = new IpcHarness();
    const worker = makeIdleWorker();
    const setWorkerFocus = vi.fn(async () => {});
    const broadcastWorkerChanged = vi.fn();
    let authorized = true;
    const assertOrcaMemberAccess = vi.fn(() => {
      if (!authorized) throw new Error('[PERMISSION_DENIED] Member authority changed');
    });
    const resumeRuns: Array<{ sessionId: string }> = [];
    const resumeErrors: unknown[] = [];
    let releaseLock = Promise.withResolvers<void>();
    let lockEntered = Promise.withResolvers<void>();
    const scheduler = createOrcaWorkerResumeScheduler<OrcaWorkerRecord>({
      resume: async (target, _cancelled, assertCurrent, assertStartup) => {
        await assertCurrent?.();
        assertStartup?.();
        resumeRuns.push({ sessionId: target.sessionId });
        return true;
      },
      withSessionLock: async (_sessionId, task) => {
        lockEntered.resolve();
        await releaseLock.promise;
        return task();
      },
    });
    registerOrcaTeamUiHandlers(harness, {
      listWorkersByLead: async () => [worker],
      setWorkerFocus,
      resumeFocusedWorker: (target: OrcaWorkerRecord, assertAccess?: () => void) => {
        scheduler.requestInBackground(
          target,
          err => { resumeErrors.push(err); },
          {
            ...(assertAccess ? { assertStartup: assertAccess } : {}),
            assertCurrent: async () => { assertAccess?.(); },
          },
        );
      },
      broadcastWorkerChanged,
    } as unknown as Parameters<typeof registerOrcaTeamUiHandlers>[1]);

    await runDeviceLinkInvokeContext(
      { controllerDeviceId: 'phone', channel: MAKER_INVOKE.WORKER_SWITCH_FOCUS, assertOrcaMemberAccess },
      () => harness.invoke(MAKER_INVOKE.WORKER_SWITCH_FOCUS, {
        leadSessionId: 'lead-1',
        workerIdOrLabel: 'worker-1',
      }),
    );
    await lockEntered.promise;
    authorized = false;
    releaseLock.resolve();
    await vi.waitFor(() => expect(resumeErrors).toHaveLength(1));
    expect(String(resumeErrors[0])).toContain('PERMISSION_DENIED');
    expect(resumeRuns).toEqual([]);

    authorized = true;
    releaseLock = Promise.withResolvers<void>();
    lockEntered = Promise.withResolvers<void>();
    await runDeviceLinkInvokeContext(
      { controllerDeviceId: 'phone', channel: MAKER_INVOKE.WORKER_SWITCH_FOCUS, assertOrcaMemberAccess },
      () => harness.invoke(MAKER_INVOKE.WORKER_SWITCH_FOCUS, {
        leadSessionId: 'lead-1',
        workerIdOrLabel: 'worker-1',
      }),
    );
    await lockEntered.promise;
    releaseLock.resolve();
    await vi.waitFor(() => expect(resumeRuns).toEqual([{ sessionId: 'worker-session-1' }]));
  });

  it('does not invoke resumeFocusedWorker when authority fails right after focus write', async () => {
    const harness = new IpcHarness();
    const worker = makeIdleWorker();
    const resumeFocusedWorker = vi.fn();
    let authorized = true;
    const assertOrcaMemberAccess = vi.fn(() => {
      if (!authorized) throw new Error('[PERMISSION_DENIED] Member authority changed');
    });
    registerOrcaTeamUiHandlers(harness, {
      listWorkersByLead: async () => [worker],
      setWorkerFocus: async (_teamId: string, _workerId: string, _leadId?: string, check?: () => void) => {
        check?.();
        authorized = false;
      },
      resumeFocusedWorker,
      broadcastWorkerChanged: vi.fn(),
    } as unknown as Parameters<typeof registerOrcaTeamUiHandlers>[1]);

    await expect(
      runDeviceLinkInvokeContext(
        { controllerDeviceId: 'phone', channel: MAKER_INVOKE.WORKER_SWITCH_FOCUS, assertOrcaMemberAccess },
        () => harness.invoke(MAKER_INVOKE.WORKER_SWITCH_FOCUS, {
          leadSessionId: 'lead-1',
          workerIdOrLabel: 'worker-1',
        }),
      ),
    ).rejects.toThrow('PERMISSION_DENIED');
    expect(resumeFocusedWorker).not.toHaveBeenCalled();
  });

  it.each([
    'revoked-after-last-resume-check',
    'revoked-via-sql-fence-detached-als',
    'authorized-detached-als',
    'notification-refresh-throws-after-commit',
    'missing-fence-detached-als',
  ] as const)(
    'routes switch-focus worker resume role marking through fenced orca.markMemberRole (%s)',
    async scenario => {
      const registerSource = readFileSync(new URL('../register.ts', import.meta.url), 'utf8');
      const markSource = registerSource.match(/  async function markOrcaRoleIfNeeded\([\s\S]*?\n  \}/)?.[0];
      const resumeStart = registerSource.indexOf('  async function resumeOrcaWorkerSessionIfMissing(');
      const resumeEnd = registerSource.indexOf('  const orcaWorkerResumeScheduler = createOrcaWorkerResumeScheduler({', resumeStart);
      const bindingStart = registerSource.indexOf('    resumeFocusedWorker: (target, assertAccess) =>');
      const bindingEnd = registerSource.indexOf('    broadcastWorkerChanged:', bindingStart);
      if (!markSource || resumeStart < 0 || resumeEnd <= resumeStart || bindingStart < 0 || bindingEnd <= bindingStart) {
        throw new Error('register.ts worker resume role marking source missing');
      }
      const resumeSource = registerSource.slice(resumeStart, resumeEnd);
      const resumeFocusedBindingSource = registerSource.slice(bindingStart, bindingEnd).replace(/,\s*$/, '');

      const db = new Database(':memory:');
      db.exec(`
        CREATE TABLE migration_meta (key TEXT PRIMARY KEY, value TEXT);
        CREATE TABLE sessions (id TEXT PRIMARY KEY, status TEXT NOT NULL, source TEXT NOT NULL, orca_role TEXT);
        CREATE TABLE orca_teams (id TEXT PRIMARY KEY, lead_session_id TEXT NOT NULL, status TEXT NOT NULL);
        CREATE TABLE orca_workers (id TEXT PRIMARY KEY, team_id TEXT NOT NULL, session_id TEXT NOT NULL);
      `);
      db.prepare('INSERT INTO migration_meta(key, value) VALUES (?, ?), (?, ?)').run(
        'orca-member:remote-control',
        'allow:1',
        'orca-member:controller:phone',
        'allow:1',
      );
      db.prepare("INSERT INTO sessions(id, status, source, orca_role) VALUES ('lead-1', 'active', 'manual', 'lead'), ('worker-session-1', 'active', 'manual', NULL)").run();
      db.prepare("INSERT INTO orca_teams(id, lead_session_id, status) VALUES ('team-1', 'lead-1', 'active')").run();
      db.prepare("INSERT INTO orca_workers(id, team_id, session_id) VALUES ('worker-1', 'team-1', 'worker-session-1')").run();
      const client = createDbClientForHandle({ db, drizzle: {} as never });
      const fence: MemberFence = {
        peerKey: 'orca-member:controller:phone',
        version: memberFenceVersion(db, 'orca-member:controller:phone'),
      };
      const observedFences: Array<MemberFence | undefined> = [];
      const originalTx = client.tx.bind(client);
      const txSpy = vi.spyOn(client, 'tx').mockImplementation(((...args: Parameters<typeof client.tx>) => {
        if (args[0] === 'orca.markMemberRole') observedFences.push(memberWriter.getStore());
        return originalTx(...args);
      }) as typeof client.tx);
      const setSessionOrcaRole = vi.fn(async () => {});
      const closeSession = vi.fn(async () => {});
      const broadcastSessionPatched = vi.fn();
      const broadcastToAllWindows = vi.fn();
      const markKnownOrcaWorkerSession = vi.fn();
      let authorized = true;
      const assertOrcaMemberAccess = vi.fn(() => {
        if (!authorized) throw new Error('[PERMISSION_DENIED] Member authority changed');
      });
      let statusReads = 0;
      const detachedAls = scenario !== 'revoked-after-last-resume-check';
      const resumeErrors: unknown[] = [];
      const resumeSettled = Promise.withResolvers<void>();
      let sawDetachedAls = false;
      let resumeOrcaWorkerSessionIfMissing!: (
        target: OrcaWorkerRecord,
        assertCurrent?: () => Promise<void>,
        isCancelled?: () => boolean,
        assertStartup?: () => void,
        memberFence?: MemberFence,
      ) => Promise<boolean>;
      const scheduler = createOrcaWorkerResumeScheduler<OrcaWorkerRecord>({
        resume: async (target, isCancelled, assertCurrent, assertStartup, memberFence) => {
          try {
            if (detachedAls) {
              sawDetachedAls = memberWriter.getStore() === undefined && getDeviceLinkInvokeContext() === null;
            }
            return await resumeOrcaWorkerSessionIfMissing(
              target,
              assertCurrent,
              isCancelled,
              assertStartup,
              memberFence,
            );
          } finally {
            resumeSettled.resolve();
          }
        },
        withSessionLock: async (_sessionId, task) => (detachedAls
          ? runOutsideDeviceLinkInvokeContext(() => memberWriter.exit(() => task()))
          : task()),
      });
      const bindings = {
        getCurrentDbClientSnapshot,
        getDeviceLinkInvokeContext,
        assertSessionCreationCurrent: () => {},
        assertReviewSettingsUnlocked: async () => {},
        memberWriter,
        createEmbeddedMemberRoleWriter,
        markKnownOrcaWorkerSession,
        getAgentIslandService: () => (scenario === 'notification-refresh-throws-after-commit'
          ? { handleNotificationMuteChanged: () => { throw new Error('notification refresh failed'); } }
          : undefined),
        broadcastSessionPatched,
        broadcastToAllWindows,
        MAKER_PUSH,
        setSessionOrcaRole,
        maker: { getSession: () => undefined, closeSession },
        getDbClient: () => ({
          drizzle: {
            select: () => ({
              from: () => ({
                where: () => ({
                  limit: async () => {
                    statusReads += 1;
                    if (statusReads === 2) {
                      if (scenario === 'revoked-after-last-resume-check') {
                        authorized = false;
                      } else if (scenario === 'revoked-via-sql-fence-detached-als') {
                        db.prepare('INSERT OR REPLACE INTO migration_meta(key, value) VALUES (?, ?)').run(
                          'orca-member:controller:phone',
                          'deny:2',
                        );
                      }
                    }
                    return [{ id: 'worker-session-1', status: 'active', orcaRole: null }];
                  },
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
        dbToMakerEngineKind: (value: unknown) => value,
        isPluginEngineKind: () => false,
        permissionModeOrAsk: (value: unknown) => value,
        directoryGrantsForRuntime: () => ({}),
        ensureRemoteReadyForSessionStart: async () => undefined,
        getActiveCatalog: () => undefined,
        applySessionContextWindowBudgetToCreateOpts: async () => undefined,
        bootstrapSession: async (opts: { id: string }, assertStartup?: () => void) => {
          assertStartup?.();
          return { session: { id: opts.id } };
        },
        agentSwitchPending: { get: () => undefined },
        orcaWorkerResumeScheduler: {
          requestInBackground: (
            target: OrcaWorkerRecord,
            onError: (err: unknown) => void,
            opts?: Parameters<typeof scheduler.requestInBackground>[2],
          ) => {
            scheduler.requestInBackground(target, err => {
              resumeErrors.push(err);
              onError(err);
            }, opts);
          },
        },
        log: { info: vi.fn(), warn: vi.fn() },
      };
      const compiled = ts.transpileModule(
        `${markSource}\n${resumeSource}\nreturn { resumeOrcaWorkerSessionIfMissing, ${resumeFocusedBindingSource} };`,
        { compilerOptions: { target: ts.ScriptTarget.ES2022 } },
      ).outputText;
      const runtime = new Function(...Object.keys(bindings), compiled)(...Object.values(bindings)) as {
        resumeOrcaWorkerSessionIfMissing: typeof resumeOrcaWorkerSessionIfMissing;
        resumeFocusedWorker: (target: OrcaWorkerRecord, assertAccess?: () => void) => void;
      };
      resumeOrcaWorkerSessionIfMissing = runtime.resumeOrcaWorkerSessionIfMissing;

      const harness = new IpcHarness();
      const worker = makeIdleWorker();
      registerOrcaTeamUiHandlers(harness, {
        listWorkersByLead: async () => [worker],
        setWorkerFocus: async () => {},
        resumeFocusedWorker: runtime.resumeFocusedWorker,
        broadcastWorkerChanged: vi.fn(),
      } as unknown as Parameters<typeof registerOrcaTeamUiHandlers>[1]);

      setCurrentDbClient(client, 'switch-focus-user');
      try {
        const invokeSwitchFocus = () => harness.invoke(MAKER_INVOKE.WORKER_SWITCH_FOCUS, {
          leadSessionId: 'lead-1',
          workerIdOrLabel: 'worker-1',
        });
        await runDeviceLinkInvokeContext(
          { controllerDeviceId: 'phone', channel: MAKER_INVOKE.WORKER_SWITCH_FOCUS, assertOrcaMemberAccess },
          () => (scenario === 'missing-fence-detached-als' ? invokeSwitchFocus() : memberWriter.run(fence, invokeSwitchFocus)),
        );
        await resumeSettled.promise;
        await vi.waitFor(() => {
          if (scenario === 'authorized-detached-als' || scenario === 'notification-refresh-throws-after-commit') {
            expect(txSpy).toHaveBeenCalledWith('orca.markMemberRole', { sessionId: 'worker-session-1', role: 'worker' }, [], expect.any(Function));
          } else {
            expect(resumeErrors).toHaveLength(1);
          }
        });
        expect(setSessionOrcaRole).not.toHaveBeenCalled();
        if (detachedAls) expect(sawDetachedAls).toBe(true);
        const storedRole = (db.prepare('SELECT orca_role FROM sessions WHERE id = ?').pluck().get('worker-session-1') as string | null);
        if (scenario === 'authorized-detached-als' || scenario === 'notification-refresh-throws-after-commit') {
          expect(resumeErrors).toEqual([]);
          expect(observedFences).toEqual([fence]);
          expect(storedRole).toBe('worker');
          expect(closeSession).not.toHaveBeenCalled();
          expect(markKnownOrcaWorkerSession).toHaveBeenCalledTimes(1);
          expect(markKnownOrcaWorkerSession).toHaveBeenCalledWith('worker-session-1');
          expect(broadcastSessionPatched).toHaveBeenCalledTimes(1);
          expect(broadcastSessionPatched).toHaveBeenCalledWith('worker-session-1', { orcaRole: 'worker' }, expect.any(Object));
          expect(broadcastToAllWindows).toHaveBeenCalledTimes(1);
          expect(broadcastToAllWindows).toHaveBeenCalledWith(
            MAKER_PUSH.ORCA_WORKER_CHANGED,
            { leadSessionId: 'lead-1' },
            expect.any(Object),
          );
        } else if (scenario === 'missing-fence-detached-als') {
          expect(String(resumeErrors[0])).toContain('ACCESS_REVOKED');
          expect(txSpy).not.toHaveBeenCalled();
          expect(observedFences).toEqual([]);
          expect(storedRole).toBeNull();
          expect(closeSession).toHaveBeenCalledWith('worker-session-1');
          expect(markKnownOrcaWorkerSession).not.toHaveBeenCalled();
          expect(broadcastSessionPatched).not.toHaveBeenCalled();
          expect(broadcastToAllWindows).not.toHaveBeenCalled();
        } else {
          expect(String(resumeErrors[0])).toContain('PERMISSION_DENIED');
          expect(storedRole).toBeNull();
          expect(closeSession).toHaveBeenCalledWith('worker-session-1');
          expect(markKnownOrcaWorkerSession).not.toHaveBeenCalled();
          expect(broadcastSessionPatched).not.toHaveBeenCalled();
          expect(broadcastToAllWindows).not.toHaveBeenCalled();
          if (scenario === 'revoked-via-sql-fence-detached-als') {
            expect(txSpy).toHaveBeenCalledWith('orca.markMemberRole', { sessionId: 'worker-session-1', role: 'worker' }, [], expect.any(Function));
            expect(observedFences).toEqual([fence]);
          }
        }
      } finally {
        clearCurrentDbClient(client);
        db.close();
      }
    },
  );
});

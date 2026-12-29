type AssertCurrent = () => Promise<void>;

export type PendingWorkerArchive = { workerId: string; status: 'archive_pending' };

export interface OrcaTeamEndPorts<RecycleScope> {
  getActiveTeamByLead(id: string): Promise<{ id: string } | null>;
  getSessionOrcaRole(id: string): Promise<'lead' | 'worker' | null>;
  listWorkersByLead(id: string): Promise<Array<{ teamId: string; sessionId: string }>>;
  clearAutoBridgeState(id: string): void;
  cancelWorkerResume(id: string): void;
  getSession(id: string): { isTurnRunning?(): boolean; abort(): Promise<unknown> } | null | undefined;
  closeSession(id: string): Promise<unknown>;
  reconcileInactiveTeamWorkersForLead(id: string, assertCurrent?: AssertCurrent): Promise<string[]>;
  captureSessionRecycleScope(): RecycleScope;
  recycleSessionWorktreeForStatusChange(id: string, status: 'archived', scope: RecycleScope): Promise<unknown>;
  cleanupPendingInteractionsForSession(id: string, reason: 'orca_disable'): void;
  forgetKnownOrcaWorkerSession(id: string): void;
  markTeamEnded(id: string, status: 'completed'): Promise<void>;
  markWorkersStatusByTeam(id: string, status: 'done'): Promise<void>;
  archiveWorkersByTeam(id: string, beforeMutation?: AssertCurrent): Promise<string[]>;
  releaseEnded?(ids: string[]): Promise<unknown>;
  archiveEndedOwnedWorkers?(teamId: string, leadSessionId: string, check?: AssertCurrent): Promise<{ pendingWorkerArchives: PendingWorkerArchive[] }>;
  clearLeadOrcaRoleState(id: string, assertCurrent?: AssertCurrent, persistRole?: boolean): Promise<void>;
  log: { info(message: string, meta: Record<string, unknown>): void; warn(message: string, meta: Record<string, unknown>): void };
}

export function createOrcaTeamEnd<RecycleScope>(ports: OrcaTeamEndPorts<RecycleScope>) {
  const {
    getActiveTeamByLead, getSessionOrcaRole, listWorkersByLead, clearAutoBridgeState, cancelWorkerResume,
    getSession, closeSession, reconcileInactiveTeamWorkersForLead, captureSessionRecycleScope,
    recycleSessionWorktreeForStatusChange, cleanupPendingInteractionsForSession, forgetKnownOrcaWorkerSession,
    markTeamEnded, markWorkersStatusByTeam, archiveWorkersByTeam, releaseEnded, clearLeadOrcaRoleState, log,
  } = ports;

  return async function disableOrcaInternal(leadSessionId: string, assertCurrent?: () => Promise<void>,
    requireWorkerClosed = false): Promise<{ ok: true; pendingWorkerArchives?: PendingWorkerArchive[] }> {
    const team = await getActiveTeamByLead(leadSessionId);
    await assertCurrent?.();
    if (!team) {
      const role = await getSessionOrcaRole(leadSessionId);
      await assertCurrent?.();
      if (role === 'lead') {
        log.warn('disableOrca: no active team but lead orca_role stranded; reconciling', {
          leadSessionId,
        });
        const workerRecycleScope = captureSessionRecycleScope();
        const orphanedWorkerSessionIds = await reconcileInactiveTeamWorkersForLead(leadSessionId, assertCurrent);
        for (const sid of orphanedWorkerSessionIds) {
          await assertCurrent?.();
          await recycleSessionWorktreeForStatusChange(sid, 'archived', workerRecycleScope);
          await assertCurrent?.();
          cleanupPendingInteractionsForSession(sid, 'orca_disable');
          forgetKnownOrcaWorkerSession(sid);
        }
        if (orphanedWorkerSessionIds.length > 0) {
          log.warn('disableOrca: archived orphaned workers from non-active team(s)', {
            leadSessionId,
            count: orphanedWorkerSessionIds.length,
          });
        }
        await clearLeadOrcaRoleState(leadSessionId, assertCurrent, !requireWorkerClosed);
      } else {
        log.info('disableOrca: no active team, no-op', { leadSessionId });
      }
      return { ok: true };
    }

    const workers = await listWorkersByLead(leadSessionId);
    const activeWorkers = workers.filter((w) => w.teamId === team.id);
    for (const w of workers) {
      cancelWorkerResume(w.sessionId);
    }
    await assertCurrent?.();
    const stopWorkers = async () => {
      for (const w of activeWorkers) {
        await assertCurrent?.();
        clearAutoBridgeState(w.sessionId);
        await assertCurrent?.();
        const sess = getSession(w.sessionId);
        if (sess) {
          try {
            if (sess.isTurnRunning?.()) {
              await sess.abort();
            }
          } catch (err) {
            log.warn('disableOrca: abort failed (continuing to close)', {
              sessionId: w.sessionId,
              err: err instanceof Error ? err.message : String(err),
            });
          }
          await assertCurrent?.();
          try {
            await closeSession(w.sessionId);
          } catch (err) {
            if (requireWorkerClosed) throw err;
            log.warn('disableOrca: closeSession failed', {
              sessionId: w.sessionId,
              err: err instanceof Error ? err.message : String(err),
            });
          }
        }
        await assertCurrent?.();
        cleanupPendingInteractionsForSession(w.sessionId, 'orca_disable');
        forgetKnownOrcaWorkerSession(w.sessionId);
      }
    };
    const endTeam = async () => {
      await assertCurrent?.();
      await markTeamEnded(team.id, 'completed');
      await assertCurrent?.();
      await markWorkersStatusByTeam(team.id, 'done');
      await assertCurrent?.();
    };
    if (!requireWorkerClosed) {
      await stopWorkers();
      await endTeam();
    }
    const workerRecycleScope = captureSessionRecycleScope();
    const archivedWorkerSessionIds = await archiveWorkersByTeam(team.id, requireWorkerClosed ? async () => {
      await stopWorkers();
      await endTeam();
    } : assertCurrent);
    void releaseEnded?.(archivedWorkerSessionIds);

    await Promise.all(
      archivedWorkerSessionIds.map(async (sessionId) => {
        await assertCurrent?.();
        await recycleSessionWorktreeForStatusChange(sessionId, 'archived', workerRecycleScope);
      }),
    );

    await clearLeadOrcaRoleState(leadSessionId, assertCurrent, !requireWorkerClosed);

    log.info('disableOrca done', {
      leadSessionId,
      teamId: team.id,
      archivedCount: activeWorkers.length,
    });
    const cleanup = await ports.archiveEndedOwnedWorkers?.(team.id, leadSessionId, assertCurrent);
    return { ok: true, ...(cleanup?.pendingWorkerArchives.length ? { pendingWorkerArchives: cleanup.pendingWorkerArchives } : {}) };
  };
}

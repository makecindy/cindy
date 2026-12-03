type AssertCurrent = () => Promise<void>;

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
  clearLeadOrcaRoleState(id: string, assertCurrent?: AssertCurrent, persistRole?: boolean): Promise<void>;
  log: { info(message: string, meta: Record<string, unknown>): void; warn(message: string, meta: Record<string, unknown>): void };
}

/** End the team, close its Workers, and reconcile an interrupted end on retry. */
export function createOrcaTeamEnd<RecycleScope>(ports: OrcaTeamEndPorts<RecycleScope>) {
  const {
    getActiveTeamByLead, getSessionOrcaRole, listWorkersByLead, clearAutoBridgeState, cancelWorkerResume,
    getSession, closeSession, reconcileInactiveTeamWorkersForLead, captureSessionRecycleScope,
    recycleSessionWorktreeForStatusChange, cleanupPendingInteractionsForSession, forgetKnownOrcaWorkerSession,
    markTeamEnded, markWorkersStatusByTeam, archiveWorkersByTeam, releaseEnded, clearLeadOrcaRoleState, log,
  } = ports;

  return async function disableOrcaInternal(leadSessionId: string, assertCurrent?: () => Promise<void>,
    requireWorkerClosed = false, persistRole = !requireWorkerClosed): Promise<{ ok: true }> {
    const team = await getActiveTeamByLead(leadSessionId);
    await assertCurrent?.();
    if (!team) {
      // 没有 active team —— 但 Lead 的 orca_role 可能因为上一次关闭被中途打断而悬空成 'lead'
      // (markTeamEnded / markWorkersStatusByTeam / archiveWorkersByTeam 已落库,setSessionOrcaRole(null)
      // 还没落库就退出 / 崩溃)。renderer 的 collabEnabled 只看 orca_role,会把会话永久困在空
      // split view;若这里继续无条件 no-op,再点 X 关闭也救不回来 —— 修复逻辑被门在「必须有
      // active team」之后,坏态自锁。所以这里做幂等兜底:仍是 stranded lead 就把角色清掉,
      // 让「关闭协同」成为可靠的逃生口。
      const role = await getSessionOrcaRole(leadSessionId);
      await assertCurrent?.();
      if (role === 'lead') {
        log.warn('disableOrca: no active team but lead orca_role stranded; reconciling', {
          leadSessionId,
        });
        // 上一次关闭若在 archiveWorkersByTeam 之前被打断,team 已非 active 但 worker session 还停在
        // active + hidden + unreachable —— 一并补齐归档,否则它们会成为永远触达不到的孤儿 worker。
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
        await clearLeadOrcaRoleState(leadSessionId, assertCurrent, persistRole);
      } else {
        log.info('disableOrca: no active team, no-op', { leadSessionId });
      }
      return { ok: true };
    }

    const workers = await listWorkersByLead(leadSessionId);
    const activeWorkers = workers.filter((w) => w.teamId === team.id);
    // 先取消尚未落地的后台预热：关闭流程不等待 sendToSession 锁，若不取消，等锁中或
    // 冷启动中的 resume 会在归档之后把 worker 重新拉活（review P1）。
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
      // Drain deliveries that passed admission before the durable archive.
      // The Worker locks stay held from closing their handles through the DB write.
      await stopWorkers();
      await endTeam();
    } : assertCurrent);
    // 远端 Worker：停止那台的当前一轮并通知结束协同(任务与文件保留)；不可达的留待重连后补发。
    void releaseEnded?.(archivedWorkerSessionIds);
    await Promise.all(
      archivedWorkerSessionIds.map(async (sessionId) => {
        await assertCurrent?.();
        await recycleSessionWorktreeForStatusChange(sessionId, 'archived', workerRecycleScope);
      }),
    );

    // The confirmed archive clears its marker and role together before publishing.
    await clearLeadOrcaRoleState(leadSessionId, assertCurrent, persistRole);

    log.info('disableOrca done', {
      leadSessionId,
      teamId: team.id,
      archivedCount: activeWorkers.length,
    });
    return { ok: true };
  };
}

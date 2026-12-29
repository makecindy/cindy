import { randomUUID } from 'node:crypto';
import { withToolCallAuthority } from '../tool-call-authority.js';
import type { LiziMcpSessionContext } from '../types.js';
import { runWorkerCreationBatch } from '../xdt-helper/create_workers.js';
import { errorPayload, type ToolPayloadResult } from '../xdt-helper/_payload.js';
import { savedTeamBatchMembers, validSavedTeamSize, type SavedTeamLookup } from './savedTeamCreation.js';
import type { OrcaMcpDeps } from './server.js';

interface TemplateRequest {
  fingerprint: string;
  reply: Promise<ToolPayloadResult>;
  assertReplayCurrent?: () => void;
}

const requestsByStore = new WeakMap<object, Map<string, TemplateRequest>>();

export interface SavedTeamRequestIdentity {
  signal?: AbortSignal;
  requestId?: string | number;
  sessionId?: string;
}

export function createSavedTeamCaller(deps: OrcaMcpDeps, lookup: SavedTeamLookup, getContext: () => LiziMcpSessionContext) {
  const defaultServerInstance = randomUUID();
  return async (
    tool: 'start_team' | 'create_workers',
    args: Record<string, unknown>,
    request?: SavedTeamRequestIdentity,
    serverInstance = defaultServerInstance,
  ) => {
    const context = getContext();
    const lead = context.sessionId;
    if (!lead) return errorPayload('LEAD_NOT_SUPPORTED', '当前 MCP 调用没有绑定任务。');
    if (context.vendorOptions?.orcaRole === 'worker') {
      return errorPayload('WORKER_CANNOT_NEST', 'Worker 不能开启协同或创建其他成员。');
    }
    if (args.workers !== undefined || typeof args.saved_team_id !== 'string')
      return errorPayload('INVALID_PARAMS', 'workers 和 saved_team_id 必须且只能传一个。');
    const id = args.saved_team_id;
    const expected = typeof args.expected_revision === 'number' ? args.expected_revision : undefined;
    const mode = args.worker_permission_mode === 'auto' || args.worker_permission_mode === 'bypassPermissions'
      ? args.worker_permission_mode : undefined;
    const approveBatch = deps.approveSavedTeamBatch;
    if (!approveBatch) return errorPayload('UNSUPPORTED_CAPABILITY', '当前宿主不支持确认常用团队成员的权限。');
    const store = deps.getWorkerBatchStore?.();
    if (!store) return errorPayload('HOST_NOT_READY', '宿主尚不能记录常用团队创建批次。');
    let requests = requestsByStore.get(store);
    if (!requests) requestsByStore.set(store, requests = new Map());
    const key = request?.requestId === undefined ? randomUUID()
      : JSON.stringify([lead, context.sessionInstanceId, request.sessionId ?? serverInstance, request.requestId]);
    const fingerprint = JSON.stringify([tool, id, expected, mode]);
    const existing = requests.get(key);
    if (existing) {
      if (existing.fingerprint !== fingerprint) return errorPayload('INVALID_PARAMS', '请求 ID 已用于另一个操作。');
      try {
        existing.assertReplayCurrent?.();
        const reply = await existing.reply;
        existing.assertReplayCurrent?.();
        return reply;
      } catch {
        return errorPayload('OWNER_SCOPE_CHANGED', '任务或账号已切换，无法返回原批次。');
      }
    }

    const batchId = randomUUID();
    let entry: TemplateRequest;
    const run = async () => {
      const template = await lookup(id, expected, request?.signal);
      if (!template.ok) return errorPayload(template.errorCode, template.message);
      entry.assertReplayCurrent = template.assertReplayCurrent;
      const activeTeamId = template.activeTeamId;
      if (tool === 'start_team' && activeTeamId)
        return errorPayload('ALREADY_ENABLED', '当前协同已开启，请使用 create_workers。');
      if (tool === 'create_workers' && !activeTeamId)
        return errorPayload('NOT_FOUND', '当前没有开启协同，请使用 start_team。');
      if (!validSavedTeamSize(template.team)) return errorPayload('INVALID_PARAMS', '常用团队必须有 1–20 位成员。');
      const workers = savedTeamBatchMembers(template);
      const approval = {
        ...args, expected_revision: template.team.revision,
        workers: workers.map(worker => worker.approval),
      };
      const isTeamCurrent = () => activeTeamId ? template.isTeamCurrent(activeTeamId) : Promise.resolve(true);
      const runBatch = (teamIsCurrent: () => Promise<boolean>, teamReceipt?: Record<string, unknown>) =>
        runWorkerCreationBatch({
          sessionId: lead, createWorker: deps.createWorker,
          getWorkerBatchStore: () => store,
          requiresActiveBatchTurn: deps.requiresActiveBatchTurn,
          captureRosterReceipt: deps.captureRosterReceipt,
        }, lead, workers, { batchId, isTeamCurrent: teamIsCurrent, teamReceipt });

      return withToolCallAuthority(deps.authorizeCall, { sessionId: lead, server: 'cindy_orca', tool, args: approval }, async () => {
        const preflight = await approveBatch({
          leadSessionId: lead, batchId, teamId: activeTeamId, tool, workerPermissionMode: mode, approval,
          workers: workers.flatMap(worker => worker.templateError ? [] : [{
            label: worker.label, requestedMode: worker.requestedMode, preview: worker.approval,
          }]),
          assertCurrent: template.assertCurrent, isTeamCurrent, signal: request?.signal,
        });
        if (!preflight.ok) {
          if (preflight.errorCode === 'TEAM_ENDED_SKIPPED') return runBatch(async () => false);
          return errorPayload(preflight.errorCode, preflight.message);
        }
        if (!await isTeamCurrent()) return runBatch(async () => false);
        if (!await template.checkRevision()) return errorPayload('CONFLICT', '常用团队在确认期间发生变化，请重新读取并确认。');
        template.assertCurrent();
        for (const worker of workers) {
          if (worker.templateError) continue;
          const permissionMode = preflight.permissionByLabel.get(worker.label);
          if (!permissionMode) return errorPayload('INTERNAL', '无法确定本批成员的权限，未开启协同或创建成员。');
          worker.savedTeam = { teamId: activeTeamId ?? '', workerDialogue: worker.workerDialogue,
            ...(worker.carriedFast ? { carriedFast: worker.carriedFast } : {}), permissionMode, assertCurrent: template.assertCurrent };
        }
        let teamId = activeTeamId;
        let teamReceipt: Record<string, unknown> | undefined;
        if (tool === 'start_team') {
          const started = await deps.startTeam({
            leadSessionId: lead, workerPermissionMode: mode,
            savedTeam: {
              assertCurrent: template.assertCurrent, checkRevision: template.checkRevision,
              confirmedUpgrade: preflight.confirmedUpgrade, persistWorkerPermissionMode: preflight.persistWorkerPermissionMode,
            },
          });
          if (!started.ok) return errorPayload(started.errorCode, started.message);
          if (started.reused) return errorPayload('ALREADY_ENABLED', '当前协同已开启，请使用 create_workers。');
          teamId = started.teamId;
          teamReceipt = { team_id: teamId, worker_permission_mode: started.workerPermissionMode, reused: false };
        }
        if (!teamId) return errorPayload('NOT_FOUND', '当前没有开启协同。');
        for (const worker of workers) {
          if (worker.savedTeam) worker.savedTeam = { ...worker.savedTeam, teamId };
        }
        const batchTeamId = teamId;
        return runBatch(() => template.isTeamCurrent(batchTeamId), teamReceipt);
      });
    };
    const reply = Promise.resolve().then(run).catch(() => request?.signal?.aborted
      ? errorPayload('USER_CANCELLED', '已取消读取或使用常用团队。')
      : errorPayload('OWNER_SCOPE_CHANGED', '任务或账号已切换，未继续创建成员。'));
    entry = { fingerprint, reply };
    requests.set(key, entry);
    void reply.then(() => { setTimeout(() => requests.delete(key), 60 * 60_000).unref(); });
    return reply;
  };
}

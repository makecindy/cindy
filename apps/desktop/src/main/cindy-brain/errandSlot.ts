import { randomUUID } from 'node:crypto';

import {
  GHOST_ERRAND_JOB_TTL_MS,
  GHOST_ERRAND_MAX_CONTEXT_JSON_CHARS,
  GHOST_ERRAND_MAX_RESULT_CHARS,
  GHOST_ERRAND_MAX_TASK_CHARS,
  GHOST_ERRAND_MIN_INTERVAL_MS,
  GHOST_ERRAND_SESSION_KEY_RE,
  GHOST_PIPE_CALL_MAX_TOTAL_MS,
  type GhostAgentErrandErrorCode,
  type GhostPipeAgentErrandResult,
  type InstalledGhost,
} from '../../shared/ghost.js';
import type { GhostRuntimeState } from './runtime/GhostRuntime.js';
import { RuntimeGuestTaintTracker } from './hostToolSlot.js';

const MAX_CALL_ID_LEN = 128;
const MAX_JOB_ID_LEN = 64;
const MAX_SETTLED_JOBS_PER_GHOST = 16;

export type GhostErrandOrigin = 'user-action' | 'background';

export interface GhostErrandRunRequest {
  sourceSessionId?: string;
  ghostId: string;
  ghostVersion: string;
  origin: GhostErrandOrigin;
  message: string;
  title?: string;
  sessionKey?: string;
  workingDir?: string;
}

export interface GhostErrandRunHooks {
  onSession?(sessionId: string): void;
  onDispatched?(sessionId: string): void;
}

export type GhostErrandRunOutcome =
  | { ok: true; sessionId: string; text: string; agentKind?: string; model?: string }
  | {
      ok: false;
      errorCode:
        | 'HOST_NOT_READY'
        | 'BUSY'
        | 'SESSION_UNAVAILABLE'
        | 'TURN_FAILED'
        | 'TIMEOUT'
        | 'INTERNAL'
        | 'INVALID_REQUEST';
      message: string;
      sessionId?: string;
      stillActive?: boolean;
    };

export type GhostErrandRunner = (
  request: GhostErrandRunRequest,
  hooks?: GhostErrandRunHooks,
) => Promise<GhostErrandRunOutcome>;

export interface GhostErrandSlotDeps {
  resolveSourceSessionId?(ghostId: string, callId: string): string | undefined;
  isSharedGuestCall?(ghostId: string, callId?: string): boolean;
  getOwnerScopeKey?(): string;
  isOwnerBoundaryPending?(): boolean;
  isDispatchedSessionActive?(sessionId: string): boolean;
  getGhost(id: string): InstalledGhost | null;
  runner?: GhostErrandRunner | null;
  holdPipeCall?(ghostId: string, callId: string, budgetMs: number): void;
  releasePipeCall?(ghostId: string, callId: string): void;
  now?: () => number;
  createJobId?: () => string;
  consumeUserActionToken?(token: string, ghostId: string): boolean;
  log?: {
    info(message: string, meta?: Record<string, unknown>): void;
    warn(message: string, meta?: Record<string, unknown>): void;
  };
  onRevealSession?: (sessionId: string) => void;
}

interface ErrandJob {
  ghostId: string;
  startedAt: number;
  status: 'running' | 'done' | 'failed';
  sessionId?: string;
  dispatched?: boolean;
  revealed?: boolean;
  sharedGuest?: boolean;
  ownerScopeKey?: string;
  origin: GhostErrandOrigin;
  result?: { sessionId: string; text: string; agentKind?: string; model?: string };
  errorCode?: GhostAgentErrandErrorCode;
  error?: string;
  doneAt?: number;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function fail(
  errorCode: GhostAgentErrandErrorCode,
  message: string,
): GhostPipeAgentErrandResult {
  return { ok: false, errorCode, message };
}

export function clampErrandResultText(text: string): string {
  if (text.length <= GHOST_ERRAND_MAX_RESULT_CHARS) return text;
  return `${text.slice(0, GHOST_ERRAND_MAX_RESULT_CHARS)}\n…[结果超长,已截断]`;
}

const USER_GESTURE_TTL_MS = 3_000;

export class GhostErrandSlot {
  private readonly jobs = new Map<string, ErrandJob>();
  private readonly lingeringGuestErrands = new Map<string, Set<{ sessionId?: string; ownerScopeKey?: string }>>();
  private readonly guestResultTaint = new RuntimeGuestTaintTracker<string | undefined>((scope) => this.isOwnerScopeUsable(scope));
  private readonly inFlightGhosts = new Set<string>();
  private readonly lastRunAt = new Map<string, number>();
  private readonly userGestures = new Map<string, number>();
  private runner: GhostErrandRunner | null;
  private onRevealSession: ((sessionId: string) => void) | null;
  private isDispatchedSessionActive: ((sessionId: string) => boolean) | null;

  constructor(private readonly deps: GhostErrandSlotDeps) {
    this.runner = deps.runner ?? null;
    this.onRevealSession = deps.onRevealSession ?? null;
    this.isDispatchedSessionActive = deps.isDispatchedSessionActive ?? null;
  }

  setRunner(runner: GhostErrandRunner | null): void {
    this.runner = runner;
  }

  setRevealSession(reveal: ((sessionId: string) => void) | null): void {
    this.onRevealSession = reveal;
  }

  setDispatchedSessionActiveChecker(check: ((sessionId: string) => boolean) | null): void {
    this.isDispatchedSessionActive = check;
  }

  hasActiveErrandFor(ghostId: string): boolean {
    return this.inFlightGhosts.has(ghostId) || [...this.jobs.values()].some(
      (job) => job.ghostId === ghostId && job.status === 'running',
    );
  }

  onRuntimeState(ghostId: string, state: GhostRuntimeState): void {
    this.guestResultTaint.onRuntimeState(ghostId, state);
  }

  hasPendingSharedGuestWorkFor(ghostId: string): boolean {
    if (this.deps.isOwnerBoundaryPending?.() === true) return false;
    if (this.guestResultTaint.hasTaint(ghostId)) return true;
    const ownerScopeKey = this.deps.getOwnerScopeKey?.();
    for (const job of this.jobs.values()) {
      if (
        job.ghostId === ghostId
        && job.status === 'running'
        && job.sharedGuest === true
        && (ownerScopeKey === undefined || job.ownerScopeKey === undefined || job.ownerScopeKey === ownerScopeKey)
      ) {
        return true;
      }
    }
    const lingering = this.lingeringGuestErrands.get(ghostId);
    if (lingering) {
      for (const entry of [...lingering]) {
        if (ownerScopeKey !== undefined && entry.ownerScopeKey !== undefined && entry.ownerScopeKey !== ownerScopeKey) {
          lingering.delete(entry);
          continue;
        }
        if (entry.sessionId !== undefined && this.isDispatchedSessionActive) {
          if (this.isDispatchedSessionActive(entry.sessionId)) return true;
          lingering.delete(entry);
          continue;
        }
        return true;
      }
      if (lingering.size === 0) this.lingeringGuestErrands.delete(ghostId);
    }
    return false;
  }

  private recordLingeringGuestErrand(ghostId: string, sessionId: string | undefined, ownerScopeKey: string | undefined): void {
    if (this.deps.isOwnerBoundaryPending?.() === true) return;
    if (sessionId !== undefined && this.isDispatchedSessionActive && !this.isDispatchedSessionActive(sessionId)) return;
    const entries = this.lingeringGuestErrands.get(ghostId) ?? new Set<{ sessionId?: string; ownerScopeKey?: string }>();
    entries.add({
      ...(sessionId !== undefined ? { sessionId } : {}),
      ...(ownerScopeKey !== undefined ? { ownerScopeKey } : {}),
    });
    this.lingeringGuestErrands.set(ghostId, entries);
  }

  noteUserGesture(ghostId: string): void {
    this.sweepUserGestures();
    this.userGestures.set(ghostId, this.now() + USER_GESTURE_TTL_MS);
  }

  hasActiveUserGesture(ghostId: string): boolean {
    const expiresAt = this.userGestures.get(ghostId);
    return expiresAt !== undefined && expiresAt > this.now();
  }

  clearGhost(ghostId: string): void {
    this.lastRunAt.delete(ghostId);
    this.userGestures.delete(ghostId);
    this.lingeringGuestErrands.delete(ghostId);
    this.guestResultTaint.delete(ghostId);
    for (const [jobId, job] of [...this.jobs]) {
      if (job.ghostId === ghostId) this.jobs.delete(jobId);
    }
  }

  async handleRequest(ghostId: string, payload: unknown): Promise<GhostPipeAgentErrandResult> {
    this.sweepJobs();
    const ghost = this.deps.getGhost(ghostId);
    if (!ghost?.enabled || ghost.manifest.agent?.errand !== true) {
      return fail('PERMISSION_DENIED', '插件未申请「派活取件」权限(身份卡 agent.errand),或当前未启用');
    }
    if (!isPlainObject(payload) || payload.type !== 'agent-errand-request') {
      return fail('INVALID_REQUEST', 'agent-errand-request 载荷必须是对象');
    }
    if (payload.kind === 'query') {
      return this.handleQuery(ghostId, payload);
    }
    if (payload.kind !== 'run') {
      return fail('INVALID_REQUEST', "kind 必须是 'run' 或 'query'");
    }

    if (
      typeof payload.task !== 'string' ||
      payload.task.trim().length === 0 ||
      payload.task.length > GHOST_ERRAND_MAX_TASK_CHARS
    ) {
      return fail('INVALID_REQUEST', `task 必须是 1–${GHOST_ERRAND_MAX_TASK_CHARS} 字符的非空字符串`);
    }
    if (
      payload.title !== undefined &&
      (typeof payload.title !== 'string' || payload.title.trim().length === 0 || payload.title.length > 100)
    ) {
      return fail('INVALID_REQUEST', 'title 必须是 1–100 字符的字符串');
    }
    if (payload.mode !== undefined && payload.mode !== 'wait') {
      return fail('INVALID_REQUEST', "mode 只支持 'wait'(同步等待)或不传(异步受理 + query 轮询)");
    }
    if (
      payload.sessionKey !== undefined &&
      (typeof payload.sessionKey !== 'string' || !GHOST_ERRAND_SESSION_KEY_RE.test(payload.sessionKey))
    ) {
      return fail(
        'INVALID_REQUEST',
        'sessionKey 只能是 1–64 位的字母/数字/./_/-(不传 = 插件共用一间 errand 会话)',
      );
    }
    if (
      payload.workingDir !== undefined &&
      (typeof payload.workingDir !== 'string' ||
        payload.workingDir.trim().length === 0 ||
        payload.workingDir.length > 1024)
    ) {
      return fail('INVALID_REQUEST', 'workingDir 必须是 1–1024 字符的绝对路径字符串,或不传');
    }
    if (
      payload.callId !== undefined &&
      (typeof payload.callId !== 'string' || payload.callId.length === 0 || payload.callId.length > MAX_CALL_ID_LEN)
    ) {
      return fail('INVALID_REQUEST', 'callId 不合法(1–128 字符的字符串,或不传)');
    }
    const callId = (payload.callId as string | undefined) ?? 'unattributed';
    if (
      payload.userActionToken !== undefined &&
      (typeof payload.userActionToken !== 'string' ||
        payload.userActionToken.length === 0 ||
        payload.userActionToken.length > MAX_CALL_ID_LEN)
    ) {
      return fail('INVALID_REQUEST', 'userActionToken 不合法');
    }
    const userActionToken =
      typeof payload.userActionToken === 'string' ? payload.userActionToken : undefined;

    let contextJson: string | null = null;
    if (payload.context !== undefined) {
      try {
        contextJson = JSON.stringify(payload.context);
      } catch {
        return fail('INVALID_REQUEST', 'context 必须可以转换成 JSON');
      }
      if (contextJson.length > GHOST_ERRAND_MAX_CONTEXT_JSON_CHARS) {
        return fail('INVALID_REQUEST', `context 转成 JSON 后不能超过 ${GHOST_ERRAND_MAX_CONTEXT_JSON_CHARS} 字符`);
      }
    }

    const now = this.now();
    const last = this.lastRunAt.get(ghostId) ?? 0;
    if (now - last < GHOST_ERRAND_MIN_INTERVAL_MS) {
      return fail('RATE_LIMITED', '派活太频繁,请稍后再试');
    }
    if (this.inFlightGhosts.has(ghostId)) {
      return fail('BUSY', '这个插件已有一单派活在途,先取回或等它完成');
    }
    if (!this.runner) {
      return fail('HOST_NOT_READY', '派活服务尚未准备好');
    }

    this.lastRunAt.set(ghostId, now);
    this.evictSettledJobs(ghostId);
    const jobId = (this.deps.createJobId ?? randomUUID)();
    const origin = this.resolveOrigin(ghostId, userActionToken);
    const rawCallId = typeof payload.callId === 'string' && payload.callId.length > 0 ? payload.callId : undefined;
    const sharedGuest = this.deps.isSharedGuestCall?.(ghostId, rawCallId) === true;
    const ownerScopeKey = this.deps.getOwnerScopeKey?.();
    const job: ErrandJob = {
      ghostId,
      startedAt: now,
      status: 'running',
      origin,
      ...(sharedGuest ? { sharedGuest: true } : {}),
      ...(ownerScopeKey !== undefined ? { ownerScopeKey } : {}),
    };
    this.jobs.set(jobId, job);
    this.inFlightGhosts.add(ghostId);

    const message =
      contextJson !== null
        ? `${payload.task}\n\n[结构化上下文 JSON]\n${contextJson}`
        : (payload.task as string);

    this.deps.log?.info('ghost errand run start', {
      ghostId,
      jobId,
      callId,
      origin,
      mode: payload.mode === 'wait' ? 'wait' : 'submit',
    });

    const execute = async (): Promise<void> => {
      try {
        const outcome = await this.runner!(
          {
            ghostId,
            ghostVersion: ghost.manifest.version,
            sourceSessionId: this.deps.resolveSourceSessionId?.(ghostId, callId),
            origin,
            message,
            ...(typeof payload.title === 'string' ? { title: payload.title.trim() } : {}),
            ...(typeof payload.workingDir === 'string' ? { workingDir: payload.workingDir } : {}),
            ...(typeof payload.sessionKey === 'string' ? { sessionKey: payload.sessionKey } : {}),
          },
          {
            onSession: (sessionId) => {
              job.sessionId = sessionId;
            },
            onDispatched: (sessionId) => {
              job.sessionId = sessionId;
              job.dispatched = true;
              this.revealSessionOnce(job, sessionId);
            },
          },
        );
        if (outcome.ok) {
          job.status = 'done';
          job.sessionId = outcome.sessionId;
          this.revealSessionOnce(job, outcome.sessionId);
          job.result = {
            sessionId: outcome.sessionId,
            text: clampErrandResultText(outcome.text),
            ...(outcome.agentKind !== undefined ? { agentKind: outcome.agentKind } : {}),
            ...(outcome.model !== undefined ? { model: outcome.model } : {}),
          };
        } else {
          if (outcome.sessionId !== undefined) job.sessionId = outcome.sessionId;
          const stillActive =
            outcome.stillActive === true
            || (outcome.stillActive !== false && (
              outcome.errorCode === 'TIMEOUT'
              || (outcome.errorCode === 'BUSY' && job.dispatched === true)
            ));
          if (job.sharedGuest === true && stillActive) {
            this.recordLingeringGuestErrand(ghostId, job.sessionId, job.ownerScopeKey);
          }
          job.status = 'failed';
          job.errorCode = outcome.errorCode;
          job.error = outcome.message;
        }
      } catch (err) {
        if (
          job.sharedGuest === true
          && job.dispatched === true
          && job.sessionId !== undefined
          && (!this.isDispatchedSessionActive || this.isDispatchedSessionActive(job.sessionId))
        ) {
          this.recordLingeringGuestErrand(ghostId, job.sessionId, job.ownerScopeKey);
        }
        job.status = 'failed';
        job.errorCode = 'INTERNAL';
        job.error = err instanceof Error ? err.message : String(err);
      } finally {
        job.doneAt = this.now();
        this.inFlightGhosts.delete(ghostId);
        if (job.status === 'failed') {
          this.deps.log?.warn('ghost errand run failed', {
            ghostId,
            jobId,
            errorCode: job.errorCode,
            error: job.error,
          });
        } else {
          this.deps.log?.info('ghost errand run done', {
            ghostId,
            jobId,
            sessionId: job.sessionId,
            chars: job.result?.text.length ?? 0,
          });
        }
      }
    };

    if (payload.mode === 'wait') {
      const callerGen = this.guestResultTaint.generationOf(ghostId);
      const shouldHold = callId !== 'unattributed';
      if (shouldHold) this.deps.holdPipeCall?.(ghostId, callId, GHOST_PIPE_CALL_MAX_TOTAL_MS);
      try {
        await execute();
      } finally {
        if (shouldHold) this.deps.releasePipeCall?.(ghostId, callId);
      }
      if (this.guestResultTaint.generationOf(ghostId) === callerGen) {
        this.recordGuestResultTaint(ghostId, job);
      }
      return this.jobResult(jobId, job);
    }

    void execute();
    return {
      ok: true,
      jobId,
      status: 'running',
      ...(job.sessionId !== undefined ? { sessionId: job.sessionId } : {}),
    };
  }

  private handleQuery(
    ghostId: string,
    payload: Record<string, unknown>,
  ): GhostPipeAgentErrandResult {
    if (
      typeof payload.jobId !== 'string' ||
      payload.jobId.length === 0 ||
      payload.jobId.length > MAX_JOB_ID_LEN
    ) {
      return fail('INVALID_REQUEST', 'jobId 不合法');
    }
    const job = this.jobs.get(payload.jobId);
    if (!job || job.ghostId !== ghostId) {
      return fail('JOB_NOT_FOUND', '查无此任务(可能已过期或主机重启过),请重新提交');
    }
    if (job.status === 'running' && this.deps.isSharedGuestCall?.(ghostId) === true) {
      job.sharedGuest = true;
    }
    this.recordGuestResultTaint(ghostId, job);
    return this.jobResult(payload.jobId, job);
  }

  private isOwnerScopeUsable(ownerScopeKey: string | undefined): boolean {
    if (this.deps.isOwnerBoundaryPending?.() === true) return false;
    const currentOwnerScopeKey = this.deps.getOwnerScopeKey?.();
    return currentOwnerScopeKey === undefined || ownerScopeKey === undefined || ownerScopeKey === currentOwnerScopeKey;
  }

  private recordGuestResultTaint(ghostId: string, job: ErrandJob): void {
    if (job.sharedGuest !== true) return;
    this.guestResultTaint.dispatch(ghostId, { scope: job.ownerScopeKey }, () => true);
  }

  private jobResult(jobId: string, job: ErrandJob): GhostPipeAgentErrandResult {
    if (job.status === 'running') {
      return {
        ok: true,
        jobId,
        status: 'running',
        ...(job.sessionId !== undefined ? { sessionId: job.sessionId } : {}),
        elapsedSeconds: Math.max(0, Math.round((this.now() - job.startedAt) / 1000)),
      };
    }
    if (job.status === 'done' && job.result) {
      return {
        ok: true,
        jobId,
        status: 'done',
        sessionId: job.result.sessionId,
        text: job.result.text,
        ...(job.result.agentKind !== undefined ? { agentKind: job.result.agentKind } : {}),
        ...(job.result.model !== undefined ? { model: job.result.model } : {}),
      };
    }
    return fail(job.errorCode ?? 'TURN_FAILED', job.error ?? '派活失败');
  }

  private resolveOrigin(ghostId: string, userActionToken?: string): GhostErrandOrigin {
    if (
      userActionToken &&
      this.deps.consumeUserActionToken?.(userActionToken, ghostId) === true
    ) {
      this.userGestures.delete(ghostId);
      return 'user-action';
    }
    if (this.consumeUserGesture(ghostId)) return 'user-action';
    return 'background';
  }

  consumeUserGesture(ghostId: string): boolean {
    const expiresAt = this.userGestures.get(ghostId);
    if (expiresAt === undefined) return false;
    this.userGestures.delete(ghostId);
    return expiresAt > this.now();
  }

  private sweepUserGestures(): void {
    const now = this.now();
    for (const [ghostId, expiresAt] of [...this.userGestures]) {
      if (expiresAt <= now) this.userGestures.delete(ghostId);
    }
  }

  private revealSessionOnce(job: ErrandJob, sessionId: string): void {
    if (job.origin !== 'user-action') return;
    if (job.revealed) return;
    job.revealed = true;
    try {
      this.onRevealSession?.(sessionId);
    } catch {
    }
  }

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  private sweepJobs(): void {
    if (this.jobs.size === 0) return;
    const now = this.now();
    for (const [jobId, job] of [...this.jobs]) {
      if (job.status !== 'running' && now - (job.doneAt ?? 0) > GHOST_ERRAND_JOB_TTL_MS) {
        this.jobs.delete(jobId);
      }
    }
  }

  private evictSettledJobs(ghostId: string): void {
    const entries = [...this.jobs.entries()].filter(([, j]) => j.ghostId === ghostId);
    const running = entries.filter(([, j]) => j.status === 'running').length;
    const settled = entries
      .filter(([, j]) => j.status !== 'running')
      .sort((a, b) => (a[1].doneAt ?? 0) - (b[1].doneAt ?? 0));
    const excess = settled.length - (MAX_SETTLED_JOBS_PER_GHOST - running - 1);
    for (let i = 0; i < excess; i++) {
      this.jobs.delete(settled[i][0]);
    }
  }
}

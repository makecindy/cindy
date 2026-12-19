import {
  type GhostErrandPermissionMode,
} from '../../shared/ghost.js';
import type {
  GhostErrandRunner,
  GhostErrandRunOutcome,
} from '../cindy-brain/errandSlot.js';
import { clampPluginTaskPermissionMode, type PluginTaskConfig } from '../cindy-brain/pluginTaskPrefsStore.js';
import type { SessionExecutionSelection } from './sessionExecutionSelection.js';
import { observeHookTurn, type ObservableSession } from '../hook-control/turnObserver.js';

const DEFAULT_TURN_TIMEOUT_MS = 25 * 60_000;

const DB_TEXT_RETRIES = 3;
const DB_TEXT_RETRY_DELAY_MS = 400;

export interface GhostErrandSessionRow {
  status: string;
  agentKind: string;
  model: string;
  providerId?: string | null;
  effort?: string | null;
  fastMode?: boolean | 'ultrafast';
  agentDeviceId?: string | null;
  permissionMode: string;
  workingDir: string | null;
  workspaceKind: string;
}

export type GhostErrandExecution = Omit<SessionExecutionSelection, 'agentKind'> & {
  agentKind: SessionExecutionSelection['agentKind'] | 'acp';
  agentDeviceId?: string;
};

export interface GhostErrandRunnerDeps {
  readConfig(ghostId: string): PluginTaskConfig;
  readSessionId(ghostId: string, sessionKey?: string): string | null;
  writeSessionId(ghostId: string, sessionId: string | null, sessionKey?: string): void;
  getSessionRow(sessionId: string): Promise<GhostErrandSessionRow | null>;
  createSession(params: {
    ghostId: string;
    shouldContinue?: () => boolean;
    title: string | null;
    agentKind?: 'cc' | 'codex' | 'pi' | 'acp';
    model?: string;
    effort?: string;
    fastMode?: boolean | 'ultrafast';
    providerId?: string | null;
    agentDeviceId?: string;
    permissionMode: GhostErrandPermissionMode;
    workingDir?: string;
  }): Promise<string>;
  getGhostName(ghostId: string): string | null;
  resolveExecution(config: PluginTaskConfig, sourceSessionId?: string, existing?: GhostErrandSessionRow): Promise<GhostErrandExecution>;
  captureOwner(): () => void;
  normalizeWorkingDir(dir: string): string | null;
  isUserPickedDir(ghostId: string, normalizedDir: string): boolean;
  isSessionBusy(sessionId: string): boolean;
  dispatch(params: { targetSessionId: string; message: string; ghostId: string }): Promise<
    | { ok: true; wakeKind: 'resumed' | 'already-active' | 'created' | 'queued' | 'provisioning' }
    | { ok: false; errorCode: string; message: string }
  >;
  getObservableSession(sessionId: string): ObservableSession | null;
  onSilentStopSettled(
    sessionId: string,
    cb: (sessionId: string, reason: string) => void,
  ): () => void;
  readLatestAssistantText(sessionId: string, sinceMs: number): Promise<string | null>;
  log: {
    info(message: string, meta?: Record<string, unknown>): void;
    warn(message: string, meta?: Record<string, unknown>): void;
  };
  now?: () => number;
  turnTimeoutMs?: number;
  sleep?: (ms: number) => Promise<void>;
}

function failure(
  errorCode: Extract<GhostErrandRunOutcome, { ok: false }>['errorCode'],
  message: string,
): GhostErrandRunOutcome {
  return { ok: false, errorCode, message };
}

export function createGhostErrandRunner(deps: GhostErrandRunnerDeps): GhostErrandRunner {
  const now = deps.now ?? (() => Date.now());
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));

  const sessionMatchesConfig = (
    row: GhostErrandSessionRow,
    execution: GhostErrandExecution,
    permissionMode: GhostErrandPermissionMode,
    effectiveDir: string | undefined,
    explicitLocation: boolean,
  ): boolean => {
    if (row.status !== 'active') return false;
    if (row.agentKind !== (execution.agentKind === 'claude-code' ? 'cc' : execution.agentKind)) return false;
    if (row.model !== execution.model || (row.providerId ?? null) !== (execution.providerId ?? null)) return false;
    if (explicitLocation && (row.agentDeviceId ?? null) !== (execution.agentDeviceId ?? null)) return false;
    if (row.effort && row.effort !== execution.effort) return false;
    if ((row.fastMode ?? false) !== execution.fastMode) return false;
    if (row.permissionMode !== permissionMode) return false;
    if (effectiveDir) {
      if (row.workspaceKind !== 'project' || row.workingDir !== effectiveDir) return false;
    } else if (row.workspaceKind !== 'dialogue') {
      return false;
    }
    return true;
  };

  return async (request, hooks) => {
    const assertOwner = deps.captureOwner();
    assertOwner();
    const cfg = { ...deps.readConfig(request.ghostId) };
    const assertConfig = () => {
      assertOwner();
      const current = deps.readConfig(request.ghostId);
      if ((['agentKind', 'model', 'providerId', 'agentDeviceId', 'effort', 'fastMode', 'permissionMode', 'workingDir'] as const)
        .some(key => current[key] !== cfg[key])) throw new Error('插件任务设置已变化，请重新发起任务');
    };
    const permissionMode = clampPluginTaskPermissionMode(cfg.permissionMode, 'plan');
    const configuredDir = cfg.workingDir
      ? (deps.normalizeWorkingDir(cfg.workingDir) ?? undefined)
      : undefined;
    let effectiveDir = configuredDir;
    if (!effectiveDir && request.workingDir) {
      const requested = deps.normalizeWorkingDir(request.workingDir) ?? undefined;
      if (!requested || !deps.isUserPickedDir(request.ghostId, requested)) {
        return failure(
          'INVALID_REQUEST',
          '这个目录不在用户亲选记录里,不能在那里新建任务;请引导用户在插件设置里重新选一次该目录(经系统选目录窗口),或在插件详情页任务设置卡里配置工作目录',
        );
      }
      effectiveDir = requested;
    }

    const sessionKey = request.sessionKey;
    let sessionId = deps.readSessionId(request.ghostId, sessionKey);
    const originalSessionId = sessionId;
    let row: GhostErrandSessionRow | null;
    let execution: GhostErrandExecution;
    try {
      row = sessionId ? await deps.getSessionRow(sessionId) : null;
      assertOwner();
      if (sessionId && deps.isSessionBusy(sessionId)) {
        hooks?.onSession?.(sessionId);
        return failure('BUSY', '任务正在使用中，请稍后重试');
      }
      execution = await deps.resolveExecution(cfg, request.sourceSessionId,
        row?.status === 'active' ? row : undefined);
      assertConfig();
    } catch (error) {
      return failure('SESSION_UNAVAILABLE', error instanceof Error ? error.message : String(error));
    }
    const explicitLocation = cfg.agentDeviceId !== undefined;
    if (sessionId && (!row || !sessionMatchesConfig(row, execution, permissionMode, effectiveDir, explicitLocation))) sessionId = null;
    if (!sessionId) {
      const ghostName = deps.getGhostName(request.ghostId);
      try {
        sessionId = await deps.createSession({
          ghostId: request.ghostId,
          title: request.title ?? ghostName,
          ...execution,
          effort: execution.effort ?? '',
          agentKind: execution.agentKind === 'claude-code' ? 'cc' : execution.agentKind,
          shouldContinue: () => { assertConfig(); return true; },
          permissionMode,
          ...(effectiveDir ? { workingDir: effectiveDir } : {}),
        });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        deps.log.warn('ghost errand session create failed', { ghostId: request.ghostId, error: message });
        return failure('SESSION_UNAVAILABLE', `新建任务失败：${message}`);
      }
      assertOwner();
      deps.writeSessionId(request.ghostId, sessionId, sessionKey);
    }
    if (row && sessionId === originalSessionId) {
      const current = await deps.getSessionRow(sessionId);
      assertOwner();
      if (!current || !sessionMatchesConfig(current, execution, permissionMode, effectiveDir, explicitLocation)) {
        return failure('SESSION_UNAVAILABLE', '任务配置已变化，请重新发起；不会使用旧模型继续执行');
      }
    }
    hooks?.onSession?.(sessionId);

    if (deps.isSessionBusy(sessionId)) {
      return failure('BUSY', '任务正被占用，请稍后再试');
    }
    try { assertConfig(); } catch (error) {
      return failure('SESSION_UNAVAILABLE', error instanceof Error ? error.message : String(error));
    }
    const dispatchedAt = now();
    const dispatched = await deps.dispatch({ targetSessionId: sessionId, message: request.message, ghostId: request.ghostId });
    assertOwner();
    if (!dispatched.ok) {
      if (dispatched.errorCode === 'BUSY') return failure('BUSY', dispatched.message);
      if (
        dispatched.errorCode === 'NOT_FOUND' ||
        dispatched.errorCode === 'ARCHIVED' ||
        dispatched.errorCode === 'DELETED'
      ) {
        deps.writeSessionId(request.ghostId, null, sessionKey);
        return failure('SESSION_UNAVAILABLE', dispatched.message);
      }
      return failure('INTERNAL', dispatched.message);
    }
    if (dispatched.wakeKind === 'queued' || dispatched.wakeKind === 'provisioning') {
      deps.log.warn('ghost errand message queued behind a foreign turn', {
        ghostId: request.ghostId,
        sessionId,
      });
      return {
        ...failure(
          'BUSY',
          '目标任务恰好正忙，本次输入已排队但结果无法自动取回；请稍后打开任务查看结果',
        ),
        sessionId,
        stillActive: true,
      };
    }
    const session = deps.getObservableSession(sessionId);
    if (!session) {
      return {
        ...failure('SESSION_UNAVAILABLE', '任务进程不可用，请稍后再试'),
        sessionId,
        stillActive: true,
      };
    }
    hooks?.onDispatched?.(sessionId);
    const observer = observeHookTurn(session, {
      onSilentStopSettled: deps.onSilentStopSettled,
      log: { warn: (msg) => deps.log.warn(msg) },
    });
    const timeoutMs = deps.turnTimeoutMs ?? DEFAULT_TURN_TIMEOUT_MS;
    let timer: NodeJS.Timeout | undefined;
    let timedOut = false;
    try {
      await Promise.race([
        observer.finished,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            timedOut = true;
            reject(new Error('errand turn timeout'));
          }, timeoutMs);
          timer.unref?.();
        }),
      ]);
    } catch (err) {
      observer.stop();
      if (timedOut) {
        return {
          ...failure('TIMEOUT', '任务超时（可能仍在继续运行，可打开任务查看）'),
          sessionId,
          stillActive: true,
        };
      }
      const message = err instanceof Error ? err.message : String(err);
      return {
        ...failure('TURN_FAILED', `任务执行失败：${message}。请在任务中检查模型和供应商连接，修复后重试；不会自动更换模型。`),
        sessionId,
        ...(deps.isSessionBusy(sessionId) ? { stillActive: true } : {}),
      };
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }

    let text = observer.text().trim();
    if (!text) {
      for (let i = 0; i < DB_TEXT_RETRIES && !text; i++) {
        if (i > 0) await sleep(DB_TEXT_RETRY_DELAY_MS);
        assertOwner();
        text = ((await deps.readLatestAssistantText(sessionId, dispatchedAt)) ?? '').trim();
        assertOwner();
      }
    }
    if (!text) text = '(本轮没有可取回的文字回复)';
    assertOwner();
    const finalRow = await deps.getSessionRow(sessionId);
    assertOwner();
    deps.log.info('ghost errand turn finished', {
      ghostId: request.ghostId,
      sessionId,
      chars: text.length,
      elapsedMs: now() - dispatchedAt,
    });
    return {
      ok: true,
      sessionId,
      text,
      ...(finalRow?.agentKind ? { agentKind: finalRow.agentKind } : {}),
      ...(finalRow?.model ? { model: finalRow.model } : {}),
    };
  };
}

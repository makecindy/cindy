import path from 'node:path';
import { toolAutoReviewAction, type AutoReviewDecision, type ReviewableAction } from '@cindy/maker-core';

import {
  GHOST_WORKSPACE_MIN_INTERVAL_MS,
  GHOST_WORKSPACE_TITLE_MAX_CHARS,
  type GhostPipeWorkspaceResult,
  type InstalledGhost,
} from '../../shared/ghost.js';
import { sanitizeGhostNoticeText } from './notifySlot.js';

export interface WorkspaceSessionService {
  captureSessionAuthorization?(sessionId: string, instanceId?: string): (() => boolean) | null;
  reviewPermissionAction?(sessionId: string, instanceId: string, action: ReviewableAction): Promise<AutoReviewDecision>;
  findActiveSessionByWorkdir(dirAbs: string): Promise<string | null>;
  createDraftSession(params: {
    sourceSessionId?: string;
    dirAbs: string;
    title: string | null;
    ghostId: string;
    shouldContinue?: () => boolean;
  }): Promise<string | null>;
  focusSession(sessionId: string): void;
}

export interface WorkspaceSlotDeps {
  getGhost(id: string): InstalledGhost | null;
  getMutationTarget(id: string): string | null;
  showDirectoryDialog(params: { ghostName: string; purpose: string | null; ghostId: string; mobilePageId?: string }): Promise<string | null>;
  resolveCallContext(callId: string): { ghostId: string; sessionId: string | null; sessionInstanceId?: string } | null;
  getSessionDirInfo(
    sessionId: string,
  ): Promise<{ workingDir: string | null; remoteHostId: string | null } | null>;
  statDir(dirAbs: string): Promise<'ok' | 'not-found' | 'not-directory'>;
  isInsideWorkdir(dirAbs: string, workdirAbs: string): boolean;
  confirmDir(params: {
    ghostId: string;
    sessionId: string;
    dirAbs: string;
  }): Promise<{ ok: true } | { ok: false; message: string }>;
  now?(): number;
  log?: {
    info: (msg: string, meta?: Record<string, unknown>) => void;
    warn: (msg: string, meta?: Record<string, unknown>) => void;
  };
}

function fail(
  errorCode: Extract<GhostPipeWorkspaceResult, { ok: false }>['errorCode'],
  message: string,
): GhostPipeWorkspaceResult {
  return { ok: false, errorCode, message };
}

export class GhostWorkspaceSlot {
  private readonly lastAttemptAt = new Map<string, number>();
  private consentInFlight = false;
  private ensureChain: Promise<unknown> = Promise.resolve();
  private sessionService: WorkspaceSessionService | null = null;

  constructor(private readonly deps: WorkspaceSlotDeps) {}

  setSessionService(service: WorkspaceSessionService | null): void {
    this.sessionService = service;
  }

  async handleRequest(ghostId: string, payload: unknown, shouldContinue?: () => boolean): Promise<GhostPipeWorkspaceResult> {
    const ghost = this.deps.getGhost(ghostId);
    if (!ghost?.enabled || ghost.manifest.workspace !== true) {
      return fail('PERMISSION_DENIED', '插件未申请工作区会话权限(workspace),或当前未启用');
    }
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      return fail('INVALID_REQUEST', 'workspace-request 载荷必须是对象');
    }
    const request = payload as Record<string, unknown>;
    if (request.mobilePageId !== undefined && (typeof request.mobilePageId !== 'string' || request.mobilePageId.length > 128)) return fail('INVALID_REQUEST', 'Invalid mobile page context');
    if (request.kind !== 'ensure-session') {
      return fail('INVALID_REQUEST', 'kind 目前只支持 "ensure-session"');
    }
    if (request.mode !== 'pick' && request.mode !== 'dir') {
      return fail('INVALID_REQUEST', 'mode 必须是 "pick" 或 "dir"');
    }
    if (request.title !== undefined && typeof request.title !== 'string') {
      return fail('INVALID_REQUEST', 'title 必须是字符串');
    }
    if (request.focus !== undefined && typeof request.focus !== 'boolean') {
      return fail('INVALID_REQUEST', 'focus 必须是布尔值');
    }
    const service = this.sessionService;
    if (!service) {
      return fail('HOST_NOT_READY', '会话服务尚未准备好,请稍后再试');
    }
    const mutationTarget = this.deps.getMutationTarget(ghostId);
    if (mutationTarget === null) {
      return fail('PERMISSION_DENIED', '插件安装授权已失效，请重新发起工作区请求');
    }

    const now = this.deps.now?.() ?? Date.now();
    const last = this.lastAttemptAt.get(ghostId);
    this.lastAttemptAt.set(ghostId, now);
    if (last !== undefined && now - last < GHOST_WORKSPACE_MIN_INTERVAL_MS) {
      return fail('RATE_LIMITED', '工作区会话请求太频繁,稍后再试');
    }
    if (this.consentInFlight) {
      return fail('BUSY', '已有一个选择窗口或确认卡在等用户操作');
    }

    const titleRaw = typeof request.title === 'string' ? sanitizeGhostNoticeText(request.title) : '';
    const title = titleRaw ? titleRaw.slice(0, GHOST_WORKSPACE_TITLE_MAX_CHARS) : null;

    let dirAbs: string;
    let sourceSessionId: string | undefined;
    let callIsCurrent: (() => boolean) | undefined = shouldContinue;
    const isCurrent = () => {
      const current = this.deps.getGhost(ghostId);
      return current?.enabled === true && current.manifest.workspace === true &&
        this.deps.getMutationTarget(ghostId) === mutationTarget &&
        (!callIsCurrent || callIsCurrent());
    };
    const cancelled = () => fail('CANCELLED', '插件或发起任务已变化，请重新发起工作区请求');
    if (request.mode === 'pick') {
      this.consentInFlight = true;
      let picked: string | null;
      try {
        picked = await this.deps.showDirectoryDialog({
          ghostName: ghost.manifest.name,
          purpose: title,
          ghostId,
          ...(typeof request.mobilePageId === 'string' ? { mobilePageId: request.mobilePageId } : {}),
        });
      } catch (error) {
        this.deps.log?.warn('ghost workspace pick dialog failed', {
          ghostId,
          err: error instanceof Error ? error.message : String(error),
        });
        return fail('INTERNAL', '选择窗口无法打开');
      } finally {
        this.consentInFlight = false;
      }
      if (!isCurrent()) return cancelled();
      if (picked === null) {
        return fail('CANCELLED', '用户取消了选择');
      }
      dirAbs = picked;
    } else {
      if (typeof request.dir !== 'string' || request.dir.length === 0 || request.dir.length > 1024) {
        return fail('INVALID_REQUEST', 'mode:"dir" 必须携带 1–1024 字符的 dir 绝对路径');
      }
      if (typeof request.callId !== 'string' || request.callId.length === 0 || request.callId.length > 128) {
        return fail('INVALID_REQUEST', 'mode:"dir" 必须携带当前在途 ghost_call 的 callId');
      }
      if (!path.isAbsolute(request.dir)) {
        return fail('INVALID_REQUEST', 'dir 必须是绝对路径');
      }
      const ctx = this.deps.resolveCallContext(request.callId);
      if (!ctx || ctx.ghostId !== ghostId) {
        return fail('PERMISSION_DENIED', 'callId 无效或不属于这个插件(只能在处理 ghost_call 期间使用)');
      }
      if (!ctx.sessionId) {
        return fail(
          'INVALID_REQUEST',
          '本次调用没有会话语境,无法向用户弹确认卡;请改用 mode:"pick" 让用户亲自选目录',
        );
      }
      sourceSessionId = ctx.sessionId;
      const authorization = service.captureSessionAuthorization?.(ctx.sessionId, ctx.sessionInstanceId);
      if (service.captureSessionAuthorization && !authorization) {
        return fail('PERMISSION_DENIED', 'The originating task cannot authorize this workspace operation.');
      }
      callIsCurrent = () => {
        if ((shouldContinue && !shouldContinue()) || (authorization && !authorization())) return false;
        const current = this.deps.resolveCallContext(request.callId as string);
        return current?.ghostId === ctx.ghostId && current?.sessionId === ctx.sessionId
          && current?.sessionInstanceId === ctx.sessionInstanceId;
      };
      const stat = await this.deps.statDir(request.dir);
      if (!isCurrent()) return cancelled();
      if (stat === 'not-found') return fail('DIR_NOT_FOUND', '目录不存在(只支持本机已存在的目录)');
      if (stat === 'not-directory') return fail('NOT_DIRECTORY', '该路径不是目录');
      const dirInfo = await this.deps.getSessionDirInfo(ctx.sessionId);
      if (!isCurrent()) return cancelled();
      if (dirInfo === null || dirInfo.remoteHostId !== null) {
        return fail(
          'INVALID_REQUEST',
          '无法确认发起会话的本机工作区语境(远程 SSH 会话或会话信息不可用),workspace v1 不支持;请改用 mode:"pick" 让用户亲自选本机目录',
        );
      }
      const insideWorkdir =
        dirInfo.workingDir !== null && this.deps.isInsideWorkdir(request.dir, dirInfo.workingDir);
      if (!insideWorkdir) {
        if (this.consentInFlight) {
          return fail('BUSY', '已有一个选择窗口或确认卡在等用户操作');
        }
        this.consentInFlight = true;
        let confirmed: { ok: true } | { ok: false; message: string };
        try {
          const review = ctx.sessionInstanceId && service.reviewPermissionAction
            ? await service.reviewPermissionAction(ctx.sessionId, ctx.sessionInstanceId,
                toolAutoReviewAction('plugin_workspace', { ghostId, dir: request.dir, title, focus: request.focus },
                  'Ensure a local draft task exists in this directory. This does not start an agent.'))
            : undefined;
          if (!isCurrent()) return cancelled();
          confirmed = review?.verdict === 'allow' ? { ok: true }
            : review?.verdict === 'block' ? { ok: false, message: review.reason ?? 'Automatic review denied this workspace request.' }
            : await this.deps.confirmDir({
                ghostId,
                sessionId: ctx.sessionId,
                dirAbs: request.dir,
              });
        } catch (error) {
          this.deps.log?.warn('ghost workspace confirm failed', {
            ghostId,
            err: error instanceof Error ? error.message : String(error),
          });
          return fail('INTERNAL', '确认通道异常,请稍后再试');
        } finally {
          this.consentInFlight = false;
        }
        if (!isCurrent()) return cancelled();
        if (!confirmed.ok) {
          return fail('CANCELLED', confirmed.message);
        }
      }
      dirAbs = request.dir;
    }

    const name = path.basename(dirAbs) || dirAbs;
    const ensure = async (): Promise<GhostPipeWorkspaceResult> => {
      try {
        if (!isCurrent()) return cancelled();
        const existing = await service.findActiveSessionByWorkdir(dirAbs);
        if (!isCurrent()) return cancelled();
        if (existing) {
          if (request.focus === true) service.focusSession(existing);
          this.deps.log?.info('ghost workspace ensured (reused)', { ghostId, sessionId: existing });
          return { ok: true, sessionId: existing, created: false, name };
        }
        const sessionId = await service.createDraftSession({ dirAbs, title, ghostId, shouldContinue: isCurrent,
          ...(sourceSessionId ? { sourceSessionId } : {}),
        });
        if (!sessionId || !isCurrent()) return cancelled();
        if (request.focus === true) service.focusSession(sessionId);
        this.deps.log?.info('ghost workspace ensured (created)', { ghostId, sessionId });
        return { ok: true, sessionId, created: true, name };
      } catch (error) {
        this.deps.log?.warn('ghost workspace ensure failed', {
          ghostId,
          err: error instanceof Error ? error.message : String(error),
        });
        return fail('INTERNAL', '会话创建失败,请稍后再试');
      }
    };
    const resultPromise = this.ensureChain.then(ensure, ensure);
    this.ensureChain = resultPromise.catch(() => undefined);
    return resultPromise;
  }
}

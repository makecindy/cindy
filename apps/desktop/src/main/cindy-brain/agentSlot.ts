import { randomUUID } from 'node:crypto';

import {
  GHOST_AGENT_RUN_MODES,
  GHOST_AGENT_TRIGGER_KINDS,
  type GhostAgentRunMode,
  type GhostPipeAgentResult,
  type InstalledGhost,
} from '../../shared/ghost.js';

const USER_MESSAGE_PLACEHOLDER = '{{user_message}}';
const TOKEN_TTL_MS = 2 * 60_000;
const MAX_LIVE_TOKENS = 256;
const MAX_TEMPLATE_CHARS = 32_768;
const MAX_USER_MESSAGE_CHARS = 16_384;
const MAX_EVENT_JSON_CHARS = 65_536;
const MAX_FINAL_PROMPT_CHARS = 65_536;
const BACKGROUND_MIN_INTERVAL_MS = 10_000;
const MAX_SESSIONS_PER_GHOST = 128;

interface UserActionGrant {
  ghostId: string;
  sessionId: string;
  expiresAt: number;
}

export interface GhostAgentTurnRunRequest {
  ghostId: string;
  ghostVersion: string;
  sourceSessionId: string;
  mode: GhostAgentRunMode;
  prompt: string;
  persistedContent: string;
  title?: string;
}

export type GhostAgentTurnRunResult =
  | {
      ok: true;
      sessionId: string;
      disposition: 'created' | 'resumed' | 'active' | 'queued' | 'forked';
    }
  | {
      ok: false;
      errorCode: string;
      message: string;
    };

export type GhostAgentTurnRunner = (
  request: GhostAgentTurnRunRequest,
) => Promise<GhostAgentTurnRunResult>;

export type GhostAgentUserActionPeek =
  | { ok: true; sessionId: string }
  | { ok: false; errorCode: 'TOKEN_EXPIRED' | 'PERMISSION_DENIED'; message: string };

export interface GhostAgentUserActions {
  peek(token: string, ghostId: string): GhostAgentUserActionPeek;
  consume(token: string, ghostId: string, sessionId: string): boolean;
  isAssociated(ghostId: string, sessionId: string): boolean;
}

export interface GhostAgentSlotDeps {
  getGhost(id: string): InstalledGhost | null;
  isSharedGuestCall?(ghostId: string): boolean;
  getOwnerScopeKey?(): string;
  isOwnerBoundaryPending?(): boolean;
  isDispatchedSessionActive?(sessionId: string): boolean;
  userActions?: GhostAgentUserActions;
  runner?: GhostAgentTurnRunner | null;
  now?: () => number;
  createToken?: () => string;
  log?: {
    info(message: string, meta?: Record<string, unknown>): void;
    warn(message: string, meta?: Record<string, unknown>): void;
  };
  onRevealSession?: (sessionId: string) => void;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function invalid(message: string): GhostPipeAgentResult {
  return { ok: false, errorCode: 'INVALID_REQUEST', message };
}

export class GhostAgentSlot {
  private readonly grants = new Map<string, UserActionGrant>();
  private readonly associatedSessions = new Map<string, Set<string>>();
  private readonly dispatchedGuestSessions = new Map<string, Set<{ sessionId: string; ownerScopeKey?: string }>>();
  private readonly inFlightGhosts = new Set<string>();
  private readonly lastBackgroundAt = new Map<string, number>();
  private runner: GhostAgentTurnRunner | null;
  private onRevealSession: ((sessionId: string) => void) | null;
  private isDispatchedSessionActive: ((sessionId: string) => boolean) | null;

  constructor(private readonly deps: GhostAgentSlotDeps) {
    this.runner = deps.runner ?? null;
    this.onRevealSession = deps.onRevealSession ?? null;
    this.isDispatchedSessionActive = deps.isDispatchedSessionActive ?? null;
  }

  setRunner(runner: GhostAgentTurnRunner | null): void {
    this.runner = runner;
  }

  setRevealSession(reveal: ((sessionId: string) => void) | null): void {
    this.onRevealSession = reveal;
  }

  setDispatchedSessionActiveChecker(check: ((sessionId: string) => boolean) | null): void {
    this.isDispatchedSessionActive = check;
  }

  hasPendingSharedGuestWorkFor(ghostId: string): boolean {
    if (this.deps.isOwnerBoundaryPending?.() === true) return false;
    const ownerScopeKey = this.deps.getOwnerScopeKey?.();
    const sessions = this.dispatchedGuestSessions.get(ghostId);
    if (!sessions) return false;
    for (const entry of [...sessions]) {
      if (ownerScopeKey !== undefined && entry.ownerScopeKey !== undefined && entry.ownerScopeKey !== ownerScopeKey) {
        sessions.delete(entry);
        continue;
      }
      if (this.isDispatchedSessionActive) {
        if (this.isDispatchedSessionActive(entry.sessionId)) return true;
        sessions.delete(entry);
        continue;
      }
      return true;
    }
    if (sessions.size === 0) this.dispatchedGuestSessions.delete(ghostId);
    return false;
  }

  clearGhost(ghostId: string): void {
    this.associatedSessions.delete(ghostId);
    this.dispatchedGuestSessions.delete(ghostId);
    this.lastBackgroundAt.delete(ghostId);
    for (const [token, grant] of this.grants) {
      if (grant.ghostId === ghostId) this.grants.delete(token);
    }
  }

  issueUserActionToken(ghostId: string, sessionId: string | null): string | null {
    if (!sessionId) return null;
    const ghost = this.deps.getGhost(ghostId);
    if (!ghost?.enabled || !ghost.manifest.agent) return null;

    this.sweepExpiredGrants();
    while (this.grants.size >= MAX_LIVE_TOKENS) {
      const oldest = this.grants.keys().next().value as string | undefined;
      if (!oldest) break;
      this.grants.delete(oldest);
    }

    const token = (this.deps.createToken ?? randomUUID)();
    this.grants.set(token, {
      ghostId,
      sessionId,
      expiresAt: this.now() + TOKEN_TTL_MS,
    });
    let sessions = this.associatedSessions.get(ghostId);
    if (!sessions) {
      sessions = new Set<string>();
      this.associatedSessions.set(ghostId, sessions);
    }
    if (sessions.size >= MAX_SESSIONS_PER_GHOST) {
      const oldest = sessions.values().next().value as string | undefined;
      if (oldest) sessions.delete(oldest);
    }
    sessions.add(sessionId);
    return token;
  }

  consumeUserActionToken(token: string, ghostId: string): boolean {
    const peeked = this.peekUserAction(token, ghostId);
    return peeked.ok && this.takeUserAction(token, ghostId, peeked.sessionId);
  }

  async handleRequest(ghostId: string, payload: unknown): Promise<GhostPipeAgentResult> {
    const ghost = this.deps.getGhost(ghostId);
    if (!ghost?.enabled || !ghost.manifest.agent) {
      return {
        ok: false,
        errorCode: 'PERMISSION_DENIED',
        message: '插件未申请 Agent 新回合权限，或当前未启用',
      };
    }
    if (!isPlainObject(payload) || payload.type !== 'agent-request') {
      return invalid('agent-request 载荷必须是对象');
    }

    const mode = payload.mode;
    if (typeof mode !== 'string' || !(GHOST_AGENT_RUN_MODES as readonly string[]).includes(mode)) {
      return invalid(`mode 必须是 ${GHOST_AGENT_RUN_MODES.join(' / ')}`);
    }
    const trigger = payload.trigger ?? 'user-action';
    if (
      typeof trigger !== 'string' ||
      !(GHOST_AGENT_TRIGGER_KINDS as readonly string[]).includes(trigger)
    ) {
      return invalid(`trigger 必须是 ${GHOST_AGENT_TRIGGER_KINDS.join(' / ')}`);
    }
    if (
      typeof payload.promptTemplate !== 'string' ||
      payload.promptTemplate.length === 0 ||
      payload.promptTemplate.length > MAX_TEMPLATE_CHARS
    ) {
      return invalid(`promptTemplate 必须是 1–${MAX_TEMPLATE_CHARS} 字符的字符串`);
    }
    const placeholderCount = payload.promptTemplate.split(USER_MESSAGE_PLACEHOLDER).length - 1;
    if (placeholderCount !== 1) {
      return invalid(`promptTemplate 必须且只能包含一次 ${USER_MESSAGE_PLACEHOLDER}`);
    }
    if (
      typeof payload.userMessage !== 'string' ||
      payload.userMessage.length > MAX_USER_MESSAGE_CHARS
    ) {
      return invalid(`userMessage 必须是 ≤${MAX_USER_MESSAGE_CHARS} 字符的字符串`);
    }
    const userMessage = payload.userMessage;
    if (
      payload.title !== undefined &&
      (typeof payload.title !== 'string' || payload.title.trim().length === 0 || payload.title.length > 100)
    ) {
      return invalid('title 必须是 1–100 字符的字符串');
    }

    let eventJson: string;
    try {
      eventJson = JSON.stringify(payload.event ?? null);
    } catch {
      return invalid('event 必须可以转换成 JSON');
    }
    if (eventJson.length > MAX_EVENT_JSON_CHARS) {
      return invalid(`event 转成 JSON 后不能超过 ${MAX_EVENT_JSON_CHARS} 字符`);
    }

    const prompt = payload.promptTemplate.replace(
      /\{\{user_message\}\}|\{\{event_json\}\}/g,
      (placeholder) =>
        placeholder === USER_MESSAGE_PLACEHOLDER ? userMessage : eventJson,
    );
    if (prompt.length > MAX_FINAL_PROMPT_CHARS) {
      return invalid(`最终发送内容不能超过 ${MAX_FINAL_PROMPT_CHARS} 字符`);
    }

    let sourceSessionId: string;
    if (trigger === 'user-action') {
      if (typeof payload.userActionToken !== 'string' || payload.userActionToken.length > 128) {
        return {
          ok: false,
          errorCode: 'PERMISSION_DENIED',
          message: '需要使用本次用户点击产生的一次性通行票',
        };
      }
      const grant = this.peekUserAction(payload.userActionToken, ghostId);
      if (!grant.ok) return { ok: false, errorCode: grant.errorCode, message: grant.message };
      sourceSessionId = grant.sessionId;
    } else {
      if (ghost.manifest.agent?.background !== true) {
        return {
          ok: false,
          errorCode: 'PERMISSION_DENIED',
          message: '插件没有后台唤起 Agent 的权限',
        };
      }
      if (typeof payload.sessionId !== 'string' || payload.sessionId.length === 0 || payload.sessionId.length > 128) {
        return invalid('后台触发必须提供合法的 sessionId');
      }
      if (!(this.deps.userActions
        ? this.deps.userActions.isAssociated(ghostId, payload.sessionId)
        : this.associatedSessions.get(ghostId)?.has(payload.sessionId))) {
        return {
          ok: false,
          errorCode: 'PERMISSION_DENIED',
          message: '该会话尚未由用户为此插件建立关联',
        };
      }
      const last = this.lastBackgroundAt.get(ghostId) ?? 0;
      if (this.now() - last < BACKGROUND_MIN_INTERVAL_MS) {
        return {
          ok: false,
          errorCode: 'RATE_LIMITED',
          message: '后台唤起太频繁，请稍后再试',
        };
      }
      sourceSessionId = payload.sessionId;
    }

    if (this.inFlightGhosts.has(ghostId)) {
      return {
        ok: false,
        errorCode: 'RATE_LIMITED',
        message: '这个插件已有一条 Agent 请求正在处理',
      };
    }
    if (!this.runner) {
      return {
        ok: false,
        errorCode: 'HOST_NOT_READY',
        message: 'Agent 会话服务尚未准备好',
      };
    }

    if (trigger === 'user-action') {
      if (!this.takeUserAction(payload.userActionToken as string, ghostId, sourceSessionId)) {
        return { ok: false, errorCode: 'TOKEN_EXPIRED', message: '通行票不存在、已用过或已过期' };
      }
    } else this.lastBackgroundAt.set(ghostId, this.now());

    const persistedContent = JSON.stringify({
      text: prompt,
      ghostAgent: {
        schemaVersion: 1,
        ghostId,
        ghostVersion: ghost.manifest.version,
        mode,
        trigger,
        promptTemplate: payload.promptTemplate,
        userMessage,
        eventJson,
      },
    });

    this.inFlightGhosts.add(ghostId);
    try {
      const sharedGuest = this.deps.isSharedGuestCall?.(ghostId) === true;
      const ownerScopeKey = this.deps.getOwnerScopeKey?.();
      const result = await this.runner({
        ghostId,
        ghostVersion: ghost.manifest.version,
        sourceSessionId,
        mode: mode as GhostAgentRunMode,
        prompt,
        persistedContent,
        ...(typeof payload.title === 'string' ? { title: payload.title.trim() } : {}),
      });
      if (!result.ok) return this.mapRunnerFailure(result);
      if (sharedGuest && this.deps.isOwnerBoundaryPending?.() !== true) {
        const active = this.dispatchedGuestSessions.get(ghostId) ?? new Set<{ sessionId: string; ownerScopeKey?: string }>();
        active.add({
          sessionId: result.sessionId,
          ...(ownerScopeKey !== undefined ? { ownerScopeKey } : {}),
        });
        this.dispatchedGuestSessions.set(ghostId, active);
      }
      this.deps.log?.info('ghost agent turn accepted', {
        ghostId,
        sourceSessionId,
        targetSessionId: result.sessionId,
        mode,
        trigger,
        disposition: result.disposition,
      });
      this.maybeRevealSession(trigger, mode as GhostAgentRunMode, result.sessionId);
      return {
        ok: true,
        sessionId: result.sessionId,
        mode: mode as GhostAgentRunMode,
        disposition: result.disposition,
      };
    } catch (err) {
      this.deps.log?.warn('ghost agent runner failed', {
        ghostId,
        error: err instanceof Error ? err.message : String(err),
      });
      return { ok: false, errorCode: 'INTERNAL', message: 'Agent 回合启动失败' };
    } finally {
      this.inFlightGhosts.delete(ghostId);
    }
  }

  private maybeRevealSession(
    trigger: string,
    _mode: GhostAgentRunMode,
    sessionId: string,
  ): void {
    if (trigger !== 'user-action') return;
    try {
      this.onRevealSession?.(sessionId);
    } catch {
    }
  }

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  private sweepExpiredGrants(): void {
    const now = this.now();
    for (const [token, grant] of this.grants) {
      if (grant.expiresAt <= now) this.grants.delete(token);
    }
  }

  private peekUserAction(token: string, ghostId: string): GhostAgentUserActionPeek {
    if (this.deps.userActions) return this.deps.userActions.peek(token, ghostId);
    const peeked = this.peekGrant(token, ghostId);
    if (peeked.ok) return { ok: true, sessionId: peeked.grant.sessionId };
    const errorCode = peeked.result.ok ? 'PERMISSION_DENIED' : peeked.result.errorCode;
    return {
      ok: false,
      errorCode: errorCode === 'TOKEN_EXPIRED' ? 'TOKEN_EXPIRED' : 'PERMISSION_DENIED',
      message: peeked.result.ok ? '' : peeked.result.message,
    };
  }

  private takeUserAction(token: string, ghostId: string, sessionId: string): boolean {
    if (this.deps.userActions) return this.deps.userActions.consume(token, ghostId, sessionId);
    const grant = this.grants.get(token);
    if (!grant || grant.ghostId !== ghostId || grant.sessionId !== sessionId || grant.expiresAt <= this.now()) return false;
    return this.grants.delete(token);
  }

  private peekGrant(
    token: string,
    ghostId: string,
  ):
    | { ok: true; grant: UserActionGrant }
    | { ok: false; result: GhostPipeAgentResult } {
    const grant = this.grants.get(token);
    if (!grant) {
      return {
        ok: false,
        result: { ok: false, errorCode: 'TOKEN_EXPIRED', message: '通行票不存在、已用过或已过期' },
      };
    }
    if (grant.expiresAt <= this.now()) {
      this.grants.delete(token);
      return {
        ok: false,
        result: { ok: false, errorCode: 'TOKEN_EXPIRED', message: '通行票已过期，请重新点击' },
      };
    }
    if (grant.ghostId !== ghostId) {
      return {
        ok: false,
        result: { ok: false, errorCode: 'PERMISSION_DENIED', message: '通行票不属于这个插件' },
      };
    }
    return { ok: true, grant };
  }

  private mapRunnerFailure(result: Extract<GhostAgentTurnRunResult, { ok: false }>): GhostPipeAgentResult {
    const code = result.errorCode;
    if (code === 'HOST_NOT_READY' || code === 'AGENT_NOT_READY') {
      return { ok: false, errorCode: 'HOST_NOT_READY', message: result.message };
    }
    if (code === 'NOT_FOUND') {
      return { ok: false, errorCode: 'SESSION_NOT_FOUND', message: result.message };
    }
    if (code.startsWith('FORK_') || code === 'SOURCE_NEVER_RAN' || code === 'NO_PRIOR_ASSISTANT') {
      return { ok: false, errorCode: 'FORK_FAILED', message: result.message };
    }
    if (code === 'MODEL_UNAVAILABLE' || code === 'ARCHIVED' || code === 'DELETED' || code === 'BUSY'
      || code === 'SESSION_UNAVAILABLE') {
      return { ok: false, errorCode: 'SESSION_UNAVAILABLE', message: result.message };
    }
    return { ok: false, errorCode: 'INTERNAL', message: result.message };
  }
}

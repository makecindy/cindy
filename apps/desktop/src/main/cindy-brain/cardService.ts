import {
  GHOST_CARD_HEIGHT_DEFAULT,
  GHOST_CARD_HEIGHT_MAX,
  GHOST_CARD_HEIGHT_MIN,
  GHOST_CARD_MIN_INTERVAL_MS,
  GHOST_CARD_REOPEN_WINDOW_MS,
  GHOST_CARD_WORKING_WINDOW_MS,
  GHOST_CARD_ID_KEY,
  GHOST_CARD_TURN_END_KEY,
  isTurnEndGhostCardHtml,
  type GhostToolCallResult,
} from '../../shared/ghost.js';
import { markGhostCardSuperseded } from '@cindy/maker-shared/ghost-card-form';

import type { SanitizeCardResult } from './cardSanitizer.js';

export function withCardToken(
  result: GhostToolCallResult,
  hasCard: boolean,
  callId: string,
  turnEnd = false,
): GhostToolCallResult {
  if (!hasCard || !result.ok) return result;
  const token = { [GHOST_CARD_ID_KEY]: callId, ...(turnEnd ? { [GHOST_CARD_TURN_END_KEY]: true } : {}) };
  if (result.result === null || result.result === undefined) {
    return { ok: true, result: token };
  }
  if (typeof result.result === 'object' && !Array.isArray(result.result)) {
    return {
      ok: true,
      result: { ...(result.result as Record<string, unknown>), ...token },
    };
  }
  return result;
}

export function parseCardHeightReport(
  callId: unknown,
  height: unknown,
): { ok: true; callId: string; height: number } | { ok: false; error: string } {
  if (typeof callId !== 'string' || callId.length === 0 || callId.length > 128) {
    return { ok: false, error: 'callId must be a non-empty string' };
  }
  if (typeof height !== 'number' || !Number.isFinite(height)) {
    return { ok: false, error: 'height must be a finite number' };
  }
  return {
    ok: true,
    callId,
    height: Math.min(GHOST_CARD_HEIGHT_MAX, Math.max(GHOST_CARD_HEIGHT_MIN, Math.round(height))),
  };
}

export interface GhostCardRow {
  callId: string;
  ghostId: string;
  sessionId: string | null;
  html: string;
  height: number;
  v: number;
  updatedAt: number;
}

export interface GhostCardPush {
  callId: string;
  sessionId?: string | null;
  ghostId: string;
  logicalGhostId?: string;
  toolUseId: string | null;
  startupToolName?: string;
  html: string;
  animatedHtml: string | null;
  height: number;
  state: 'working' | 'done' | null;
  updatedAt?: number;
}

export interface GhostCardServiceDeps {
  accepted?(ghostId: string, callId: string): void;
  hasCardSlot(ghostId: string): boolean;
  sanitize(html: string): SanitizeCardResult;
  persist(row: GhostCardRow): Promise<void>;
  broadcast(payload: GhostCardPush): void;
  onActivity?(info: {
    callId: string;
    ghostId: string;
    sessionId: string | null;
    state: 'working' | 'done' | null;
  }): void;
  now?(): number;
  log?: {
    debug(msg: string, meta?: Record<string, unknown>): void;
    warn(msg: string, meta?: Record<string, unknown>): void;
  };
}

const GRACE_MS = 10_000;
const SWEEP_MIN_INTERVAL_MS = 30_000;

interface CallEntry {
  ghostId: string;
  logicalGhostId?: string;
  tool?: string;
  toolUseId: string | null;
  startupToolName?: string;
  sessionId: string | null;
  sessionInstanceId?: string;
  remoteHostId: string | null | undefined;
  channel: 'session' | 'script';
  scriptWorkdir: string | null;
  scriptWritePath: string | null;
  hasCard: boolean;
  turnEnd?: boolean;
  lastAcceptedAt: number | null;
  settledAt: number | null;
  reopenedAt: number | null;
  workingSince: number | null;
}

export class GhostCardService {
  private readonly calls = new Map<string, CallEntry>();
  private readonly pendingWrites = new Map<Promise<void>, string>();
  private lastSweepAt = 0;

  constructor(private readonly deps: GhostCardServiceDeps) {}

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  private isWorkingActive(entry: CallEntry, now: number): boolean {
    return entry.workingSince !== null && now - entry.workingSince <= GHOST_CARD_WORKING_WINDOW_MS;
  }

  private sweep(): void {
    const now = this.now();
    if (now - this.lastSweepAt < SWEEP_MIN_INTERVAL_MS) return;
    this.lastSweepAt = now;
    for (const [callId, entry] of this.calls) {
      if (this.isWorkingActive(entry, now)) continue;
      if (entry.reopenedAt !== null) {
        if (now - entry.reopenedAt > GHOST_CARD_REOPEN_WINDOW_MS) this.calls.delete(callId);
        continue;
      }
      if (entry.settledAt !== null && now - entry.settledAt > GRACE_MS) {
        this.calls.delete(callId);
      }
    }
  }

  registerCall(
    callId: string,
    info: {
      ghostId: string;
      logicalGhostId?: string;
      tool?: string;
      toolUseId: string | null;
      startupToolName?: string;
      sessionId: string | null;
      sessionInstanceId?: string;
      remoteHostId?: string | null;
      scriptWorkdir?: string | null;
      scriptWritePath?: string | null;
      channel?: 'script';
    },
  ): void {
    this.sweep();
    this.calls.set(callId, {
      ghostId: info.ghostId,
      ...(info.logicalGhostId !== undefined ? { logicalGhostId: info.logicalGhostId } : {}),
      ...(info.tool !== undefined ? { tool: info.tool } : {}),
      toolUseId: info.toolUseId,
      ...(info.startupToolName ? { startupToolName: info.startupToolName } : {}),
      sessionId: info.sessionId,
      sessionInstanceId: info.sessionInstanceId,
      remoteHostId: info.remoteHostId,
      channel: info.channel ?? 'session',
      scriptWorkdir: info.scriptWorkdir ?? null,
      scriptWritePath: info.scriptWritePath ?? null,
      hasCard: false,
      lastAcceptedAt: null,
      settledAt: null,
      reopenedAt: null,
      workingSince: null,
    });
  }

  finalizeCall(callId: string): boolean {
    const entry = this.calls.get(callId);
    if (!entry) return false;
    entry.settledAt = this.now();
    return entry.hasCard;
  }

  isTurnEnd(callId: string): boolean {
    return this.calls.get(callId)?.turnEnd === true;
  }

  hasCard(callId: string): boolean {
    return this.calls.get(callId)?.hasCard ?? false;
  }

  async flushWrites(): Promise<void> { await Promise.all(this.pendingWrites.keys()); }

  pendingWriteCount(): number {
    return this.pendingWrites.size;
  }

  ownerOf(callId: string): string | null {
    return this.calls.get(callId)?.ghostId ?? null;
  }

  async relocateGhost(fromPart: string, toPart: string): Promise<void> {
    for (const entry of this.calls.values()) {
      if (entry.ghostId === fromPart) entry.ghostId = toPart;
    }
    await Promise.all(
      [...this.pendingWrites]
        .filter(([, ghostId]) => ghostId === fromPart)
        .map(([pending]) => pending),
    );
  }

  callInfoOf(callId: string): { ghostId: string; sessionId: string | null; scriptWorkdir: string | null } | null {
    const e = this.calls.get(callId);
    return e ? { ghostId: e.ghostId, sessionId: e.sessionId, scriptWorkdir: e.scriptWorkdir } : null;
  }

  inFlightCallInfoOf(callId: string): { ghostId: string; sessionId: string | null; sessionInstanceId?: string; remoteHostId: string | null | undefined; scriptWorkdir: string | null; scriptWritePath: string | null; channel: 'session' | 'script'; tool?: string } | null {
    const e = this.calls.get(callId);
    if (!e || e.settledAt !== null || e.reopenedAt !== null) return null;
    return { ghostId: e.ghostId, sessionId: e.sessionId, ...(e.sessionInstanceId ? { sessionInstanceId: e.sessionInstanceId } : {}), remoteHostId: e.remoteHostId, scriptWorkdir: e.scriptWorkdir, scriptWritePath: e.scriptWritePath, channel: e.channel, ...(e.tool !== undefined ? { tool: e.tool } : {}) };
  }

  private toolSession(sender: string, sourceCallId: string): string | null {
    const source = this.inFlightCallInfoOf(sourceCallId);
    return source?.ghostId === sender && source.channel === 'session' ? source.sessionId : null;
  }

  reopenForTool(sender: string, callId: string, sourceCallId: string, target: { ghostId: string; sessionId: string | null }): boolean {
    return this.reopenForToolSession(sender, callId, this.toolSession(sender, sourceCallId), target);
  }

  private reopenForToolSession(
    sender: string,
    callId: string,
    sessionId: string | null,
    target: { ghostId: string; sessionId: string | null },
  ): boolean {
    if (!sessionId || target.ghostId !== sender || sessionId !== target.sessionId) return false;
    this.reopenForAction(callId, target);
    return true;
  }

  async handleToolCardUpdate(
    sender: string,
    payload: unknown,
    readTarget: (callId: string) => Promise<{ ghostId: string; sessionId: string | null } | null>,
    current: () => boolean,
  ): Promise<boolean> {
    if (!payload || typeof payload !== 'object') return false;
    const { callId, sourceCallId } = payload as { callId?: unknown; sourceCallId?: unknown };
    if (typeof callId !== 'string' || typeof sourceCallId !== 'string') return false;
    const sessionId = this.toolSession(sender, sourceCallId);
    if (!sessionId) return false;
    const target = this.callInfoOf(callId) ?? await readTarget(callId);
    if (!target || !current() || !this.reopenForToolSession(sender, callId, sessionId, target)) return false;
    return this.handleCardUpdate(sender, payload).accepted;
  }

  reopenForAction(callId: string, info: { ghostId: string; sessionId: string | null }): void {
    this.sweep();
    const now = this.now();
    const existing = this.calls.get(callId);
    if (existing) {
      existing.settledAt = null;
      existing.reopenedAt = now;
      existing.lastAcceptedAt = null;
      return;
    }
    this.calls.set(callId, {
      ghostId: info.ghostId,
      toolUseId: null,
      sessionId: info.sessionId,
      remoteHostId: undefined,
      channel: 'session',
      scriptWorkdir: null,
      scriptWritePath: null,
      hasCard: true,
      lastAcceptedAt: null,
      settledAt: null,
      reopenedAt: now,
      workingSince: null,
    });
  }

  handleCardUpdate(
    senderGhostId: string,
    payload: unknown,
    hostMail = false,
  ): { accepted: boolean; reason?: string } {
    this.sweep();
    const reject = (reason: string, meta?: Record<string, unknown>) => {
      this.deps.log?.warn(`ghost card-update rejected: ${reason}`, {
        senderGhostId,
        ...meta,
      });
      return { accepted: false, reason };
    };

    if (typeof payload !== 'object' || payload === null) return reject('bad-shape');
    const p = payload as Record<string, unknown>;
    if (p.type !== 'card-update') return reject('bad-shape');
    if (typeof p.callId !== 'string' || p.callId.length === 0 || p.callId.length > 128) {
      return reject('bad-call-id');
    }
    if (typeof p.html !== 'string') return reject('bad-html');
    if (p.v !== undefined && p.v !== 1 && p.v !== 2) return reject('bad-version');
    const cardVersion = p.v === 2 ? 2 : 1;
    if (p.state !== undefined && p.state !== 'working' && p.state !== 'done') {
      return reject('bad-state');
    }
    const activityState = p.state === 'working' || p.state === 'done' ? p.state : null;
    if (p.supersededBy !== undefined && (hostMail || typeof p.supersededBy !== 'string' ||
        p.supersededBy !== p.sourceCallId || p.supersededBy === p.callId || !/^[A-Za-z0-9_:.-]{1,128}$/.test(p.supersededBy))) {
      return reject('bad-superseded-by', { callId: p.callId });
    }
    const supersededBy = typeof p.supersededBy === 'string' ? p.supersededBy : undefined;

    const entry = this.calls.get(p.callId);
    if (!entry) return reject('unknown-call', { callId: p.callId });
    if (entry.ghostId !== senderGhostId) {
      return reject('not-owner', { callId: p.callId, owner: entry.ghostId });
    }
    if (entry.channel === 'script') return reject('script-call-no-card', { callId: p.callId });
    if (!hostMail && !this.deps.hasCardSlot(senderGhostId)) return reject('no-card-slot');

    const now = this.now();
    if (
      !this.isWorkingActive(entry, now) &&
      entry.settledAt !== null &&
      now - entry.settledAt > GRACE_MS
    ) {
      return reject('too-late', { callId: p.callId });
    }
    if (
      entry.lastAcceptedAt !== null &&
      now - entry.lastAcceptedAt < GHOST_CARD_MIN_INTERVAL_MS && !hostMail
    ) {
      return reject('rate-limited', { callId: p.callId });
    }

    const heightRaw = typeof p.height === 'number' && Number.isFinite(p.height)
      ? Math.round(p.height)
      : GHOST_CARD_HEIGHT_DEFAULT;
    const height = Math.min(GHOST_CARD_HEIGHT_MAX, Math.max(GHOST_CARD_HEIGHT_MIN, heightRaw));

    const sanitized = hostMail ? { ok: true as const, html: p.html, animatedHtml: undefined } : this.deps.sanitize(p.html);
    if (!sanitized.ok) return reject(`sanitize:${sanitized.reason}`, { callId: p.callId });

    entry.hasCard = true;
    entry.turnEnd = isTurnEndGhostCardHtml(sanitized.html);
    entry.lastAcceptedAt = now;
    if (activityState === 'working') {
      if (entry.workingSince === null) entry.workingSince = now;
    } else if (activityState === 'done') {
      entry.workingSince = null;
    }

    const html = supersededBy ? markGhostCardSuperseded(sanitized.html, supersededBy) : sanitized.html;
    const row: GhostCardRow = {
      callId: p.callId,
      ghostId: senderGhostId,
      sessionId: entry.sessionId,
      html,
      height,
      v: cardVersion,
      updatedAt: now,
    };
    this.deps.accepted?.(senderGhostId, typeof p.sourceCallId === 'string' ? p.sourceCallId : p.callId);
    const pending = this.deps.persist(row).catch((err) => {
      this.deps.log?.warn('ghost card persist failed', {
        callId: p.callId,
        error: err instanceof Error ? err.message : String(err),
      });
    }).finally(() => {
      this.pendingWrites.delete(pending);
    });
    this.pendingWrites.set(pending, senderGhostId);
    this.deps.broadcast({
      callId: p.callId,
      sessionId: entry.sessionId,
      ghostId: senderGhostId,
      ...(entry.logicalGhostId !== undefined ? { logicalGhostId: entry.logicalGhostId } : {}),
      toolUseId: entry.toolUseId,
      ...(entry.startupToolName ? { startupToolName: entry.startupToolName } : {}),
      html,
      animatedHtml: supersededBy ? null : sanitized.animatedHtml ?? null,
      height,
      state: activityState,
      updatedAt: now,
    });
    if (entry.reopenedAt !== null || activityState !== null) {
      this.deps.onActivity?.({
        callId: p.callId,
        ghostId: senderGhostId,
        sessionId: entry.sessionId,
        state: activityState,
      });
    }
    this.deps.log?.debug('ghost card accepted', { callId: p.callId, height });
    return { accepted: true };
  }
}

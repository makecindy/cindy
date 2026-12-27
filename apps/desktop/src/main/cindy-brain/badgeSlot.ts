import {
  GHOST_BADGE_MIN_INTERVAL_MS,
  GHOST_BADGE_SUMMARY_MAX_CHARS,
  type GhostPipeBadgeResult,
  type InstalledGhost,
} from '../../shared/ghost.js';
import { sanitizeGhostNoticeText } from './notifySlot.js';

export interface GhostBadgePush {
  ghostId: string;
  unread: boolean;
  summary?: string;
  at?: number;
}

export interface BadgeSlotDeps {
  getGhost(id: string): InstalledGhost | null;
  mark(ghostId: string, summary: string | undefined, at: number): boolean;
  clear(ghostId: string): boolean;
  broadcast(payload: GhostBadgePush): void;
  alertPhone?(ghost: InstalledGhost, at: number): void;
  now?(): number;
  log?: {
    info: (msg: string, meta?: Record<string, unknown>) => void;
    warn: (msg: string, meta?: Record<string, unknown>) => void;
  };
}

export class GhostBadgeSlot {
  private readonly lastMarkedAt = new Map<string, number>();

  constructor(private readonly deps: BadgeSlotDeps) {}

  handleBadge(ghostId: string, payload: unknown): GhostPipeBadgeResult {
    const p = payload as { unread?: unknown; summary?: unknown };

    const ghost = this.deps.getGhost(ghostId);
    if (!ghost || !ghost.enabled) {
      return { ok: false, message: '意识不在可用状态' };
    }
    if (ghost.manifest.badge !== true) {
      return {
        ok: false,
        message: '本意识未声明 badge 能力,无权点亮未读角标(需在 ghost.json 中声明 "badge": true 并重新装入)',
      };
    }

    if (typeof p?.unread !== 'boolean') {
      return { ok: false, message: 'unread 必须是布尔值' };
    }

    if (!p.unread) {
      const changed = this.deps.clear(ghostId);
      if (changed) {
        this.deps.broadcast({ ghostId, unread: false });
        this.deps.log?.info('ghost badge cleared by plugin', { ghostId });
      }
      return { ok: true };
    }

    let summary: string | undefined;
    if (p.summary !== undefined) {
      if (typeof p.summary !== 'string') {
        return { ok: false, message: 'summary 必须是字符串' };
      }
      const cleaned = sanitizeGhostNoticeText(p.summary).replace(/\n+/g, ' ').trim();
      if (cleaned.length > GHOST_BADGE_SUMMARY_MAX_CHARS) {
        return { ok: false, message: `summary 过长(上限 ${GHOST_BADGE_SUMMARY_MAX_CHARS} 字符)` };
      }
      if (cleaned.length > 0) summary = cleaned;
    }

    const now = this.deps.now?.() ?? Date.now();
    const last = this.lastMarkedAt.get(ghostId);
    if (last !== undefined && now - last < GHOST_BADGE_MIN_INTERVAL_MS) {
      return {
        ok: false,
        message: `角标上报过于频繁(同一意识最小间隔 ${GHOST_BADGE_MIN_INTERVAL_MS} 毫秒),本条已丢弃`,
      };
    }
    if (!this.deps.mark(ghostId, summary, now)) {
      this.deps.log?.warn('ghost badge dropped: ledger write failed', { ghostId });
      return { ok: false, message: '未读角标写入失败(主机侧存储不可用),本条未生效' };
    }
    this.lastMarkedAt.set(ghostId, now);

    this.deps.broadcast({ ghostId, unread: true, ...(summary ? { summary } : {}), at: now });
    try {
      this.deps.alertPhone?.(ghost, now);
    } catch {
      this.deps.log?.warn('plugin alert dispatch failed');
    }
    this.deps.log?.info('ghost badge marked', { ghostId, hasSummary: summary !== undefined });
    return { ok: true };
  }

  forget(ghostId: string): void {
    this.lastMarkedAt.delete(ghostId);
  }
}

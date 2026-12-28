import {
  GHOST_NOTIFY_MAX_CHARS,
  GHOST_NOTIFY_MIN_INTERVAL_MS,
  GHOST_NOTIFY_TONES,
  type GhostNotifyTone,
  type GhostPipeNotifyResult,
  type InstalledGhost,
} from '../../shared/ghost.js';

export interface GhostNotifyPush {
  ghostId: string;
  name: string;
  iconDataUrl?: string;
  text: string;
  tone: GhostNotifyTone;
}

export interface NotifySlotDeps {
  onAccepted?(id: string): void;
  getGhost(id: string): InstalledGhost | null;
  broadcast(payload: GhostNotifyPush): void;
  deliverMobile?(pageId: string, payload: GhostNotifyPush): boolean;
  now?(): number;
  log?: {
    info: (msg: string, meta?: Record<string, unknown>) => void;
    warn: (msg: string, meta?: Record<string, unknown>) => void;
  };
}

// eslint-disable-next-line no-control-regex
const CONTROL_CHARS_RE = /[\u0000-\u0009\u000B-\u001F\u007F]/g;

export function sanitizeGhostNoticeText(raw: string): string {
  return raw.replace(/\r\n?/g, '\n').replace(CONTROL_CHARS_RE, '').trim();
}

export class GhostNotifySlot {
  private readonly lastSentAt = new Map<string, number>();

  constructor(private readonly deps: NotifySlotDeps) {}

  handleNotify(ghostId: string, payload: unknown): GhostPipeNotifyResult {
    const p = payload as { text?: unknown; tone?: unknown; mobilePageId?: unknown };
    if (p?.mobilePageId !== undefined && (typeof p.mobilePageId !== 'string' || !/^[a-f0-9-]{36}$/.test(p.mobilePageId))) return { ok: false, message: 'Invalid mobile page context' };

    const ghost = this.deps.getGhost(ghostId);
    if (!ghost || !ghost.enabled) {
      return { ok: false, message: '意识不在可用状态' };
    }
    if (ghost.manifest.notify !== true) {
      return { ok: false, message: '本意识未声明 notify 能力,无权弹系统提示' };
    }

    if (typeof p?.text !== 'string') {
      return { ok: false, message: 'text 必须是字符串' };
    }
    const text = sanitizeGhostNoticeText(p.text);
    if (text.length === 0) {
      return { ok: false, message: 'text 不能为空' };
    }
    if (text.length > GHOST_NOTIFY_MAX_CHARS) {
      return { ok: false, message: `text 过长(上限 ${GHOST_NOTIFY_MAX_CHARS} 字符)` };
    }

    let tone: GhostNotifyTone = 'info';
    if (p.tone !== undefined) {
      if (typeof p.tone !== 'string' || !(GHOST_NOTIFY_TONES as readonly string[]).includes(p.tone)) {
        return { ok: false, message: `未知语气(可用:${GHOST_NOTIFY_TONES.join(' / ')})` };
      }
      tone = p.tone as GhostNotifyTone;
    }

    const now = this.deps.now?.() ?? Date.now();
    const last = this.lastSentAt.get(ghostId);
    if (last !== undefined && now - last < GHOST_NOTIFY_MIN_INTERVAL_MS) {
      return {
        ok: false,
        message: `提示过于频繁(同一意识最小间隔 ${GHOST_NOTIFY_MIN_INTERVAL_MS / 1000} 秒),本条已丢弃`,
      };
    }
    const notice: GhostNotifyPush = {
      ghostId,
      name: ghost.manifest.name,
      ...(ghost.iconDataUrl ? { iconDataUrl: ghost.iconDataUrl } : {}),
      text,
      tone,
    };
    if (typeof p.mobilePageId === 'string') {
      if (!this.deps.deliverMobile?.(p.mobilePageId, notice)) return { ok: false, message: 'Mobile page is no longer available' };
    } else this.deps.broadcast(notice);
    this.lastSentAt.set(ghostId, now);
    try { this.deps.onAccepted?.(ghostId); } catch { }
    this.deps.log?.info('ghost notify shown', { ghostId, tone, chars: text.length });
    return { ok: true };
  }
}

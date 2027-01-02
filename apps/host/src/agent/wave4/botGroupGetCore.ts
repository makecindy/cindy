import { z } from 'zod';
import type { BotGroupDetail, BotGroupGetOptions, BotGroupGetResult } from '@cindy/maker-shared/botGroupChat';
import { chatErrorDiagnostic, chatGroupFailure, rateLimitDeadline } from '../../../../desktop/src/main/maker-ipc/chatServerErrors.js';
import { isIpcError } from '../../../../desktop/src/shared/ipc-errors.js';

type Check = () => void;

const id = z.string().min(1).max(256);

export const botGroupGetOptions = z.object({
  cacheOnly: z.boolean().optional(),
  conversationKind: z.literal('direct').optional(),
  beforeSequence: z.number().int().positive().optional(),
  afterSequence: z.string().regex(/^\d+$/).max(30).optional(),
  limit: z.number().int().min(1).max(100).optional(),
  sourceMessageIds: z.array(id).max(1000).optional(),
  shownShares: z.array(z.object({ id, messageId: id, threadRootId: id, sharerId: z.string().min(1).max(200).optional() })).max(1000).optional(),
  includeHistoricalThreads: z.boolean().optional(),
});

export interface BotGroupDisplayHistory {
  canDisplay(room: string): boolean;
  read(room: string, options?: { repair?: boolean }): BotGroupDetail | null;
  save(room: string, group: BotGroupDetail, canCommit: () => boolean): void;
  forget(room: string): void;
}

export type BotGroupLiveSignal = { kind: 'page'; group: BotGroupDetail } | { kind: 'present' } | { kind: 'departed' };

export interface BotGroupLiveView {
  group?: BotGroupDetail;
  departed: boolean;
  stale: boolean;
}

export interface BotGroupLiveState {
  begin(room: string): number;
  settle(room: string, token: number, signal: BotGroupLiveSignal): boolean;
  read(room: string): BotGroupLiveView;
  updatePage(room: string, group: BotGroupDetail): void;
  current(room: string, token: number): boolean;
  retire(room: string, token: number): void;
}

export function createBotGroupLiveState(limit = 256, markLimit = 4096): BotGroupLiveState {
  let next = 0;
  let floor = 0;
  let overflowed = false;
  const rooms = new Map<string, { token: number; group?: BotGroupDetail; pageToken?: number }>();
  const marks = new Map<string, { token: number; departed: boolean }>();
  const mark = (room: string, value: { token: number; departed: boolean }) => {
    marks.delete(room);
    marks.set(room, value);
    if (marks.size > markLimit) {
      marks.delete(marks.keys().next().value!);
      overflowed = true;
    }
  };
  return {
    begin: () => ++next,
    settle(room, token, signal) {
      const known = rooms.get(room);
      const marked = marks.get(room);
      if ((known && known.token > token) || (marked && marked.token > token)) return false;
      if (signal.kind === 'departed') {
        rooms.delete(room);
        mark(room, { token, departed: true });
        return true;
      }
      if (!known && !marked && token < floor) return false;
      if (marked) mark(room, { token, departed: false });
      rooms.delete(room);
      rooms.set(room, signal.kind === 'page'
        ? { token, group: signal.group, pageToken: token }
        : { token, group: known?.group, pageToken: known?.pageToken });
      if (rooms.size > limit) {
        const [, evicted] = rooms.entries().next().value!;
        rooms.delete(rooms.keys().next().value!);
        floor = Math.max(floor, evicted.token);
      }
      return true;
    },
    read(room) {
      const marked = marks.get(room);
      return { group: marked?.departed ? undefined : rooms.get(room)?.group, departed: !!marked?.departed, stale: !!marked || overflowed };
    },
    updatePage(room, group) {
      const known = rooms.get(room);
      if (known?.group) known.group = group;
    },
    current(room, token) {
      return rooms.get(room)?.pageToken === token;
    },
    retire(room, token) {
      const marked = marks.get(room);
      if (marked && !marked.departed && marked.token === token) marks.delete(room);
    },
  };
}

export interface BotGroupCloudRead {
  group: BotGroupDetail;
  joined: boolean;
}

export interface BotGroupGetAccess {
  read(): void;
  canWrite(): boolean;
  retainWrite(): () => boolean;
}

export interface BotGroupUpgrade {
  roomId: string;
  complete: boolean;
}

export interface BotGroupGetPorts {
  hasLocalGroup(room: string): boolean | Promise<boolean>;
  upgradedRoom?(room: string, check: Check): BotGroupUpgrade | null | Promise<BotGroupUpgrade | null>;
  isHidden(room: string): boolean;
  readCloud(room: string, options: BotGroupGetOptions, check: Check, commit: () => boolean): Promise<BotGroupCloudRead>;
  history(): BotGroupDisplayHistory | null;
  live?(): BotGroupLiveState | null;
  firstPage?(room: string, saved: BotGroupDetail | null): BotGroupDetail | null;
  now?(): number;
}

const RATE_LIMIT_FALLBACK_MS = 15_000;
const MISSING_CODES = new Set(['CONVERSATION_NOT_FOUND', 'NOT_FOUND', 'PERMISSION_DENIED', 'ROLE_REQUIRED']);
const READER_CHURN = new Set(['OWNER_CHANGED', 'HOLD_ADVANCED', 'CHAT_READ_INTERRUPTED', 'CHAT_AUTHORITY_CHANGED']);
const notReady = { ok: false, errorCode: 'HOST_NOT_READY', message: 'HOST_NOT_READY' } as const;
const kindOf = (group: BotGroupDetail) => group.conversationKind === 'direct' ? 'direct' : 'group';

class HiddenRoom extends Error {
  constructor() { super('CONVERSATION_NOT_FOUND'); }
}

function missingOrDenied(error: unknown) {
  const { code, status } = chatErrorDiagnostic(error);
  return MISSING_CODES.has(code) || status === 403 || status === 404 || status === 410;
}

export function createBotGroupGetCore(ports: BotGroupGetPorts) {
  return async function getGroup(rawRoom: unknown, rawOptions: unknown, access: BotGroupGetAccess): Promise<BotGroupGetResult> {
    access.read();
    const room = id.safeParse(rawRoom);
    const parsed = botGroupGetOptions.safeParse(rawOptions ?? {});
    if (!room.success || !parsed.success || (parsed.data.cacheOnly === true
      && (parsed.data.beforeSequence !== undefined || parsed.data.afterSequence !== undefined))) {
      return { ok: false, errorCode: 'INVALID_PARAMS', message: 'INVALID_PARAMS' };
    }
    const target = room.data;
    let cloud = target;
    let upgraded = false;
    const options = parsed.data;
    const check: Check = () => access.read();
    const writable = () => {
      try { access.read(); return access.canWrite(); } catch { return false; }
    };
    const visible = () => {
      check();
      if (ports.isHidden(target) || ports.isHidden(cloud)) throw new HiddenRoom();
    };
    const forget = (history: BotGroupDisplayHistory) => {
      history.forget(cloud);
      if (cloud !== target) history.forget(target);
    };
    const live = options.cacheOnly !== true;
    const state = ports.live?.() ?? null;
    let token: number | undefined;
    const settle = (signal: BotGroupLiveSignal) => token === undefined || !state || state.settle(cloud, token, signal);
    try {
      visible();
      const history = ports.history();
      if (!live) {
        const known = state?.read(target);
        if (known?.departed) throw new Error('CONVERSATION_NOT_FOUND');
        const trusted = !known?.stale && history?.canDisplay(target);
        const saved = known?.group ?? (trusted ? history!.read(target, { repair: false }) : null);
        const shown = options.conversationKind !== 'direct' && ports.firstPage && (trusted || known?.group)
          ? ports.firstPage(target, saved) : saved;
        visible();
        if (shown && kindOf(shown) !== (options.conversationKind ?? 'group')) throw new Error('NOT_A_GROUP');
        if (shown) return { ok: true, group: shown };
        throw new Error('CONVERSATION_NOT_FOUND');
      }
      const upgrade = ports.upgradedRoom ? await ports.upgradedRoom(target, check) : null;
      check();
      if (upgrade) {
        if (!upgrade.complete) return notReady;
        upgraded = true;
        cloud = id.parse(upgrade.roomId);
        visible();
      }
      const started = state?.begin(cloud);
      token = started;
      const keep = writable() ? access.retainWrite() : () => false;
      const current = () => keep() && (!state || started === undefined || state.current(cloud, started));
      const { group, joined } = await ports.readCloud(cloud, options, check, current);
      visible();
      const latest = options.beforeSequence === undefined && options.afterSequence === undefined;
      const complete = joined && latest && !group.metadataRetryAt && writable();
      const newest = settle(!joined ? { kind: 'departed' } : complete ? { kind: 'page', group } : { kind: 'present' });
      if (!newest && state?.read(cloud).departed) {
        check();
        return chatGroupFailure(new Error('CONVERSATION_NOT_FOUND'));
      }
      if (newest && history && writable()) {
        if (!joined) forget(history);
        else if (complete) {
          if (state?.read(cloud).stale) history.forget(cloud);
          history.save(cloud, group, current);
          if (started !== undefined) state?.retire(cloud, started);
        }
      }
      check();
      return { ok: true, group };
    } catch (error) {
      check();
      if (isIpcError(error)) throw error;
      if (error instanceof z.ZodError) return { ok: false, errorCode: 'INVALID_PARAMS', message: 'INVALID_PARAMS' };
      const { code } = chatErrorDiagnostic(error);
      if (READER_CHURN.has(code)) return notReady;
      if (code === 'NOT_A_GROUP') return chatGroupFailure(error);
      const hidden = error instanceof HiddenRoom || ports.isHidden(target) || ports.isHidden(cloud);
      if (live && !hidden && !upgraded) {
        const localOnly = await Promise.resolve().then(() => ports.hasLocalGroup(target)).catch(() => true);
        check();
        if (localOnly) return notReady;
      }
      if (live && (hidden || missingOrDenied(error))) {
        const newest = hidden || settle({ kind: 'departed' });
        const history = ports.history();
        if (newest && history && writable()) forget(history);
      }
      if (hidden) return chatGroupFailure(new HiddenRoom());
      const retryAt = rateLimitDeadline(error, RATE_LIMIT_FALLBACK_MS, ports.now?.());
      return { ...chatGroupFailure(error), ...(retryAt === undefined ? {} : { retryAt }) };
    }
  };
}

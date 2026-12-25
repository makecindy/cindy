import { StandbyFileError, createStandbyFileStore, type StandbyFileIo, type StandbyFileStore } from './providerShareStandbyFileCore.js';

export const PROVIDER_SHARE_STANDBY_MEMBERS_NOTES = {
  file: 'provider-share-standby-members.json：{ members: { [访客 peer]: { joinedAt, pendingCleanup? } } }，与桌面 providerShareAvailabilityGuests 同格式、同上限（4 MiB、20000 行）。',
  states: '缺文件＝空名单；空文件、坏 JSON、字段形状不对、超限、读盘报错＝读不出：read、pending、replace 一律抛错，fence 返回 unreadable，文件字节不动。待清理行（pendingCleanup）在替换时按原样带着，清理完成后才被删除或改回 { joinedAt }。',
} as const;

export const STANDBY_MEMBERS_MAX_BYTES = 4 * 1024 * 1024;
export const STANDBY_MEMBERS_MAX_ROWS = 20_000;

export interface StandbyMember { joinedAt: number; pendingCleanup?: boolean }
export type StandbyFence = 'none' | 'clean' | 'pending_cleanup' | 'unreadable';

function validMember(row: unknown): row is StandbyMember {
  if (!row || typeof row !== 'object' || Array.isArray(row)) return false;
  const { joinedAt, pendingCleanup } = row as Record<string, unknown>;
  return Number.isSafeInteger(joinedAt) && (joinedAt as number) >= 0 &&
    (pendingCleanup === undefined || typeof pendingCleanup === 'boolean');
}

export function createStandbyMembers(io: StandbyFileIo, store: StandbyFileStore<StandbyMember> = createStandbyFileStore<StandbyMember>({
  io, field: 'members', validRow: validMember, maxBytes: STANDBY_MEMBERS_MAX_BYTES, maxRows: STANDBY_MEMBERS_MAX_ROWS,
})) {
  return {
    read(peer: string) {
      const file = store.ready();
      const row = Object.hasOwn(file.rows, peer) ? file.rows[peer] : undefined;
      return { version: file.version(peer), member: row ? { ...row } : null, size: file.size };
    },
    replace(peer: string, version: string, member: StandbyMember | null, beforeWrite: () => void) {
      return store.replaceRow(peer, version, member, beforeWrite);
    },
    pending(): string[] {
      const file = store.ready();
      return Object.entries(file.rows).filter(([, row]) => row.pendingCleanup === true).map(([peer]) => peer);
    },
    known(): string[] {
      return Object.keys(store.ready().rows);
    },
    fence(peer: string): StandbyFence {
      const file = store.view();
      if (file.status !== 'ready') return 'unreadable';
      const row = Object.hasOwn(file.rows, peer) ? file.rows[peer] : undefined;
      if (!row) return 'none';
      return row.pendingCleanup === true ? 'pending_cleanup' : 'clean';
    },
    isUnreadable(error: unknown): boolean {
      return error instanceof StandbyFileError && error.code === 'UNREADABLE';
    },
  };
}

export type StandbyMembers = ReturnType<typeof createStandbyMembers>;

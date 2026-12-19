import { parseSharedTaskSnapshot, SHARED_TASK_MAX_SNAPSHOT_GUESTS, type SharedTaskIdentity, type SharedTaskSnapshot } from './sharedTask.js';
import { sharedTaskDeviceId } from './protocol.js';

export const SHARED_TASK_HOST_CHANNEL = 'maker:shared-task';
export const SHARED_TASK_ACCOUNT_CHANNEL = 'shared-task:account';
export interface SharedTaskOfflineRetention {
  readonly minutes: number;
  readonly permanent: boolean;
}
export function parseSharedTaskOfflineRetention(value: unknown): SharedTaskOfflineRetention | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const { minutes, permanent } = value as Record<string, unknown>;
  if (typeof permanent !== 'boolean' || typeof minutes !== 'number' || !Number.isInteger(minutes) || minutes < 0 || minutes > 1440) return undefined;
  return Object.freeze({ minutes, permanent });
}
export type SharedTaskHostCommand =
  | { action: 'state' | 'open'; sessionId: string }
  | { action: 'offlineRetention'; sharedTaskId: string; retention: SharedTaskOfflineRetention }
  | { action: 'invite' | 'close'; sharedTaskId: string }
  | { action: 'remove'; sharedTaskId: string; memberId: string };
export type SharedTaskAccountCommand =
  | { action: 'list'; fresh?: true; includePendingGuests?: true }
  | { action: 'owned'; fresh?: true }
  | { action: 'close'; sharedTaskId?: string; all?: true }
  | { action: 'get' | 'leave'; sharedTaskId: string }
  | { action: 'join'; invitation: string; displayName: string }
  | { action: 'settings'; guestDelegation?: boolean };
export interface SharedTaskSettings {
  guestDelegation: boolean;
}
export interface SharedTaskHostState {
  available: boolean;
  detail: SharedTaskDetail | null;
}

export interface SharedTaskListItem extends SharedTaskIdentity {
  title: string;
  revision: number;
  sessionSource?: string | null;
}
export type SharedTaskListing = SharedTaskListItem[] & {
  unavailableSharedTaskIds?: readonly string[];
  authorityIncomplete?: true;
  pendingGuestPeers?: ReadonlySet<string>;
};
export type SharedTaskGuestList = { sharedTasks: SharedTaskListItem[]; pendingGuestPeers: string[] };
export type SharedTaskOwnedItem = SharedTaskListItem & { local: boolean };
export interface SharedTaskCloseResult { closed: string[]; failed: { sharedTaskId: string }[] }
export interface SharedTaskDetail extends SharedTaskSnapshot {
  readonly offlineRetention?: SharedTaskOfflineRetention;
  readonly title: string;
  readonly sessionSource?: string | null;
  readonly memberLabels: readonly { memberId: string; displayName: string; joinedAt: number | null }[];
}
export interface SharedTaskApiOptions {
  request(path: string, options: { method: 'GET' | 'POST'; body?: unknown; isCurrent(): boolean;
    observeResponse?(value: unknown): void }): Promise<unknown>;
  captureScope(): { isCurrent(): boolean };
}

function row(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid sharedTask response');
  return value as Record<string, unknown>;
}
function id(value: unknown): string {
  if (typeof value !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(value)) throw new Error('Invalid sharedTask identifier');
  return value;
}
function label(value: unknown): string {
  if (typeof value !== 'string' || !value.trim() || value.length > 128 || /[\u0000-\u001f\u007f]/.test(value)) throw new Error('Invalid sharedTask label');
  return value;
}
function sharedTaskTitle(value: unknown): string {
  if (typeof value !== 'string' || !value.trim() || /[\u0000-\u001f\u007f]/.test(value)) throw new Error('Invalid sharedTask title');
  const title = value.trim();
  let end = Math.min(title.length, 128);
  if (end < title.length && /[\uD800-\uDBFF]/.test(title[end - 1] ?? '') && /[\uDC00-\uDFFF]/.test(title[end] ?? '')) end--;
  return title.slice(0, end);
}
function integer(value: unknown, min = 1): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min) throw new Error('Invalid sharedTask number');
  return value;
}
function array(value: unknown, max: number): unknown[] {
  if (!Array.isArray(value) || value.length > max) throw new Error('Invalid sharedTask list');
  return value;
}
function matching(value: unknown, expected: string): string {
  if (id(value) !== expected) throw new Error('SharedTask response scope mismatch');
  return expected;
}
function optionalSessionSource(value: unknown): string | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (typeof value !== 'string' || value.length > 64 || /[\u0000-\u001f\u007f]/.test(value)) {
    return undefined;
  }
  return value;
}
function isInvalidParamsError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const record = error as { code?: unknown; message?: unknown };
  if (record.code === 'INVALID_PARAMS') return true;
  return typeof record.message === 'string' && /\[INVALID_PARAMS\]/.test(record.message);
}

export class SharedTaskScopeChangedError extends Error {
  constructor() { super('SharedTask account or region changed'); this.name = 'SharedTaskScopeChangedError'; }
}

export function createSharedTaskApi(options: SharedTaskApiOptions) {
  async function request(path: string, method: 'GET' | 'POST' = 'GET', body?: unknown, observe?: (value: Record<string, unknown>) => void): Promise<Record<string, unknown>> {
    const scope = options.captureScope();
    if (!scope.isCurrent()) throw new SharedTaskScopeChangedError();
    let observed = false;
    const observeResponse = observe ? (value: unknown) => { observe(row(value)); observed = true; } : undefined;
    const value = await options.request(`/api/device-link/shared-tasks${path}`, {
      method, ...(body === undefined ? {} : { body }), isCurrent: () => scope.isCurrent(),
      ...(observeResponse ? { observeResponse } : {}),
    });
    const parsed = row(value);
    if (!observed) observe?.(parsed);
    if (!scope.isCurrent()) throw new SharedTaskScopeChangedError();
    return parsed;
  }
  const route = (sharedTaskId: string) => `/${encodeURIComponent(id(sharedTaskId))}`;
  return {
    async create(
      sessionId: string,
      title: string,
      observeCommitted?: (sharedTaskId: string) => void,
      createOptions?: { sessionSource?: string | null },
    ) {
      const normalizedSessionId = id(sessionId);
      const normalizedTitle = sharedTaskTitle(title);
      const sessionSource = optionalSessionSource(createOptions?.sessionSource);
      const observe = (value: Record<string, unknown>) => {
        observeCommitted?.(id(value.sharedTaskId));
      };
      let value: Record<string, unknown>;
      try {
        value = await request(
          '',
          'POST',
          {
            sessionId: normalizedSessionId,
            title: normalizedTitle,
            ...(sessionSource !== undefined ? { sessionSource } : {}),
          },
          observe,
        );
      } catch (error) {
        if (sessionSource === undefined || !isInvalidParamsError(error)) throw error;
        value = await request(
          '',
          'POST',
          { sessionId: normalizedSessionId, title: normalizedTitle },
          observe,
        );
      }
      return { sharedTaskId: id(value.sharedTaskId), revision: integer(value.revision) };
    },
    async list(): Promise<SharedTaskListing> {
      const value = await request('');
      const seen = new Set<string>();
      const result: SharedTaskListing = array(value.sharedTasks, 10_000).map((item) => {
        const value = row(item);
        const sharedTaskId = id(value.sharedTaskId);
        if (seen.has(sharedTaskId)) throw new Error('Duplicate sharedTask');
        seen.add(sharedTaskId);
        const sessionSource = optionalSessionSource(value.sessionSource);
        return {
          sharedTaskId,
          sessionId: id(value.sessionId),
          ownerAccountId: id(value.ownerAccountId),
          hostDeviceId: sharedTaskDeviceId(value.hostDeviceId),
          title: label(value.title),
          revision: integer(value.revision),
          ...(sessionSource !== undefined ? { sessionSource } : {}),
        };
      });
      if (value.unavailableSharedTaskIds !== undefined) Object.defineProperty(result, 'unavailableSharedTaskIds', {
        value: Object.freeze(array(value.unavailableSharedTaskIds, 10_000).map(id)), enumerable: false,
      });
      if (value.authorityIncomplete === true) Object.defineProperty(result, 'authorityIncomplete', { value: true, enumerable: false });
      if (result.authorityIncomplete && value.pendingGuestPeers instanceof Set) Object.defineProperty(result, 'pendingGuestPeers', {
        value: value.pendingGuestPeers, enumerable: false,
      });
      return result;
    },
    async get(sharedTaskId: string): Promise<SharedTaskDetail> {
      const value = await request(route(sharedTaskId));
      matching(value.sharedTaskId, sharedTaskId);
      const snapshot = parseSharedTaskSnapshot(value);
      const memberLabels = array(value.guests, SHARED_TASK_MAX_SNAPSHOT_GUESTS).map((item) => {
        const member = row(item);
        return Object.freeze({ memberId: id(member.memberId), displayName: label(member.displayName),
          joinedAt: member.joinedAt === null ? null : integer(member.joinedAt, 0) });
      });
      const sessionSource = optionalSessionSource(value.sessionSource);
      const offlineRetention = parseSharedTaskOfflineRetention(value.offlineRetention);
      return Object.freeze({
        ...snapshot,
        ...(offlineRetention ? { offlineRetention } : {}),
        title: label(value.title),
        ...(sessionSource !== undefined ? { sessionSource } : {}),
        memberLabels: Object.freeze(memberLabels),
      });
    },
    async setOfflineRetention(sharedTaskId: string, retention: SharedTaskOfflineRetention) {
      const body = parseSharedTaskOfflineRetention(retention);
      if (!body) throw new Error('Invalid offline retention');
      const value = await request(`${route(sharedTaskId)}/offline-retention`, 'POST', body);
      matching(value.sharedTaskId, sharedTaskId);
      const saved = parseSharedTaskOfflineRetention(value.offlineRetention);
      if (!saved || saved.minutes !== body.minutes || saved.permanent !== body.permanent) throw new Error('Offline retention was not saved');
      return { sharedTaskId, revision: integer(value.revision), offlineRetention: saved };
    },
    async invite(sharedTaskId: string) {
      const value = await request(`${route(sharedTaskId)}/invites`, 'POST', {});
      matching(value.sharedTaskId, sharedTaskId);
      if (typeof value.invitation !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(value.invitation)) throw new Error('Invalid sharedTask invitation');
      return { sharedTaskId, invitation: value.invitation };
    },
    async join(invitation: string, displayName: string) {
      if (!/^[A-Za-z0-9_-]{43}$/.test(invitation)) throw new Error('Invalid sharedTask invitation');
      const value = await request('/join', 'POST', { invitation, displayName: label(displayName) });
      if (value.status !== 'joined' || typeof value.created !== 'boolean') throw new Error('Invalid sharedTask admission');
      return { sharedTaskId: id(value.sharedTaskId), memberId: id(value.memberId), status: value.status,
        created: value.created };
    },
    async remove(sharedTaskId: string, memberId: string) {
      const value = await request(`${route(sharedTaskId)}/members/${encodeURIComponent(id(memberId))}/remove`, 'POST', {});
      if (value.status !== 'removed') throw new Error('Invalid sharedTask removal response');
      return { memberId: matching(value.memberId, memberId), status: 'removed' as const };
    },
    async leave(sharedTaskId: string) {
      const value = await request(`${route(sharedTaskId)}/leave`, 'POST', {});
      if (value.status !== 'left') throw new Error('Invalid sharedTask departure response');
      return { memberId: id(value.memberId), status: 'left' as const };
    },
    async close(sharedTaskId: string) {
      const value = await request(`${route(sharedTaskId)}/close`, 'POST', {});
      if (value.status !== 'closed') throw new Error('Invalid sharedTask closure response');
      return { sharedTaskId: matching(value.sharedTaskId, sharedTaskId), status: 'closed' as const };
    },
  };
}

export type SharedTaskApi = ReturnType<typeof createSharedTaskApi>;

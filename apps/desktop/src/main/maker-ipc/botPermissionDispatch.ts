import type { Session } from '@cindy/maker-core';
import { dingTalkTemporaryAutoGeneration } from '../im/shared/temporaryTurnPermission.js';
import { effectiveBotLanePermissionMode } from '../../shared/botGroupChat.js';
import { createIpcError } from '../../shared/ipc-errors.js';
import { getCurrentDbClientSnapshot } from '../localDb/client/current.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import { isSendToSessionLockHeldByCurrentCall } from './sendToSessionLock.js';

interface PermissionRevision {
  revision: number;
  pending: number;
  failures: number;
  changes: Promise<void>;
}
const revisions = new WeakMap<object, Map<string, PermissionRevision>>();

export async function awaitBotPermissionDispatch(sessionId: string, signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted();
  const owner = getCurrentDbClientSnapshot();
  if (!owner) return;
  const [link] = await owner.client.query<{ botId: string }>(`SELECT l.bot_id AS botId FROM bot_session_links l
    JOIN sessions s ON s.id = l.session_id WHERE l.session_id = ?
    AND l.role IN ('canonical', 'channel', 'group', 'thread', 'routine') AND l.archived_at IS NULL
    AND s.source = 'bot' AND s.status = 'active'`, [sessionId]);
  if (owner !== getCurrentDbClientSnapshot()) throwIpcError('PRECONDITION_FAILED', 'Account changed before dispatch');
  signal?.throwIfAborted();
  if (!link) return;
  const state = revisionFor(owner, link.botId);
  if (!state.pending) return;
  const error = createIpcError('PRECONDITION_FAILED', 'Bot permissions are changing before dispatch');
  if (isSendToSessionLockHeldByCurrentCall(sessionId)) throw error;
  const failures = state.failures;
  const deadline = Date.now() + 5_000;
  do {
    await new Promise<void>((resolve, reject) => {
      const done = (failed = false) => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', abort);
        if (failed) reject(error); else resolve();
      };
      const abort = () => done(true);
      const timer = setTimeout(() => done(true), Math.max(0, deadline - Date.now()));
      signal?.addEventListener('abort', abort, { once: true });
      void state.changes.then(() => done(), () => done(true));
      if (signal?.aborted) abort();
    });
    if (signal?.aborted || owner !== getCurrentDbClientSnapshot()
      || state.failures !== failures || Date.now() >= deadline) throw error;
  } while (state.pending);
  const [active] = await owner.client.query(`SELECT 1 FROM bot_session_links l
    JOIN sessions s ON s.id = l.session_id JOIN bot_profiles p ON p.id = l.bot_id
    JOIN bot_profile_versions v ON v.bot_id = p.id AND v.version = p.current_version
    WHERE l.session_id = ? AND l.bot_id = ? AND l.archived_at IS NULL
    AND l.role IN ('canonical', 'channel', 'group', 'thread', 'routine')
    AND s.source = 'bot' AND s.status = 'active' AND p.status = 'active'`, [sessionId, link.botId]);
  if (!active || signal?.aborted || owner !== getCurrentDbClientSnapshot()
    || state.failures !== failures || state.pending) throw error;
}
const undispatched = new WeakMap<object, {
  owner: NonNullable<ReturnType<typeof getCurrentDbClientSnapshot>>;
  state: PermissionRevision;
  sessionId: string;
  botId: string;
  failures: number;
}>();

function rejectChangingPermission(
  receipt: NonNullable<ReturnType<typeof undispatched.get>>,
  message: string,
): never {
  const error = createIpcError('PRECONDITION_FAILED', message);
  undispatched.set(error, receipt);
  throw error;
}

export function isUndispatchedPermissionRejection(error: unknown): boolean {
  return Boolean(error && typeof error === 'object' && undispatched.has(error));
}

export async function retryBotWelcomePermissionDispatch<T>(
  sessionId: string,
  signal: AbortSignal | undefined,
  send: () => Promise<T>,
  canRetry: () => boolean,
  onUndispatchedRetry?: () => void,
): Promise<T> {
  try { return await send(); }
  catch (error) {
    const receipt = error && typeof error === 'object' ? undispatched.get(error) : undefined;
    if (!receipt || receipt.sessionId !== sessionId || !signal || signal.aborted
      || receipt.owner !== getCurrentDbClientSnapshot()
      || isSendToSessionLockHeldByCurrentCall(sessionId) || !canRetry()) throw error;
    undispatched.delete(error as object);
    onUndispatchedRetry?.();
    if (signal.aborted) throw error;
    await new Promise<void>((resolve, reject) => {
      const done = (failure?: unknown) => {
        clearTimeout(timer);
        signal.removeEventListener('abort', abort);
        if (failure) reject(failure); else resolve();
      };
      const abort = () => done(error);
      const timer = setTimeout(() => done(error), 5_000);
      signal.addEventListener('abort', abort, { once: true });
      void receipt.state.changes.then(() => done(), () => done(error));
    });
    if (signal.aborted || receipt.state.failures !== receipt.failures
      || receipt.owner !== getCurrentDbClientSnapshot() || !canRetry()) throw error;
    const [active] = await receipt.owner.client.query(`SELECT 1 FROM bot_session_links l
      JOIN sessions s ON s.id = l.session_id JOIN bot_profiles p ON p.id = l.bot_id
      JOIN bot_profile_versions v ON v.bot_id = p.id AND v.version = p.current_version
      WHERE l.session_id = ? AND l.bot_id = ? AND l.archived_at IS NULL
      AND l.role IN ('canonical', 'channel', 'group', 'thread', 'routine')
      AND s.source = 'bot' AND s.status = 'active' AND p.status = 'active'`, [sessionId, receipt.botId]);
    if (!active || signal.aborted || receipt.state.failures !== receipt.failures
      || receipt.owner !== getCurrentDbClientSnapshot() || !canRetry()) throw error;
    return send();
  }
}

function revisionFor(owner: object, botId: string): PermissionRevision {
  let bots = revisions.get(owner);
  if (!bots) { bots = new Map(); revisions.set(owner, bots); }
  let state = bots.get(botId);
  if (!state) {
    state = { revision: 0, pending: 0, failures: 0, changes: Promise.resolve() };
    bots.set(botId, state);
  }
  return state;
}

export async function withBotPermissionChangeForBot<T>(
  botId: string,
  change: () => Promise<T>,
): Promise<T> {
  const owner = getCurrentDbClientSnapshot();
  if (!owner) return change();
  const state = revisionFor(owner, botId);
  state.pending++;
  state.revision++;
  const run = () => {
    if (owner !== getCurrentDbClientSnapshot()) throwIpcError('PRECONDITION_FAILED', 'Account changed during permission update');
    return change();
  };
  const operation = state.changes.then(run);
  state.changes = operation.then(() => undefined, () => undefined);
  try { return await operation; }
  catch (error) { state.failures++; throw error; }
  finally { state.pending--; }
}

export async function withBotPermissionChange<T>(
  sessionId: string,
  change: () => Promise<T>,
): Promise<T> {
  const owner = getCurrentDbClientSnapshot();
  if (!owner) return change();
  const [link] = await owner.client.query<{ botId: string }>(`SELECT bot_id AS botId FROM bot_session_links
    WHERE session_id = ? AND role IN ('canonical', 'channel', 'group', 'thread', 'routine') AND archived_at IS NULL`, [sessionId]);
  if (owner !== getCurrentDbClientSnapshot()) throwIpcError('PRECONDITION_FAILED', 'Account changed during permission update');
  return link ? withBotPermissionChangeForBot(link.botId, change) : change();
}

export async function prepareBotPermissionDispatch(session: Session): Promise<() => void> {
  const owner = getCurrentDbClientSnapshot();
  if (!owner) return () => {};
  const [link] = await owner.client.query<{ botId: string }>(`SELECT l.bot_id AS botId FROM bot_session_links l
    JOIN sessions s ON s.id = l.session_id WHERE l.session_id = ?
    AND l.role IN ('canonical', 'channel', 'group', 'thread', 'routine') AND l.archived_at IS NULL
    AND s.source = 'bot' AND s.status = 'active'`, [session.id]);
  if (owner !== getCurrentDbClientSnapshot()) throwIpcError('PRECONDITION_FAILED', 'Account changed before dispatch');
  if (!link) return () => {};
  const state = revisionFor(owner, link.botId);
  const receipt = { owner, state, sessionId: session.id, botId: link.botId, failures: state.failures };
  for (;;) {
    if (owner !== getCurrentDbClientSnapshot()) throwIpcError('PRECONDITION_FAILED', 'Account changed before dispatch');
    if (state.pending) rejectChangingPermission(receipt, 'Bot permissions are changing before dispatch');
    const revision = state.revision;
    const [row] = await owner.client.query<{ mode: string; role: string; routeKey: string | null }>(`SELECT l.role, l.route_key AS routeKey, CASE
      WHEN c.permission_mode IN ('ask', 'auto', 'bypassPermissions') THEN c.permission_mode
      WHEN l.role = 'canonical' THEN s.permission_mode
      ELSE CASE json_extract(v.capabilities_json, '$.permissions')
        WHEN 'trusted' THEN 'bypassPermissions' WHEN 'auto' THEN 'auto' ELSE 'ask' END END AS mode
      FROM bot_session_links l JOIN sessions s ON s.id = l.session_id
      JOIN bot_profiles p ON p.id = l.bot_id
      JOIN bot_profile_versions v ON v.bot_id = p.id AND v.version = p.current_version
      LEFT JOIN bot_session_links cl ON cl.bot_id = p.id AND cl.role = 'canonical' AND cl.archived_at IS NULL
      LEFT JOIN sessions c ON c.id = cl.session_id AND c.source = 'bot' AND c.status = 'active'
      WHERE l.session_id = ? AND l.archived_at IS NULL AND s.status = 'active' AND p.status = 'active'`, [session.id]);
    if (state.pending) rejectChangingPermission(receipt, 'Bot permissions are changing before dispatch');
    if (state.revision !== revision) continue;
    return () => {
      if (owner !== getCurrentDbClientSnapshot() || !row) {
        throwIpcError('PRECONDITION_FAILED', 'Bot permissions changed before dispatch');
      }
      const expectedMode = effectiveBotLanePermissionMode(row.mode, row.role, row.routeKey);
      const live = session.stablePermissionModeState;
      const temporaryAutoGeneration = row.role === 'channel' && row.routeKey?.startsWith('im:dingtalk:')
        ? dingTalkTemporaryAutoGeneration(session) : undefined;
      const permissionMatches = temporaryAutoGeneration !== undefined && expectedMode === 'bypassPermissions'
        ? live?.mode === 'auto' && live.generation === temporaryAutoGeneration
        : live?.mode === expectedMode;
      if (state.pending || state.revision !== revision || !permissionMatches) {
        rejectChangingPermission(receipt, 'Bot permissions changed before dispatch');
      }
    };
  }
}

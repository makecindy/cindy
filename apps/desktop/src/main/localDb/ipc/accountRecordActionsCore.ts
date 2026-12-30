import type Database from 'better-sqlite3';
import { and, eq, isNull, sql } from 'drizzle-orm';
import type { DbClient } from '../client/DbClient.js';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { sessions, messages } from '../schema.js';
import { safeStringify, serializeMessageContent, sessionPatchToRow, sessionToCamel } from '../mapper.js';
import { selectSessionWithCount } from '../sessionQueries.js';
import { botDmThreadRouteKey } from '../../../shared/botDmThread.js';
import type { ProjectArchiveMember, ProjectArchiveRequest } from '../../../shared/projectArchive.js';
import { requireObject, requireBoundedString, requireString, throwIpcError } from '../../utils/ipcValidate.js';
import type { ProjectArchiveGuard } from '../projectArchiveGuard.js';
import { tx } from '../worker/opHandlers/tx.js';
import { memberWriter, assertMemberFence } from '../../device-link/memberWriteFence.js';

export interface AccountOperationScope {
  readonly document: object;
  readonly origin: 'document' | 'device';
  read(): void;
  write(): void;
}

type Check = () => void;
type RecordData = Record<string, unknown>;
type RoomRoot = { botId: string; rootSessionId: string };
type RestoreIdentity = { workingDir: string | null; remoteHostId: string | null; workspaceKind: 'dialogue' | 'project' };
type HistoryTool = 'list_sessions' | 'list_teammates' | 'search_chat_history' | 'list_tasks';

type MessageWrite = Check & {
  commitMedia?(db: Database.Database, row: typeof messages.$inferSelect): void;
};

export interface AccountRecordPorts {
  withMessageWrite?(id: string, content: unknown, check: Check, run: (guard: MessageWrite) => Promise<unknown>): Promise<unknown>;
  assertTopicWriter(botId: string, remote: boolean): Promise<void>;
  ensureTopic(root: RoomRoot & { rootClientId: string }, guard: Check): Promise<unknown>;
  listTopics(root: RoomRoot, guardSettlement: Check): Promise<unknown>;
  projectAccess(botId: string): Promise<{ set(id: string, linked: boolean, guard: Check): Promise<unknown> }>;
  updateProfile(input: RecordData, validateAdditions: (changes: unknown) => Promise<void>, guard: Check): Promise<unknown>;
  approveAdditions(changes: unknown): Promise<void>;
  generateDraft(input: RecordData, guard: Check): Promise<{ token: string }>;
  generateAvatar(token: string, guard: Check): Promise<{ avatarImageBase64: string }>;
  queryVisibleHistory(tool: HistoryTool, args: RecordData & { remoteVisibleOnly: true }): Promise<RecordData>;
  capHistoryContext(rows: { content: unknown; agentMeta: null }[], limit: number): unknown[];
  editMessage(id: string, clientId: string, content: unknown, guard: Check): Promise<unknown>;
  afterMessageEdit(row: unknown, guardDelivery: Check, beforeDerivedWrite: Check): Promise<unknown>;
  withSessionLock<T>(id: string, task: () => Promise<T>): Promise<T>;
  patch(id: string, patch: RecordData, options: {
    routeLockHeld: boolean; beforeWrite: Check; unusedOnly?: boolean; projectGuard?: ProjectArchiveGuard;
    preserveFiles?: boolean;
    retainedWorktree?: { path?: string; extraPaths?: readonly string[]; verify(): Promise<void> };
    terminalCommitted?(id: string, status: 'archived' | 'deleted', preserveFiles: boolean,
      deletedSideChats: ReadonlyArray<{ sessionId: string }>): void;
  }): Promise<unknown>;
  projectMembers(request: ProjectArchiveRequest, remote: boolean): Promise<(ProjectArchiveMember & ProjectArchiveGuard)[]>;
  busy(id: string): boolean;
  withRestoreLock?(id: string, expected: RestoreIdentity, run: () => Promise<unknown>): Promise<unknown>;
  beforeRestore(id: string, guard: Check): Promise<void>;
  restoreArchived(id: string, expected: RestoreIdentity, guard: Check): Promise<unknown | null>;
  afterRestore(row: unknown, guardDelivery: Check, beforeDerivedWrite: Check): Promise<void>;
}

function accountTransaction<T>(db: Database.Database, guard: Check, work: () => T) {
  return db.transaction(() => {
    guard();
    const fence = memberWriter.getStore();
    if (fence) assertMemberFence(db, fence);
    const value = work();
    guard();
    return value;
  }).immediate();
}

export function assertAccountMessageContentAvailable(serialized: string): void {
  if (/\bcindy-media:\/\/blobs\/[0-9a-f]{64}\.[a-z0-9]+/.test(serialized))
    throwIpcError('UNSUPPORTED_CAPABILITY', 'Attachment reference updates require a guarded media publisher');
}

export function editAccountMessage(db: Database.Database, sessionId: string, clientId: string, content: unknown, guard: MessageWrite) {
  if (!guard.commitMedia) assertAccountMessageContentAvailable(safeStringify(content));
  return accountTransaction(db, guard, () => {
    const store = drizzle(db);
    const key = and(eq(messages.sessionId, sessionId), eq(messages.clientId, clientId));
    const existing = store.select({ role: messages.role }).from(messages).where(key).get();
    const serialized = serializeMessageContent(existing?.role, content);
    if (!guard.commitMedia) assertAccountMessageContentAvailable(serialized);
    store.update(messages).set({
      agentMeta: sql`CASE WHEN json_valid(${messages.agentMeta})
        THEN json_remove(${messages.agentMeta}, '$.autoReviewUserText') ELSE ${messages.agentMeta} END`,
    }).where(and(key, eq(messages.role, 'user'))).run();
    tx(db, { name: 'message.updateContent', args: { sessionId, clientId, content: serialized } });
    const row = store.select().from(messages).where(key).get();
    if (!row) throwIpcError('NOT_FOUND', 'Message unavailable');
    guard.commitMedia?.(db, row);
    return row;
  });
}

export async function restoreAccountSession(client: DbClient, id: string, expected: RestoreIdentity, guard: Check) {
  guard();
  const match = and(eq(sessions.id, id), eq(sessions.status, 'archived'), eq(sessions.workspaceKind, expected.workspaceKind),
      expected.workingDir === null ? isNull(sessions.workingDir) : eq(sessions.workingDir, expected.workingDir),
      expected.remoteHostId === null ? isNull(sessions.remoteHostId) : eq(sessions.remoteHostId, expected.remoteHostId));
  if (!client.withMemberDatabase) throwIpcError('UNSUPPORTED_CAPABILITY', 'Guarded restore writer unavailable');
  const changed = client.withMemberDatabase(db =>
    accountTransaction(db, guard, () => drizzle(db).update(sessions).set(sessionPatchToRow({ status: 'active' })).where(match).run()));
  if (!changed.changes) {
    if (!await client.queryOne('SELECT id FROM sessions WHERE id = ?', [id])) throwIpcError('NOT_FOUND', 'Session unavailable');
    return null;
  }
  const row = await selectSessionWithCount(client.drizzle, id);
  if (!row) throwIpcError('NOT_FOUND', 'Session unavailable');
  return sessionToCamel(row);
}

function trusted(scope: AccountOperationScope) {
  scope.read();
  if (scope.origin !== 'document') throwIpcError('PERMISSION_DENIED', 'Trusted document required');
}

export function createAccountRecordActions() {
  type Draft = { expires: number; issuer: AccountOperationScope; portrait?: Promise<{ avatarImageBase64: string }> };
  const drafts = new WeakMap<object, Map<string, Draft>>();

  function draftFor(scope: AccountOperationScope, token: string) {
    const draft = drafts.get(scope.document)?.get(token);
    if (!draft || draft.expires <= Date.now()) throwIpcError('PRECONDITION_FAILED', 'Unknown bot draft');
    draft.issuer.read();
    return draft;
  }

  return function bind(scope: AccountOperationScope, ports: AccountRecordPorts) {
    async function delivered<T>(call: () => Promise<T>) {
      scope.read();
      try { return await call(); }
      finally { scope.read(); }
    }
    async function topic(root: RoomRoot) {
      const botId = requireBoundedString(root.botId, 'botId', 128);
      requireBoundedString(root.rootSessionId, 'rootSessionId', 128);
      await ports.assertTopicWriter(botId, scope.origin === 'device');
      scope.write();
    }
    return {
      ensureTopic(root: RoomRoot & { rootClientId: string }) {
        return delivered(async () => {
          botDmThreadRouteKey(root.rootSessionId, root.rootClientId);
          await topic(root);
          scope.write();
          return ports.ensureTopic(root, scope.write);
        });
      },
      listTopics(root: RoomRoot) {
        return delivered(async () => {
          await topic(root);
          scope.write();
          return ports.listTopics(root, scope.write);
        });
      },
      setProject(botId: string, projectId: string, linked: boolean) {
        trusted(scope);
        return delivered(async () => {
          requireBoundedString(projectId, 'projectId', 64);
          if (typeof linked !== 'boolean') throwIpcError('INVALID_PARAMS', 'Invalid project link');
          const access = await ports.projectAccess(requireBoundedString(botId, 'botId', 128));
          scope.write();
          return access.set(projectId, linked, scope.write);
        });
      },
      updateProfile(raw: unknown) {
        trusted(scope);
        scope.write();
        return delivered(() => ports.updateProfile(requireObject(raw), async changes => {
          scope.write();
          await ports.approveAdditions(changes);
          scope.write();
        }, scope.write));
      },
      generateDraft(raw: unknown) {
        trusted(scope);
        const input = requireObject(raw);
        if (input.token !== undefined) draftFor(scope, requireString(input.token, 'token'));
        return delivered(async () => {
          scope.write();
          const view = await ports.generateDraft(input, scope.write);
          scope.read();
          const known = drafts.get(scope.document) ?? new Map<string, Draft>();
          for (const [id, draft] of known) if (draft.expires <= Date.now()) known.delete(id);
          if (known.size >= 32) known.delete(known.keys().next().value!);
          known.set(view.token, { issuer: scope, expires: Date.now() + 3_600_000 });
          drafts.set(scope.document, known);
          return view;
        });
      },
      generateAvatar(token: string) {
        trusted(scope);
        return delivered(async () => {
          const draft = draftFor(scope, token);
          if (draft.portrait) return draft.portrait;
          scope.write();
          const run = ports.generateAvatar(token, scope.write);
          draft.portrait = run;
          try { return await run; }
          finally { delete draft.portrait; }
        });
      },
      queryHistory(raw: unknown) {
        if (scope.origin !== 'device') throwIpcError('PERMISSION_DENIED', 'Authorized device required');
        return delivered(async () => {
          const { tool, args: rawArgs } = requireObject(raw);
          const args = requireObject(rawArgs, 'args');
          if ((tool !== 'list_sessions' && tool !== 'search_chat_history' && tool !== 'list_teammates' && tool !== 'list_tasks') ||
              (args.device !== undefined && args.device !== 'local')) throwIpcError('INVALID_PARAMS', 'Invalid history query');
          const result = await ports.queryVisibleHistory(tool, { ...args, remoteVisibleOnly: true });
          scope.read();
          if (!Array.isArray(result.hits)) return result;
          const hits = result.hits.map(hit => ({
            ...hit,
            context: ports.capHistoryContext(hit.context.map((row: RecordData) => ({ ...row, agentMeta: null })), 2000),
          }));
          return { ...result, hits };
        });
      },
      editMessage(id: string, clientId: string, content: unknown) {
        return delivered(async () => {
          scope.write();
          const session = requireString(id, 'sessionId');
          const client = requireString(clientId, 'clientId');
          const run = (guard: MessageWrite) => ports.editMessage(session, client, content, guard);
          const row = ports.withMessageWrite ? await ports.withMessageWrite(session, content, scope.write, run) : await run(scope.write);
          scope.read();
          return ports.afterMessageEdit(row, scope.read, scope.write);
        });
      },
      discardUnused(id: string) {
        return delivered(() => ports.withSessionLock(requireString(id, 'sessionId'), async () => {
          scope.write();
          return ports.patch(id, { status: 'deleted' }, { routeLockHeld: true, unusedOnly: true, beforeWrite: scope.write });
        }));
      },
      patchMeta(id: string, raw: unknown) {
        const patch = requireObject(raw);
        return delivered(() => {
          scope.write();
          return ports.patch(requireString(id, 'sessionId'), patch, { routeLockHeld: false, beforeWrite: scope.write });
        });
      },
      projectArchive(request: ProjectArchiveRequest) {
        return delivered(async () => {
          requireString(request.directory, 'directory');
          const remote = scope.origin === 'device';
          const preserveFiles = request.action === 'archiveOnRemoval' && !remote && request.remoteHostId == null;
          if (!preserveFiles && request.action !== 'archive' && request.action !== 'unarchive')
            throwIpcError('INVALID_PARAMS', 'Invalid archive action');
          const remoteHostId = remote || request.remoteHostId == null ? null : requireString(request.remoteHostId, 'remoteHostId');
          const target = { ...request, remoteHostId,
            action: preserveFiles ? 'archive' as const : request.action };
          if (request.operation === 'preview') {
            const members = await ports.projectMembers(target, remote);
            return members.map(({ id, blocked, hasWorktree }) => ({ id, blocked, hasWorktree }));
          }
          if (request.operation !== 'apply') throwIpcError('INVALID_PARAMS', 'Invalid project operation');
          const id = requireString(request.sessionId, 'sessionId');
          const archive = request.action !== 'unarchive';
          return ports.withSessionLock(id, async () => {
            scope.read();
            const member = (await ports.projectMembers(target, remote)).find(row => row.id === id);
            scope.read();
            if (!member) return 'changed';
            if (member.blocked) return member.blocked;
            const check = () => {
              scope.write();
              if (archive && ports.busy(id)) throwIpcError('PRECONDITION_FAILED', 'Task started running');
            };
            check();
            await ports.patch(id, { status: archive ? 'archived' : 'active' }, {
              routeLockHeld: true, beforeWrite: check, projectGuard: member, preserveFiles,
            });
            return 'updated';
          });
        });
      },
      restoreIfArchived(id: string, expected: RestoreIdentity) {
        return delivered(() => ports.withSessionLock(requireString(id, 'sessionId'), async () => {
          if ((expected.workspaceKind !== 'dialogue' && expected.workspaceKind !== 'project') ||
              (expected.workingDir !== null && typeof expected.workingDir !== 'string') ||
              (expected.remoteHostId !== null && typeof expected.remoteHostId !== 'string'))
            throwIpcError('INVALID_PARAMS', 'Invalid restore identity');
          const restore = async () => {
            scope.write();
            await ports.beforeRestore(id, scope.write);
            scope.write();
            const row = await ports.restoreArchived(id, expected, scope.write);
            scope.read();
            if (row !== null) await ports.afterRestore(row, scope.read, scope.write);
            return row;
          };
          return ports.withRestoreLock ? ports.withRestoreLock(id, expected, restore) : restore();
        }));
      },
    };
  };
}

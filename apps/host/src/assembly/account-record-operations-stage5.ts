import { createAccountRecordActions, editAccountMessage, restoreAccountSession, type AccountOperationScope,
  type AccountRecordPorts } from '../../../desktop/src/main/localDb/ipc/accountRecordActionsCore.js';
import type { DbClient } from '../../../desktop/src/main/localDb/client/DbClient.js';
import { trackShownCardWrite } from '../../../desktop/src/main/git-context/shownCards.js';
import { safeStringify } from '../../../desktop/src/main/localDb/mapper.js';
import { assertGenericSessionLifecycleAllowed } from '../../../desktop/src/main/localDb/archivedTaskRestore.js';
import { invalidateSessionGetFlight } from '../../../desktop/src/main/localDb/ipc/sessionGetSingleFlight.js';
import { createScopedOutbox } from '../../../desktop/src/main/maker-host/outboxOperationScopeCore.js';
import { createShareDraftAuthority, type ShareDraftAuthorityPorts } from '../../../desktop/src/main/session-share/shareDraftAuthorityCore.js';
import type { CommitShareImportOptions, CommitShareImportResult, SharePreview } from '../../../desktop/src/main/session-share/sessionShareImport.js';
import { requireString, throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import { captureDomainAdmission, type DomainAdmissionLease } from './domain-admission.js';

type ShareOptions = Pick<CommitShareImportOptions, 'workingDir' | 'draftPrefs' | 'overwrite' | 'useWorktree'>;
type SharePorts = ShareDraftAuthorityPorts<ShareOptions, SharePreview, CommitShareImportResult>;
type OutboxPorts = Parameters<typeof createScopedOutbox>[0];
type Records = ReturnType<ReturnType<typeof createAccountRecordActions>>;

export interface RecordOwner {
  ownerId: string;
  generation: number;
  clientEpoch: number;
  profile: string;
  accountDirectory: string;
  db: DbClient;
  holdGeneration: number;
  lease: (DomainAdmissionLease & { assertDeliveryCurrent?(): void }) | null;
}

export interface RecordCaller {
  readonly document: object;
  readonly origin: 'document' | 'device';
  readonly sharedTask: boolean;
  assertAuthorized(channel: string): void;
}

interface Runtime {
  records: Omit<AccountRecordPorts, 'editMessage' | 'restoreArchived'>;
  shares: SharePorts;
  outbox: Pick<OutboxPorts, 'withMediaLock' | 'assertMediaAvailable' | 'now'>;
}

export function assembleAccountRecordOperations(
  current: () => RecordOwner | null,
  makeRuntime: (db: DbClient) => Runtime,
) {
  const active = current();
  if (!active?.ownerId) throwIpcError('PRECONDITION_FAILED', 'Account required');
  const { ownerId, generation, clientEpoch, profile, accountDirectory, db } = active;
  if (!Number.isSafeInteger(clientEpoch) || clientEpoch < 0) throwIpcError('PRECONDITION_FAILED', 'Database epoch required');
  const runtime = makeRuntime(db);
  function owner() {
    const next = current();
    if (!next || next.ownerId !== ownerId || next.generation !== generation || next.clientEpoch !== clientEpoch || next.profile !== profile ||
        next.accountDirectory !== accountDirectory || next.db !== db)
      throwIpcError('PRECONDITION_FAILED', 'Account changed');
    return next;
  }
  const bindRecords = createAccountRecordActions();
  const shares = createShareDraftAuthority(runtime.shares);
  const outbox = createScopedOutbox({
    ...runtime.outbox,
    accountDirectory,
  });
  const recordPorts: AccountRecordPorts = {
    ...runtime.records,
    async beforeRestore(id, guard) {
      await assertGenericSessionLifecycleAllowed(db.drizzle, id);
      guard();
      await runtime.records.beforeRestore(id, guard);
    },
    async restoreArchived(id, expected, guard) {
      invalidateSessionGetFlight(id);
      try { return await restoreAccountSession(db, id, expected, guard); }
      finally { invalidateSessionGetFlight(id); }
    },
    async editMessage(id, clientId, content, guard) {
      const { withMemberDatabase } = db;
      if (!withMemberDatabase) throwIpcError('UNSUPPORTED_CAPABILITY', 'Atomic message writer unavailable');
      invalidateSessionGetFlight(id);
      const serialized = safeStringify(content);
      try {
        return await trackShownCardWrite(db, { sessionId: id, clientId, content: serialized }, () =>
          withMemberDatabase(handle => editAccountMessage(handle, id, clientId, serialized, guard)));
      }
      finally { invalidateSessionGetFlight(id); }
    },
  };
  function scope(caller: RecordCaller, channel: string): AccountOperationScope {
    const { lease, holdGeneration } = owner();
    const { document, origin } = caller;
    if (!document || (origin !== 'document' && origin !== 'device')) throwIpcError('PERMISSION_DENIED', 'Missing caller identity');
    const authorize = () => {
      owner();
      if (caller.document !== document || caller.origin !== origin || caller.sharedTask)
        throwIpcError('PERMISSION_DENIED', 'Caller changed');
      caller.assertAuthorized(channel);
    };
    authorize();
    const delivery = lease?.assertDeliveryCurrent
      ? { profile: lease.profile, assertCurrent: lease.assertDeliveryCurrent.bind(lease) }
      : lease;
    let checkLease: (() => void) | undefined;
    const read = () => {
      authorize();
      if (owner().lease !== lease) throwIpcError('PRECONDITION_FAILED', 'Profile lease changed');
      checkLease ??= captureDomainAdmission(profile, delivery);
      checkLease();
    };
    const write = () => {
      read();
      if (lease && delivery !== lease) lease.assertCurrent();
      if (owner().holdGeneration !== holdGeneration)
        throwIpcError('PRECONDITION_FAILED', 'Write admission changed');
    };
    return { document, origin, read, write: Object.assign(write, { assertDelivery: read }) };
  }
  function attach(source: RecordCaller) {
    const { document, origin, sharedTask } = source;
    const caller: RecordCaller = {
      document, origin, sharedTask,
      assertAuthorized(channel) {
        if (document !== source.document || origin !== source.origin || sharedTask !== source.sharedTask)
          throwIpcError('PERMISSION_DENIED', 'Document retired');
        source.assertAuthorized(channel);
      },
    };
    const records = (channel: string) => bindRecords(scope(caller, channel), recordPorts);
    return {
      'desktop:remote-outbox:list': () => outbox.list(scope(caller, 'desktop:remote-outbox:list')),
      'desktop:remote-outbox:upsert': (record: unknown) => outbox.upsert(scope(caller, 'desktop:remote-outbox:upsert'), record),
      'desktop:remote-outbox:remove': (input: Parameters<typeof outbox.remove>[1]) =>
        outbox.remove(scope(caller, 'desktop:remote-outbox:remove'), input),
      'desktop:remote-outbox:remove-session': (id: string) => outbox.removeSession(scope(caller, 'desktop:remote-outbox:remove-session'), id),
      'local-db:bots:dm-thread:ensure': (input: Parameters<Records['ensureTopic']>[0]) =>
        records('local-db:bots:dm-thread:ensure').ensureTopic(input),
      'local-db:bots:dm-thread:list': (input: Parameters<Records['listTopics']>[0]) =>
        records('local-db:bots:dm-thread:list').listTopics(input),
      'local-db:bots:generate-draft': (input: unknown) => records('local-db:bots:generate-draft').generateDraft(input),
      'local-db:bots:generate-avatar': (token: string) => records('local-db:bots:generate-avatar').generateAvatar(token),
      'local-db:bots:update': (input: unknown) => records('local-db:bots:update').updateProfile(input),
      'local-db:bots:projects:set': (id: string, project: string, linked: boolean) =>
        records('local-db:bots:projects:set').setProject(id, project, linked),
      'local-db:history:query': (input: unknown) => records('local-db:history:query').queryHistory(input),
      'local-db:messages:updateContent': (id: string, clientId: string, content: unknown) =>
        records('local-db:messages:updateContent').editMessage(id, clientId, content),
      'local-db:sessions:discard-unused': (id: string) => records('local-db:sessions:discard-unused').discardUnused(id),
      'local-db:sessions:patch-meta': (id: string, patch: unknown) => records('local-db:sessions:patch-meta').patchMeta(id, patch),
      'local-db:sessions:project-archive': (input: Parameters<Records['projectArchive']>[0]) =>
        records('local-db:sessions:project-archive').projectArchive(input),
      'local-db:sessions:restore-if-archived': (id: string, expected: Parameters<Records['restoreIfArchived']>[1]) =>
        records('local-db:sessions:restore-if-archived').restoreIfArchived(id, expected),
      'local-db:session-share:unlock': (input: { draftId: string; password: string }) =>
        shares.unlock(scope(caller, 'local-db:session-share:unlock'), requireString(input.draftId, 'draftId'), requireString(input.password, 'password')),
      'local-db:session-share:cancel': (input?: { draftId?: string }) =>
        shares.cancel(scope(caller, 'local-db:session-share:cancel'), input?.draftId ?? ''),
      'local-db:session-share:commit': (input: ShareOptions & { draftId: string }) => {
        const { draftPrefs: prefs } = input;
        const draftPrefs = prefs && typeof prefs === 'object' ? {
          model: typeof prefs.model === 'string' && prefs.model ? prefs.model : undefined,
          effort: typeof prefs.effort === 'string' ? prefs.effort : undefined,
          permissionMode: typeof prefs.permissionMode === 'string' ? prefs.permissionMode : undefined,
          planMode: prefs.planMode === true,
          fastMode: prefs.fastMode === 'ultrafast' ? 'ultrafast' as const : prefs.fastMode === true,
          providerId: typeof prefs.providerId === 'string' && prefs.providerId ? prefs.providerId : null,
        } : null;
        return shares.commit(scope(caller, 'local-db:session-share:commit'), requireString(input.draftId, 'draftId'), {
          workingDir: typeof input.workingDir === 'string' ? input.workingDir : null,
          draftPrefs, overwrite: input.overwrite === true, useWorktree: input.useWorktree === true,
        });
      },
    };
  }
  return {
    attach,
    bindInspected: (caller: RecordCaller, draftId: string) =>
      shares.bindInspected(draftId, scope(caller, 'local-db:session-share:inspect')),
  };
}

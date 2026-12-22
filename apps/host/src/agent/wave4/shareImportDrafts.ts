import { AsyncLocalStorage } from 'node:async_hooks';
import { lstatSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import type { HostIpcHandlerContext as Caller, HostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import { activeOwnerScopeKey, getActiveAppSession, isAppSessionBoundaryPending } from '../../../../desktop/src/main/appSessionState.js';
import { createMediaRefCompensationJournal } from '../../../../desktop/src/main/cindy-media/refCompensationJournal.js';
import { getCurrentDbClientSnapshot } from '../../../../desktop/src/main/localDb/client/current.js';
import { createSessionShareImporter, type CommitShareImportOptions, type CommitShareImportSubmission,
  type SessionShareImportPorts } from '../../../../desktop/src/main/session-share/sessionShareImportCore.js';
import { createShareDraftAuthority } from '../../../../desktop/src/main/session-share/shareDraftAuthorityCore.js';
import { getUserDataDir } from '../../../../desktop/src/main/userDataPath.js';
import { requireString, throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import type { RecordOwner } from '../../assembly/account-record-operations-stage5.js';
import { captureDomainAdmission } from '../../assembly/domain-admission.js';
import type { DocumentRegistration, RequestDocumentScope } from '../../assembly/request-document.js';

type Options = Pick<CommitShareImportOptions, 'workingDir' | 'overwrite' | 'useWorktree' | 'draftPrefs'>;
type Check = () => void;
interface Draft {
  doc: DocumentRegistration;
  retire: Check;
  timer: NodeJS.Timeout;
  busy: boolean;
  proof?: { submission: CommitShareImportSubmission; worktree?: string; verify: Check };
}
interface Attempt {
  draft: Draft;
  read: Check;
  write: Check;
  worktree?: { path: string; check: Check };
}

export interface ShareImportSources {
  current(): RecordOwner | null;
  lifetime: AbortSignal;
  captureDocument(ctx: Caller, owner: () => HostIpcOwnerStamp, lease: { assertCurrent: Check }): RequestDocumentScope | null;
  pick(scope: RequestDocumentScope): Promise<{ registration: DocumentRegistration; bytes: Buffer; file: string; check: Check }>;
  authorizeDirectory(doc: DocumentRegistration, directory: string): Check;
  ports: SessionShareImportPorts;
  mediaFiles(sessionId: string): readonly string[];
  recycle(id: string, check: Check): Promise<void>;
  finalized(submission: CommitShareImportSubmission, check: Check): Promise<void>;
}

function unavailable(): never {
  throwIpcError('PRECONDITION_FAILED', 'Original share import unavailable');
}

function pin(file: string, directory: boolean) {
  const original = lstatSync(file, { bigint: true });
  if (!original.ino || !(directory ? original.isDirectory() : original.isFile())) unavailable();
  return () => {
    const now = lstatSync(file, { bigint: true });
    if (now.dev !== original.dev || now.ino !== original.ino || (!directory &&
        (now.size !== original.size || now.mtimeNs !== original.mtimeNs || now.ctimeNs !== original.ctimeNs))) unavailable();
  };
}

function options(input: Options) {
  const { draftPrefs: p, workingDir, overwrite, useWorktree } = input;
  if ((workingDir != null && (typeof workingDir !== 'string' || !isAbsolute(workingDir) || workingDir.trim() !== workingDir)) ||
      (overwrite !== undefined && typeof overwrite !== 'boolean') || (useWorktree !== undefined && typeof useWorktree !== 'boolean') ||
      (p != null && (typeof p !== 'object' || Array.isArray(p)))) throwIpcError('INVALID_PARAMS', 'Invalid import choices');
  return { workingDir: workingDir ?? null, overwrite: overwrite === true, useWorktree: useWorktree === true,
    draftPrefs: p ? {
      model: typeof p.model === 'string' && p.model ? p.model : undefined,
      effort: typeof p.effort === 'string' ? p.effort : undefined,
      permissionMode: typeof p.permissionMode === 'string' ? p.permissionMode : undefined,
      planMode: p.planMode === true, fastMode: p.fastMode === 'ultrafast' ? 'ultrafast' as const : p.fastMode === true,
      providerId: typeof p.providerId === 'string' && p.providerId ? p.providerId : null,
    } : null };
}

export function createShareImportDrafts(sources: ShareImportSources) {
  const { ownerId, generation, db, clientEpoch, lease: original, profile, accountDirectory } = sources.current() ?? unavailable();
  const lease = original ?? unavailable();
  if (!ownerId || lease.profile !== profile) unavailable();
  const admission = captureDomainAdmission(profile, lease.assertDeliveryCurrent
    ? { profile, assertCurrent: lease.assertDeliveryCurrent.bind(lease) } : lease);
  const stamp = () => ({ dataOwnerId: ownerId, ownerGeneration: generation });
  const active = new AsyncLocalStorage<Attempt>();
  const drafts = new Map<string, Draft>();
  const journal = createMediaRefCompensationJournal({ activeOwnerScopeKey, getActiveAppSession, getUserDataDir, isAppSessionBoundaryPending });
  let closed = false;
  function current() {
    const next = sources.current(), actual = getCurrentDbClientSnapshot();
    if (closed || sources.lifetime.aborted || !next || next.lease !== lease || lease.profile !== profile ||
        next.ownerId !== ownerId || next.generation !== generation || next.profile !== profile || next.accountDirectory !== accountDirectory ||
        next.db !== db || next.clientEpoch !== clientEpoch || actual?.client !== db || actual.userId !== ownerId ||
        actual.clientEpoch !== clientEpoch || isAppSessionBoundaryPending()) unavailable();
    admission();
    return next;
  }
  function capture(ctx: Caller) {
    if (ctx.caller !== 'local' || !ctx.callerDocument || !ctx.registerReplyCheck) unavailable();
    const { holdGeneration } = current();
    const scope = sources.captureDocument(ctx, stamp, { assertCurrent: current }) ?? unavailable();
    const doc = scope.registration;
    const read = () => { scope.assertCurrent(); current(); };
    const write = () => {
      read();
      lease.assertCurrent();
      if (current().holdGeneration !== holdGeneration) unavailable();
    };
    return { scope, document: doc, origin: 'document' as const, read, write };
  }

  const importer = createSessionShareImporter({
    ...sources.ports,
    async createWorktree(request) {
      const op = active.getStore() ?? unavailable();
      op.write();
      const result = await sources.ports.createWorktree(request, {
        assertWriteAllowed: op.write, assertCurrent: op.write, awaitFullCheckout: true, deferDbSync: true,
      });
      if (result.ok) op.worktree = { path: result.meta.path, check: pin(result.meta.path, true) };
      return result;
    },
  });
  const executors = importer.createShareImportExecutors(db, async (input, guard, submitting) => {
    const op = active.getStore() ?? unavailable();
    const directory = input.workingDir && sources.authorizeDirectory(op.draft.doc, input.workingDir);
    const refCompensationScope = journal.captureMediaRefCompensationScope();
    const check = () => {
      guard();
      if (directory) directory();
      if (op.draft.proof) op.draft.proof.verify();
      else op.worktree?.check();
      refCompensationScope.assertStillValid();
    };
    op.write = check;
    check();
    const result = await importer.commitShareImport(input, {
      dbClient: db, assertStillValid: check, assertDelivery: op.read, refCompensationScope,
      requestWorktreeRecycle: id => sources.recycle(id, check),
      onSubmitting(submission) {
        check();
        const tree = op.worktree;
        const files = submission.sessionIds.flatMap(id => sources.mediaFiles(id).map(file => pin(file, false)));
        const verify = () => { tree?.check(); for (const file of files) file(); };
        verify();
        op.draft.proof = { submission, worktree: tree?.path, verify };
        submitting(submission, retry => sources.finalized(submission, retry));
      },
    });
    if (valid(check)) {
      try { await sources.finalized(op.draft.proof!.submission, check); }
      catch (error) { op.read(); if (valid(check)) throw error; }
    }
    const { sessionId, notes, fidelity, orcaWorkers } = result;
    return { sessionId, notes, fidelity, orcaWorkers };
  }, current);

  async function observe(draft: Draft, read: Check) {
    const proof = draft.proof ?? unavailable();
    read();
    for (const id of proof.submission.sessionIds) {
      const row = await db.queryOne<{ id: string; worktree_path: string | null }>(
        "SELECT id, worktree_path FROM sessions WHERE id = ? AND status != 'deleted'", [id]);
      read();
      if (row?.id !== id || (id === proof.submission.receipt.sessionId && row.worktree_path !== (proof.worktree ?? null))) unavailable();
    }
    proof.verify();
  }
  const authority = createShareDraftAuthority({
    ...executors,
    async commit(id, intent: Options, check) {
      const result = await executors.commit(id, intent, check);
      if (result.outcome === 'not-applied') {
        const draft = drafts.get(id);
        if (draft) { delete draft.proof; draft.retire(); }
      }
      return result;
    },
    async observeCommitted(id, intent: Options, read, write) {
      const draft = drafts.get(id) ?? unavailable();
      await observe(draft, read);
      return executors.observeCommitted(id, intent, read, write);
    },
  }, () => Date.now());
  function valid(check: Check) {
    try { check(); return true; } catch { return false; }
  }
  function close() {
    closed = true;
    sources.lifetime.removeEventListener('abort', close);
    for (const draft of drafts.values()) draft.retire();
  }
  sources.lifetime.addEventListener('abort', close, { once: true });

  async function inspect(ctx: Caller) {
    const caller = capture(ctx), doc = caller.document;
    caller.write();
    const selected = await sources.pick({ ...caller.scope, assertCurrent: caller.write });
    if (selected.registration !== doc) unavailable();
    caller.write(); selected.check();
    const result = await importer.inspectShareBytes(Buffer.from(selected.bytes), selected.file);
    const id = result.draftId;
    const retire = () => {
      doc.signal.removeEventListener('abort', retire);
      const draft = drafts.get(id);
      if (draft) clearTimeout(draft.timer);
      drafts.delete(id);
      importer.cancelShareDraft(id);
    };
    try {
      caller.write(); selected.check();
      const read = () => { current(); if (doc.signal.aborted || drafts.get(id)?.doc !== doc) unavailable(); };
      const timer = setTimeout(() => { if (!drafts.get(id)?.busy) retire(); }, 600_000);
      timer.unref();
      drafts.set(id, { doc, timer, retire, busy: false });
      doc.signal.addEventListener('abort', retire, { once: true });
      authority.bindInspected(id, { document: doc, origin: 'document', read, write() { read(); lease.assertCurrent(); } });
      return result;
    } catch (error) { retire(); throw error; }
  }
  function lookup(ctx: Caller, draftId: string) {
    const caller = capture(ctx), id = requireString(draftId, 'draftId');
    const draft = drafts.get(id);
    if (!draft || draft.doc !== caller.document || draft.busy) unavailable();
    return { caller, draft, id };
  }
  return {
    inspect, close,
    async unlock(ctx: Caller, input: { draftId: string; password: string }) {
      const { caller, draft, id } = lookup(ctx, input.draftId);
      const preview = await authority.unlock(caller, id, requireString(input.password, 'password'));
      draft.timer.refresh();
      return preview;
    },
    cancel(ctx: Caller, input: { draftId: string }) {
      const { caller, draft, id } = lookup(ctx, input.draftId);
      const result = authority.cancel(caller, id);
      draft.retire();
      return result;
    },
    async commit(ctx: Caller, input: Options & { draftId: string }) {
      const { caller, draft, id } = lookup(ctx, input.draftId);
      const intent = options(input);
      draft.busy = true;
      try {
        const prior = draft.proof;
        const receipt = await active.run({ draft, read: caller.read, write: caller.write },
          () => authority.commit(caller, id, intent));
        if (prior) await observe(draft, caller.read);
        caller.read();
        ctx.registerReplyCheck!(() => valid(() => { caller.read(); draft.proof!.verify(); }));
        return receipt;
      } finally {
        draft.busy = false;
        if (drafts.has(id) && draft.proof) draft.timer.refresh();
      }
    },
  };
}

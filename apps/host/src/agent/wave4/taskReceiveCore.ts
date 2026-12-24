import { getUserDataDir } from '../../../../desktop/src/main/userDataPath.js';
import { createHash, randomUUID } from 'node:crypto';
import { constants, lstatSync, realpathSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { parsePeerAttachmentRef, type MigrationFile, type TaskMigrationRequest } from '@cindy/device-link';
import { acpProviderIdForHarness } from '@cindy/maker-core';
import { getPluginHarnessRegistry } from '../../../../desktop/src/main/cindy-brain/pluginHarnesses.js';
import { createPeerAttachmentStore } from '../../../../desktop/src/main/device-link/peerAttachmentStoreCore.js';
import { pinTransferEntry } from '../../../../desktop/src/main/device-link/remoteAttachmentCore.js';
import { recordPrRefsForImportedMessages } from '../../../../desktop/src/main/git-context/prRefsStore.js';
import { createSessionShareImporter } from '../../../../desktop/src/main/session-share/sessionShareImportCore.js';
import {
  captureTaskRepository, copyDigest, copyDirectory, projectDatabaseIdentity,
} from '../../../../desktop/src/main/task-migration/copyReceiptCore.js';
import { createMediaPublicationLock } from '../../../../desktop/src/main/cindy-media/mediaPublicationLock.js';
import { readTaskImage } from '../../../../desktop/src/main/task-migration/taskImageCore.js';
import { maxRepository, taskGitStamp } from '../../../../desktop/src/main/task-migration/taskGitCore.js';
import type { IncomingMigration } from '../../../../desktop/src/main/task-migration/journal.js';
import { isDbTransportOutcomeUnknown } from '../../../../desktop/src/main/localDb/client/DbTransport.js';
import { restoreTaskWorkspace, taskTreeDigest, trackTaskDirectory } from './taskWorkspaceCore.js';
import { createProjectTaskDirectory, type TaskProject } from './taskProjectCore.js';
import { readPeerWorkspace } from '../../../../desktop/src/main/task-migration/peerWorkspaceCore.js';
import type { createTaskReceiver } from '../../../../desktop/src/main/task-migration/receiverCore.js';
import { assertMemoryCapacity, memoryBudget } from '../../../../desktop/src/main/task-migration/resources.js';
import { receiveParts } from '../../../../desktop/src/main/task-migration/transferParts.js';
import { hostBlobStore, hostMediaIngest, hostMediaJournal } from '../../media-store.js';

type Receiver = ReturnType<typeof createTaskReceiver>;
type Scope = Parameters<Receiver['committedImport']>[0];
type Receive = Extract<TaskMigrationRequest, { action: 'receive' }>;

function unsupported(): never { throw new Error('MIGRATION_UNSUPPORTED'); }
function conflict(): never { throw new Error('MIGRATION_ID_CONFLICT'); }

export function providers() {
  return new Set(getPluginHarnessRegistry().list().filter(item => item.availability.state !== 'unavailable')
    .map(item => acpProviderIdForHarness(item.key)));
}

function importer() {
  return createSessionShareImporter({
    ensureDialogueWorkspaceDir: unsupported, resolveNewTaskDefaultModelRoute: unsupported,
    importSharedCodexThread: unsupported, removeSharedCodexThread: unsupported,
    createWorktree: unsupported, detectCwd: unsupported, removeWorktreeForSession: unsupported,
    suggestWorktreeName: unsupported, getCacheRoot: unsupported, getSessionDir: unsupported,
    removeSessionImages: unsupported, resolveImageUrl: unsupported, resolveVideoUrl: unsupported,
    resolveModelUrl: unsupported, parseBlobUrl: unsupported, mimeForExt: unsupported,
    resolveBlobHashRef: unsupported, ingestMedia: unsupported, removeSessionMediaRefs: unsupported,
    removeSessionRefsIfDeleted: unsupported, recordPrRefsForImportedMessages, closeSharedTaskForTask: unsupported,
    piSessionsRoot: unsupported, sharedMediaRoot: unsupported, defaultClaudeConfigDirCandidates: unsupported,
  });
}

export function assertCopyRequest(request: Receive, peer: string, self: string) {
  const { files } = request;
  if (request.targetProject === '' || peer === self || (files.repository && files.repository.size > maxRepository) ||
      files.additionalWorkspaces?.length || files.transcripts?.length ||
      files.manifest.size > 8 * 1024 ** 2 || files.session.size > 32 * 1024 ** 2 ||
      files.workspace.size > 72 * 1024 ** 2) unsupported();
}

export async function receiveDeviceCopy(
  scope: Scope, receiver: Receiver, request: Receive, peer: string, self: string,
  signal: AbortSignal, delivery: () => void, checkJournal: () => void, canContinue: boolean,
  select?: () => Promise<TaskProject>, canBind = false,
): Promise<IncomingMigration> {
  const { files, id, sourceSessionId, targetProject } = request;
  assertCopyRequest(request, peer, self);
  const repositoryBytes = files.repository?.size ?? 0;
  const resources = {
    transferBytes: files.manifest.size + files.workspace.size + files.session.size + repositoryBytes,
    manifestBytes: files.manifest.size, contextBytes: files.session.size, repositoryBytes,
    unpackedBytes: 0, entries: 0,
  };
  if (!!select !== !!targetProject) conflict();
  const selected = await select?.();
  const destination = targetProject ?? scope.root;
  await receiver.checkTargetResources(scope, targetProject, destination, resources);
  assertMemoryCapacity(resources.transferBytes + 2 * repositoryBytes);
  const inbox = path.join(path.dirname(scope.root), 'peer-attachment-inbox');
  const checkInbox = pinTransferEntry(inbox, true);
  const store = createPeerAttachmentStore(() => ({ root: inbox, current() {
    checkInbox();
    scope.assertCurrent();
    return true;
  } }));
  const stage = await fs.mkdtemp(path.join(scope.root, 'receiving-'));
  const pinned = pinTransferEntry(stage, true);
  let project: ReturnType<typeof trackTaskDirectory> | undefined;
  let pending: (IncomingMigration & { peerTree?: string }) | undefined;
  let keep = false;
  let sending: 'idle' | 'flipping' | 'sent' | 'committed' | 'rejected' | 'unknown' = 'idle';
  const phase = (): typeof sending => sending;
  const db: typeof scope.db = Object.create(scope.db, { tx: { value: async (
    name: string, args: unknown, transfer?: unknown[], preSend?: () => void,
  ) => {
    if (name !== 'session.importShare') return scope.db.tx(name, args, transfer, preSend);
    if (sending !== 'idle' || !pending || pending.commitPending !== false) conflict();
    try {
      const result = await scope.db.tx(name, args, transfer, () => {
        preSend?.();
        sending = 'flipping';
        const sent = { ...pending!, commitPending: true };
        scope.save(sent);
        pending = sent;
        sending = 'sent';
      });
      sending = 'committed';
      return result;
    } catch (error) {
      const now = phase();
      sending = now === 'sent' && isDbTransportOutcomeUnknown(error) ? 'unknown' : now === 'idle' ? 'idle' : 'rejected';
      throw error;
    }
  } } });
  function check() {
    scope.assertCurrent();
    pinned();
    project?.check();
    checkJournal();
  }
  const tickets = new Set<string>();
  async function copy(file: MigrationFile, name: string) {
    if ('parts' in file && file.parts.length > 256) unsupported();
    const destination = path.join(stage, name);
    check();
    await receiveParts(file, destination, async (part, target) => {
      check();
      const ref = parsePeerAttachmentRef(part.ref);
      if (!ref || typeof ref.ticket !== 'string' || tickets.has(ref.ticket) || ref.sha256 !== part.sha256 || ref.size !== part.size) unsupported();
      tickets.add(ref.ticket);
      const data = pinTransferEntry(path.join(inbox, ref.ticket));
      const metadata = path.join(inbox, ref.ticket + '.json');
      const manifest = pinTransferEntry(metadata);
      const guard = () => { check(); data(); manifest(); };
      const handle = await fs.open(metadata, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
      try {
        guard();
        const before = await handle.stat({ bigint: true });
        const current = lstatSync(metadata, { bigint: true });
        if (!before.isFile() || before.nlink !== 1n || before.size > 65536n ||
            before.ino !== current.ino || before.dev !== current.dev) conflict();
        const entry = JSON.parse(await handle.readFile('utf8'));
        guard();
        if ((entry?.handoffId !== undefined && entry.handoffId !== id) || entry?.peer !== peer || entry.complete !== true ||
            entry.sha256 !== ref.sha256 || entry.size !== ref.size) conflict();
      } finally { await handle.close(); }
      guard();
      await store.copyPeerAttachment(ref, target, peer, {
        root: stage, assertCurrent: guard, assertDeliveryCurrent: guard, signal,
      });
      guard();
    });
    check();
    const pinFile = pinTransferEntry(destination);
    const handle = await fs.open(destination, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    try {
      check();
      pinFile();
      const stat = await handle.stat({ bigint: true });
      const current = lstatSync(destination, { bigint: true });
      if (stat.ino !== current.ino || stat.dev !== current.dev || stat.size !== BigInt(file.size)) conflict();
      const bytes = await handle.readFile();
      check();
      pinFile();
      let offset = 0;
      for (const part of 'parts' in file ? file.parts : [file]) {
        const actual = createHash('sha256').update(bytes.subarray(offset, offset + part.size)).digest('hex');
        if (actual !== part.sha256) conflict();
        offset += part.size;
      }
      if (offset !== bytes.length) conflict();
      return bytes;
    } finally { await handle.close(); }
  }
  try {
    const workspace = readPeerWorkspace(await copy(files.manifest, 'workspace.json'), true, id, sourceSessionId);
    const autoContinue = workspace.move?.autoContinue === true;
    const bindings = workspace.move?.bindings && { bindings: workspace.move.bindings, sourceWorkingDir: workspace.move.sourceWorkingDir };
    if (!!workspace.git !== !!files.repository || (files.repository && !workspace.move) || (autoContinue && !canContinue) ||
        (bindings && !canBind)) unsupported();
    const dividerId = workspace.move ? randomUUID() : undefined;
    check();
    await receiver.checkTargetResources(scope, targetProject, destination, {
      ...resources, unpackedBytes: workspace.unpackedBytes, entries: Object.keys(workspace.archive.files).length,
      contextBytes: Math.max(resources.contextBytes, workspace.contextBytes ?? 0),
    });
    const payload = await copy(files.workspace, workspace.archive.file);
    const repository = files.repository && await copy(files.repository, 'repository.bundle');
    const share = await copy(files.session, 'session.cshare');
    const service = importer();
    const draft = await service.inspectShareBytes(share, path.join(stage, 'session.cshare'), {
      resourceBudgetBytes: Math.min(memoryBudget(), 64 * 1024 ** 2),
    });
    try {
      check();
      if (draft.encrypted || draft.preview.agentKind !== 'acp' || draft.preview.fidelity !== 'db-only' ||
          draft.preview.orcaWorkerCount) unsupported();
      selected?.check();
      const target = selected ? createProjectTaskDirectory(selected, id, self, check)
        : trackTaskDirectory(await fs.mkdtemp(path.join(scope.root, 'project-')), check);
      const { dir } = target;
      project = target;
      check();
      const stamp = await restoreTaskWorkspace(workspace, payload, repository, id, stage, target, check);
      check();
      selected?.check();
      const profile = realpathSync.native(getUserDataDir());
      const images: Array<() => void> = [];
      const validate = () => {
        check();
        target.verify();
        if (stamp && taskGitStamp(dir) !== stamp) conflict();
        for (const pin of images) pin();
        if (profile !== realpathSync.native(getUserDataDir())) conflict();
        if (pending?.copyProof && !providers().has(pending.copyProof.provider)) conflict();
        selected?.check();
      };
      const commit = (publish?: () => void) => service.commitShareImport({
        draftId: draft.draftId, workingDir: dir, draftPrefs: { permissionMode: 'ask', planMode: false, fastMode: false },
        projectsRootOverride: stage, sharedMediaRootOverride: stage, piSessionsRootOverride: stage,
      }, {
        dbClient: db, assertDelivery: delivery,
        assertStillValid: validate,
        refCompensationScope: hostMediaJournal.captureMediaRefCompensationScope(),
        migration: {
          sessionId: id, workingDir: dir, availableAcpProviders: providers(),
          peerCopy: {
            sourceSessionId, ...(dividerId && { dividerId }),
            async stageImage(url, buffer, mimeType) {
              validate();
              if (!publish) conflict();
              if (!images.length) publish();
              if (lstatSync(hostBlobStore.resolveSafe(url).absPath, { bigint: true, throwIfNoEntry: false })) {
                const prior = await hostBlobStore.openBlobFile(url);
                try {
                  if (prior.totalSize !== buffer.length || !(await prior.file.readFile()).equals(buffer)) conflict();
                } finally { await prior.file.close(); }
              }
              const stored = await hostMediaIngest.ingestMedia({ buffer, mimeType, refs: [], assertStillValid: validate }, scope.db.drizzle);
              if (stored.url !== url) conflict();
              images.push((await readTaskImage(scope.db, url, validate)).valid);
            },
            prepare(messageId, provider, proof) {
              validate();
              if (pending || !providers().has(provider) || !!proof !== !!draft.preview.mediaCount) conflict();
              pending = {
                kind: 'incoming', id, sessionId: id, sourceDeviceId: peer, sourceSessionId, receiverDeviceId: self,
                stage: 'receiving', workingDir: dir, commitPending: false,
                ...(selected && { selectedProject: selected.proof, peerTree: taskTreeDigest(dir) }),
                ...(dividerId && { move: { autoContinue, divided: true as const, ...bindings } }),
                copyProof: {
                  digest: copyDigest(request), directory: copyDirectory(dir), messageId, provider,
                  ...(dividerId && { dividerId }), ...(autoContinue && { autoContinue: true }),
                  ...(proof && { images: { ...proof, database: projectDatabaseIdentity(scope.db) } }),
                  ...(stamp && { repository: captureTaskRepository(scope.db, dir, stamp) }),
                },
              };
              scope.save(pending);
            },
          },
        },
      });
      try {
        if (draft.preview.mediaCount) await createMediaPublicationLock(() => profile).withMediaLock(commit);
        else await commit();
      } catch (error) {
        const now = phase();
        if (pending && now !== 'idle' && now !== 'rejected') keep = true;
        else if (pending && now === 'rejected') {
          try {
            const unsent = { ...pending, commitPending: false };
            scope.save(unsent);
            pending = unsent;
          } catch { keep = true; }
        }
        throw error;
      }
      if (!pending) conflict();
      keep = true;
      return pending;
    } finally {
      service.cancelShareDraft(draft.draftId);
    }
  } finally {
    try {
      if (project && !keep && selected) {
        try { project.clean(() => scope.assertCurrent()); } catch {}
      } else if (project && !keep) {
        project.check();
        await fs.rm(project.dir, { recursive: true, force: true });
      }
    } finally {
      pinned();
      await fs.rm(stage, { recursive: true, force: true });
    }
  }
}

import { AsyncLocalStorage } from 'node:async_hooks';
import { lstatSync, realpathSync } from 'node:fs';
import path from 'node:path';
import {
  assertProjectRootSync,
  resolvePersistedProjectRootSync,
  sameProjectRootIdentity,
} from '@cindy/maker-core/at-resources';
import type { ProviderView } from '@cindy/model-providers';
import type { HostIpcHandlerContext } from '@cindy/maker-shared/host-ipc-registry';
import { activeOwnerScopeKey, getActiveDataOwnerPushStamp, isAppSessionBoundaryPending, ownerScopedUserDataPath } from '../../../../desktop/src/main/appSessionState.js';
import { dialogueWorkspaceRoots } from '../../../../desktop/src/main/dialogue-workspace-settings.js';
import { ensureDialogueWorkspaceDirAsync } from '../../../../desktop/src/main/localDb/dialogueWorkspace.js';
import { getCurrentDbClientSnapshot } from '../../../../desktop/src/main/localDb/client/current.js';
import { codexImportedThreadModelProviderId } from '../../../../desktop/src/main/maker-host/codex-credential-switch.js';
import { createCodexLocalSessions } from '../../../../desktop/src/main/maker-host/codexLocalSessionsCore.js';
import { resolveDefaultScheduleRouteFromProviders } from '../../../../desktop/src/main/maker-host/schedulerModelRouteCore.js';
import { listPluginEngineViewsForAdmission } from '../../../../desktop/src/main/maker-ipc/pluginEnginesIpc.js';
import { readAtResourceRootGrants } from '../../../../desktop/src/main/projectDirectoryStore.js';
import { importJob } from '../../../../desktop/src/main/session-import/executor.js';
import type { OriginalSessionsPorts } from '../../../../desktop/src/main/session-import/originalSessionsCore.js';
import { importExecution, type ImportRuntime } from '../../../../desktop/src/main/session-import/sessionImportOwnership.js';
import { createSessionImportRuntimeCore } from '../../../../desktop/src/main/session-import/sessionImportRuntimeCore.js';
import { SESSION_IMPORT_KEY_RE, type ImportJobView, type SourceAdapter } from '../../../../desktop/src/main/session-import/types.js';
import { getUserDataDir } from '../../../../desktop/src/main/userDataPath.js';
import type { ProjectOperationResource } from '../../../../desktop/src/main/utils/importProjectOperationLease.js';
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import { normalizeWorkingDirForStorage } from '../../../../desktop/src/shared/workingDir.js';
import { createImportProjectOperations } from '../../assembly/import-project-operations.js';
import { capturePickedDirectory, getHostDocumentLifetime } from '../../ipc/document-lifetime.js';
import { hostChatAttachments, hostMediaIngest, hostMediaJournal } from '../../media-store.js';
import { resolveHostAppDataDir } from '../../profile-path.mjs';
import { getHostNewMakerDefaultsByVendor, getHostNewTaskDraftSelection } from '../remote-draft-preferences.js';
import { bindSessionImportAttachment } from './sessionImportAttachmentCore.js';

type Lease = { profile: string; assertCurrent(): void; assertDeliveryCurrent?(): void };

interface Ports extends Pick<ImportRuntime, 'sessionCreated' | 'sendProgress'> {
  profileDir: string;
  lockRoot: string;
  probeEntry: string;
  homeDir?: string;
  sources?: readonly SourceAdapter[];
  admission(): Lease | null;
  hostWriteRefusal(): unknown;
  profileHoldReason(): unknown;
  profileHoldGeneration(): number;
  pinImport(profile: string): ProjectOperationResource;
  maker: OriginalSessionsPorts['maker'];
  listProviders(): Promise<ProviderView[]>;
  codexAuthInjection(): Parameters<typeof codexImportedThreadModelProviderId>[0]['codexAuthInjection'];
}

function unavailable(): never {
  throwIpcError('PRECONDITION_FAILED', 'Session import authority changed');
}

export function isRecordedRootSpelling(recorded: string, directory: string, platform: NodeJS.Platform = process.platform) {
  if (recorded === directory) return true;
  const stored = platform === 'win32' ? normalizeWorkingDirForStorage(directory) : null;
  return stored === directory.replaceAll('\\', '/') && recorded === stored;
}

function destination(request: HostIpcHandlerContext, directory: string, sessionId: string) {
  if (!path.isAbsolute(directory) || path.resolve(directory) !== directory) unavailable();
  const grant = () => readAtResourceRootGrants([directory])
    .find(item => !item.attachmentScope && isRecordedRootSpelling(item.root.path, directory))?.root;
  function pickedDirectory() {
    const selection = capturePickedDirectory(request, sessionId, directory) ?? unavailable();
    selection.assertCurrent();
    return () => selection.assertCurrent();
  }
  const original = grant();
  if (!original) return pickedDirectory();
  let live: typeof original;
  try {
    live = resolvePersistedProjectRootSync(original);
  } catch {
    return pickedDirectory();
  }
  return () => {
    assertProjectRootSync(live);
    const current = grant() ?? unavailable();
    if (!sameProjectRootIdentity(current, original)) unavailable();
  };
}

function capture(ports: Ports, request: HostIpcHandlerContext, directory?: string, sessionId?: string) {
  const doc = request.callerDocument;
  if (request.caller !== 'local' || !doc || !request.assertCallerAuthorized || !request.registerReplyCheck) unavailable();
  const lifetime = getHostDocumentLifetime(request);
  const db = getCurrentDbClientSnapshot() ?? unavailable();
  const lease = ports.admission() ?? unavailable();
  const owner = activeOwnerScopeKey();
  const hold = ports.profileHoldGeneration();
  const profile = realpathSync.native(ports.profileDir);
  const physical = lstatSync(profile, { bigint: true });
  let verifyDirectory: (() => void) | undefined;
  let committed = false;

  function current() {
    const stamp = getActiveDataOwnerPushStamp();
    if (request.signal.aborted || lifetime.aborted || request.callerDocument !== doc ||
        getHostDocumentLifetime(request) !== lifetime || isAppSessionBoundaryPending() ||
        activeOwnerScopeKey() !== owner || request.owner.ownerGeneration !== stamp.ownerGeneration ||
        request.owner.dataOwnerId !== db.userId || stamp.dataOwnerId !== db.userId ||
        getCurrentDbClientSnapshot() !== db || lease !== ports.admission() || lease.profile !== profile ||
        realpathSync.native(getUserDataDir()) !== profile) unavailable();
    request.assertCallerAuthorized!();
    const now = lstatSync(profile, { bigint: true });
    if (!now.isDirectory() || !physical.ino || now.ino !== physical.ino || now.dev !== physical.dev) unavailable();
    verifyDirectory?.();
  }

  function write() {
    current();
    lease.assertCurrent();
    if (ports.hostWriteRefusal() || ports.profileHoldReason() || hold !== ports.profileHoldGeneration()) unavailable();
  }

  function operationReply() {
    if (!verifyDirectory || typeof lease.assertDeliveryCurrent !== 'function') return write();
    current();
    lease.assertDeliveryCurrent();
    const reason = ports.hostWriteRefusal();
    if (reason && (typeof reason !== 'string' || reason !== ports.profileHoldReason())) unavailable();
  }

  const reply = () => committed ? operationReply() : write();
  write();
  if (directory !== undefined) verifyDirectory = destination(request, directory, sessionId ?? unavailable());
  request.registerReplyCheck(() => {
    try { reply(); return true; } catch { return false; }
  });
  return { db, doc, lifetime, profile, write, reply, operationReply, committed() { committed = true; } };
}

type Scope = ReturnType<typeof capture>;
type Action = { origin: Scope; cancelling?: ImportJobView; ownsJobs?: boolean };

export function createHostSessionImportRuntime(ports: Ports) {
  const actions = new AsyncLocalStorage<Action>();
  const owners = new WeakMap<ImportJobView, Scope>();
  const profile = realpathSync.native(ports.profileDir);
  const probeEntry = ports.probeEntry;
  if (!path.isAbsolute(probeEntry) || !lstatSync(probeEntry, { bigint: true }).isFile()) unavailable();

  function active() {
    return actions.getStore() ?? unavailable();
  }

  function ownerOf(job: ImportJobView, scope: Scope) {
    const original = owners.get(job);
    if (!original || original.doc !== scope.doc || original.lifetime !== scope.lifetime ||
        original.db !== scope.db || importJob(job.requestId) !== job) unavailable();
    original.write();
  }

  function check() {
    const execution = importExecution.getStore() ?? unavailable();
    execution.preSend();
  }

  const operations = createImportProjectOperations({
    profileDir: profile,
    lockRoot: ports.lockRoot,
    bindAttachment(file) {
      const { origin, cancelling } = active();
      return bindSessionImportAttachment(file, () => {
        origin.write();
        if (cancelling) ownerOf(cancelling, origin);
      });
    },
    pin(directory) {
      const { origin, ownsJobs } = active();
      const resource = ports.pinImport(directory);
      if (!ownsJobs) return resource;
      const pending = new Set<string>();
      function claim(id: string) {
        const job = importJob(id);
        if (!job) return false;
        if (job.status === 'running' && !owners.has(job)) owners.set(job, origin);
        return true;
      }
      function claimPending() {
        for (const id of pending) {
          if (claim(id)) pending.delete(id);
        }
      }
      return {
        identity: resource.identity,
        assertCurrent() {
          resource.assertCurrent();
          claimPending();
        },
        close() {
          pending.clear();
          resource.close();
        },
        pathFor(file) {
          const anchored = resource.pathFor(file);
          const id = path.basename(file, '.json');
          if (id && file === ownerScopedUserDataPath('session-imports', id + '.json') && !claim(id)) pending.add(id);
          return anchored;
        },
      };
    },
    capture() {
      const { origin, cancelling } = active();
      return {
        client: origin.db.client,
        lease: {
          profile: origin.profile,
          assertReply: origin.operationReply,
          assertCurrent() {
            origin.write();
            if (cancelling) ownerOf(cancelling, origin);
          },
        },
      };
    },
  });

  const codex = createCodexLocalSessions({ getUserDataDir: () => profile, assertCurrent: check });
  async function route(agent: 'claude-code' | 'codex' | 'pi', provider?: string | null, model?: string) {
    check();
    const [providers, draft] = await Promise.all([ports.listProviders(), getHostNewTaskDraftSelection(agent)]);
    check();
    return resolveDefaultScheduleRouteFromProviders(providers, () => draft, agent, provider, model);
  }

  const runtime = createSessionImportRuntimeCore({
    listPluginEngineViews: listPluginEngineViewsForAdmission,
    preferred: route,
    fallback: route,
    codex() { check(); return codex; },
    modelProvider(providerId, model) {
      check();
      return codexImportedThreadModelProviderId({ providerId, model, codexAuthInjection: ports.codexAuthInjection() });
    },
    media() {
      check();
      return {
        ingest: hostMediaIngest.ingestMedia,
        refs: hostChatAttachments.commitMessageMediaRefs,
        capture(owner?: string) {
          check();
          if (owner !== activeOwnerScopeKey()) unavailable();
          return hostMediaJournal.captureMediaRefCompensationScope();
        },
      };
    },
    sendProgress(view, stamp) {
      check();
      const { origin } = active();
      if (view.status === 'running' && !owners.has(view)) owners.set(view, origin);
      ports.sendProgress(structuredClone(view), stamp);
    },
    sessionCreated(...args) { check(); ports.sessionCreated(...args); },
    appPath: name => name === 'userData' ? profile : resolveHostAppDataDir(),
    dialogues: dialogueWorkspaceRoots,
    async allocateDialogueWorkspace(sessionId, nowMs, onLeafCreated, assertAuthorized) {
      const verify = () => {
        check();
        assertAuthorized?.();
      };
      verify();
      const dir = await ensureDialogueWorkspaceDirAsync(sessionId, nowMs, onLeafCreated, verify);
      verify();
      return dir;
    },
  });
  const imports = operations.sessionImport({
    ...runtime,
    scanPaths() {
      check();
      return { ...runtime.scanPaths(), homeDir: ports.homeDir };
    },
    async resolveRoute(...args) {
      check();
      await getHostNewMakerDefaultsByVendor();
      check();
      const result = await runtime.resolveRoute(...args);
      check();
      return result;
    },
  }, probeEntry, profile, ports.sources);

  const originals: OriginalSessionsPorts = {
    maker: () => ports.maker(), engines: (...args) => listPluginEngineViewsForAdmission(...args),
  };

  async function run<T>(action: Action, task: () => Promise<T>) {
    const value = await actions.run(action, task);
    action.origin.reply();
    return structuredClone(value);
  }

  return {
    async scan(ctx: HostIpcHandlerContext, force = false) {
      return run({ origin: capture(ports, ctx), ownsJobs: true }, () => imports.scan(force));
    },
    async start(ctx: HostIpcHandlerContext, keys: string[]) {
      const origin = capture(ports, ctx);
      if (!Array.isArray(keys)) throwIpcError('INVALID_PARAMS', 'Session import keys must be an array');
      const valid = keys.filter(key => typeof key === 'string' && SESSION_IMPORT_KEY_RE.test(key));
      if (!valid.length || valid.length > 5000) throwIpcError('INVALID_PARAMS', 'Invalid session import keys');
      return run({ origin, ownsJobs: true }, () => imports.start(valid));
    },
    async status(ctx: HostIpcHandlerContext, id?: string) {
      return run({ origin: capture(ports, ctx), ownsJobs: true }, () => imports.status(id));
    },
    async cancel(ctx: HostIpcHandlerContext, id: string) {
      const origin = capture(ports, ctx);
      const job = importJob(id);
      if (!job || job.status !== 'running') return false;
      ownerOf(job, origin);
      return run({ origin, cancelling: job }, () => imports.cancel(id));
    },
    async listOriginal(ctx: HostIpcHandlerContext, input: { providerId: string; cwd?: string }) {
      return run({ origin: capture(ports, ctx) }, () => imports.listOriginal(originals, input));
    },
    async openOriginal(ctx: HostIpcHandlerContext, input: { providerId: string; id: string }) {
      return run({ origin: capture(ports, ctx) }, () => imports.openOriginal(originals, input));
    },
    async relocate(ctx: HostIpcHandlerContext, id: string, directory: string) {
      const origin = capture(ports, ctx, directory, id);
      return run({ origin }, async () => {
        await imports.relocate(id, directory);
        origin.committed();
        return { ok: true as const };
      });
    },
    drain: () => operations.drain(),
  };
}

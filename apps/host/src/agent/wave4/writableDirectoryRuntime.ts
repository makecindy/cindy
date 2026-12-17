import { assertProjectRootSync, captureProjectRoot, type ProjectRootIdentity } from '@cindy/maker-core/project-root-identity';
import { getDeviceLinkInvokeContext } from '../../../../desktop/src/main/device-link/invoke-context.js';
import { getDbClient } from '../../../../desktop/src/main/localDb/client/current.js';
import { withSendToSessionLock } from '../../../../desktop/src/main/maker-ipc/sendToSessionLock.js';
import { isPersistedDirectoryGrantSubset } from '../../../../desktop/src/main/maker-ipc/remoteDirectoryGrantUpdate.js';
import { createTaskWritableDirsUpdater } from '../../../../desktop/src/main/projectDirectoryRuntime.js';
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import { createHostSessionDirectories } from '../../assembly/session-control.js';
import type { HostIpcHandlerContext } from '../../ipc-bindings/index.js';
import { captureWritableGrant, getHostDocumentLifetime } from '../../ipc/document-lifetime.js';
import { captureLocalRuntime, type LocalRuntimePorts } from './sessionRecordsRuntime.js';

type SessionPorts = Parameters<typeof createHostSessionDirectories>[0];
interface DirectoryPorts extends LocalRuntimePorts, Pick<SessionPorts, 'getMaker' | 'profileHoldReason' | 'persistSessionFields'> {
  documentScope?: 'lifetime' | 'connection';
}

function changed(): never {
  throwIpcError('PRECONDITION_FAILED', 'Original writable directory authority unavailable');
}

function readRow(id: string) {
  const row = getDbClient().withMemberDatabase?.(db => db.prepare(
    'SELECT rowid, created_at, working_dir, source, remote_host_id, agent_device_id, extra_dirs, writable_dirs FROM sessions WHERE id=?',
  ).get(id) as {
    rowid: number; created_at: number; working_dir: string | null; source: string | null;
    remote_host_id: string | null; agent_device_id: string | null; extra_dirs: string; writable_dirs: string;
  } | undefined);
  if (!row) changed();
  if (row.source === 'review') throwIpcError('UNSUPPORTED_CAPABILITY', 'Review settings are fixed');
  return row;
}

function committed(raw: string): string[] {
  try {
    const value: unknown = JSON.parse(raw);
    if (Array.isArray(value) && value.every(dir => typeof dir === 'string')) return value;
  } catch {}
  return changed();
}

export function createWritableDirectoryRuntime(ports: DirectoryPorts) {
  const account = captureLocalRuntime(ports);
  const pinned = new Map<string, Map<string, ProjectRootIdentity>>();
  const lifetime = ports.documentScope === 'lifetime';

  async function setWritableDirs(ctx: HostIpcHandlerContext, id: unknown, requested: unknown) {
    if (typeof id !== 'string' || !id || !Array.isArray(requested) || !requested.every(dir => typeof dir === 'string'))
      throwIpcError('INVALID_PARAMS', 'Session and directory list required');
    if (getDeviceLinkInvokeContext() || ctx.caller !== 'local' || !ctx.callerDocument || !ctx.registerReplyCheck || !ctx.onReplyFinished)
      throwIpcError('PERMISSION_DENIED', 'Native document required');
    const dirs: string[] = [...requested];
    const signal = getHostDocumentLifetime(ctx);
    const maker = ports.getMaker() ?? changed();
    const session = maker.getSession(id);
    const generation = ports.profileHoldGeneration();
    const document = ctx.callerDocument;
    const scope = lifetime ? undefined : account.request(ctx);
    let finished = false;
    const deliver = () => {
      if (scope) scope.assertDelivery();
      else account.deliver();
      if (finished || ctx.signal.aborted || signal.aborted || getHostDocumentLifetime(ctx) !== signal ||
          ctx.callerDocument !== document || ctx.owner.dataOwnerId !== account.owner ||
          ctx.owner.ownerGeneration !== account.ownerGeneration || ports.getMaker() !== maker ||
          maker.getSession(id) !== session || session?.hasStartedClosing()) changed();
    };
    ctx.onReplyFinished(() => { finished = true; });
    ctx.registerReplyCheck(() => { try { deliver(); return true; } catch { return false; } });
    function write() {
      deliver();
      if (scope) scope.assertCurrent();
      else {
        (ports.admission() ?? changed()).assertCurrent();
        ports.assertWritable();
      }
      if (ports.profileHoldReason() || generation !== ports.profileHoldGeneration()) changed();
    }
    write();
    const original = readRow(id);
    const previous = committed(original.writable_dirs);
    if ((original.remote_host_id || original.agent_device_id) && !isPersistedDirectoryGrantSubset(dirs, previous))
      throwIpcError('PERMISSION_DENIED', 'Remote directories cannot be granted locally');
    const prior = pinned.get(id);
    const retained: ProjectRootIdentity[] = [];
    for (const dir of previous) {
      const root = prior?.get(dir) ?? await captureProjectRoot(dir).catch(() => undefined);
      if (root) retained.push(root);
    }
    const unchanged = () => {
      write();
      if (JSON.stringify(readRow(id)) !== JSON.stringify(original)) changed();
    };
    unchanged();
    const update = session && createTaskWritableDirsUpdater(session);
    let dirty = false;
    const terminate = async () => {
      if (session && dirty) {
        await maker.closeSessionIfCurrent(session, 'runtime-refresh');
        dirty = false;
      }
    };
    const grant = captureWritableGrant(ctx, id, {
      retained, workingDir: session?.workDir || original.working_dir || undefined, terminate,
      async apply(next, check) {
        check();
        unchanged();
        if (update) {
          dirty = true;
          await update(next);
          if (JSON.stringify(next) === JSON.stringify(previous)) dirty = false;
        }
      },
      async persist(next, check) {
        let guarded = false;
        await ports.persistSessionFields(id, { writableDirs: next }, () => {
          check();
          unchanged();
          guarded = true;
        });
        if (!guarded) changed();
        account.deliver();
        const saved = readRow(id);
        if (saved.rowid !== original.rowid || saved.created_at !== original.created_at ||
            JSON.stringify(committed(saved.writable_dirs)) !== JSON.stringify(next)) changed();
      },
    });
    grant.assertDirectories(dirs);
    const roots = new Map<string, ProjectRootIdentity>();
    for (const dir of new Set(dirs)) roots.set(dir, await captureProjectRoot(dir));
    return withSendToSessionLock(id, async () => {
      unchanged();
      grant.assertDirectories(dirs);
      if (session && !session.capabilities.writableDirs?.supported) return;
      const writer = { profile: account.profile, assertCurrent: write };
      const control = createHostSessionDirectories({
        getMaker: () => maker, profileHoldReason: () => ports.profileHoldReason(),
        profileHoldGeneration: () => ports.profileHoldGeneration(),
        persistSessionFields: (key, patch, check) => ports.persistSessionFields(key, patch, check),
        admission: { profile: account.profile, current: () => writer },
        captureWritableGrant: () => grant,
      }).setWritableDirs ?? changed();
      try {
        const result = await control(id, dirs);
        const accepted = new Map<string, ProjectRootIdentity>();
        for (const dir of result.dirs) {
          const root = roots.get(dir) ?? changed();
          assertProjectRootSync(root);
          accepted.set(dir, root);
        }
        dirty = false;
        account.deliver();
        if (accepted.size) pinned.set(id, accepted);
        else pinned.delete(id);
        deliver();
        return result.dirs;
      } catch (error) {
        await terminate();
        throw error;
      }
    });
  }

  return { setWritableDirs, retire() { account.retire(); pinned.clear(); } };
}

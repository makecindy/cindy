import { lstatSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { matchesHostIpcOwnerStamp, type HostIpcHandlerContext } from '@cindy/maker-shared/host-ipc-registry';
import { getAppCapabilities } from '../../../../../desktop/src/main/appCapabilities.js';
import { activeOwnerScopeKey } from '../../../../../desktop/src/main/appSessionState.js';
import { createGhostHandoffCommands, type HandoffAccess } from '../../../../../desktop/src/main/cindy-brain/ghostHandoffCommandsCore.js';
import { createHandoffFolderReceipts } from '../../../../../desktop/src/main/cindy-brain/handoffFolder.js';
import { getDeviceLinkInvokeContext } from '../../../../../desktop/src/main/device-link/invoke-context.js';
import { getCurrentDbClientSnapshot } from '../../../../../desktop/src/main/localDb/client/current.js';
import { throwIpcError } from '../../../../../desktop/src/main/utils/ipcValidate.js';
import { ghostRequiresCindyAccount, type GhostHandoffFile, type GhostManifest } from '../../../../../desktop/src/shared/ghost.js';
import { isGhostInstanceId } from '../../../../../desktop/src/shared/pluginIdentity.js';
import type { DomainAdmissionLease } from '../../../assembly/domain-admission.js';
import type { DocumentRegistration, RequestDocumentScope } from '../../../assembly/request-document.js';
import type { createHostPluginRuntime } from '../../../plugins/runtime.js';
import { assertHostTaskOwner, captureHostTaskWriteAdmission, type HostTaskWriteAdmissionDeps } from '../../provisional-session-commit.js';

type Plugins = Awaited<ReturnType<typeof createHostPluginRuntime>>;
type Runtime = Pick<Plugins, 'ownerId' | 'profileDir' | 'current' | 'manager' | 'handoff'>;
type Lease = DomainAdmissionLease & { assertDeliveryCurrent?(): void };
type Receipts = ReturnType<typeof createHandoffFolderReceipts>;
type Ticket = { readonly source: string; readonly id: string; readonly dir: string; readonly physical: string; readonly token: string };

export interface PluginHandoffPorts {
  profileDir: string;
  admission: HostTaskWriteAdmissionDeps;
  lease(): Lease | null;
  plugins(): Runtime | null;
  captureDocument(caller: HostIpcHandlerContext, replyLease: { assertCurrent(): void }): RequestDocumentScope | null;
  open(dir: string): Promise<string>;
}

export type PluginHandoffListing = GhostHandoffFile[] | { files: GhostHandoffFile[]; source: string | null } | undefined;

function changed(): never {
  throwIpcError('PRECONDITION_FAILED', 'Plugin handoff scope changed');
}

function physical(dir: string) {
  const stat = lstatSync(dir, { bigint: true, throwIfNoEntry: false });
  if (!stat?.isDirectory() || !stat.ino) return null;
  return [stat.dev, stat.ino, stat.birthtimeNs, realpathSync.native(dir)].join(':');
}

const visible = (manifest: GhostManifest) => getAppCapabilities().canUseCindyAccountServices || !ghostRequiresCindyAccount(manifest);

export function createPluginHandoffSource(ports: PluginHandoffPorts) {
  const ids = new WeakMap<object, number>();
  let next = 0;
  const idOf = (value: object) => {
    let id = ids.get(value);
    if (!id) ids.set(value, id = ++next);
    return id;
  };
  const issuers = new WeakMap<Runtime, {
    receipts: Receipts;
    commands: ReturnType<typeof createGhostHandoffCommands>;
    tickets: WeakMap<DocumentRegistration, Ticket>;
    watched: WeakSet<DocumentRegistration>;
  }>();

  function tokenFor(runtime: Runtime) {
    const stamp = ports.admission.readOwnerStamp();
    const lease = ports.lease();
    const db = getCurrentDbClientSnapshot();
    if (!stamp.dataOwnerId || ports.admission.isOwnerBoundaryPending() || !lease || !db || db.userId !== stamp.dataOwnerId ||
        ports.plugins() !== runtime || !runtime.current() || runtime.ownerId !== stamp.dataOwnerId) return null;
    return JSON.stringify([activeOwnerScopeKey(), stamp.dataOwnerId, stamp.ownerGeneration, idOf(lease), lease.profile,
      idOf(db), db.clientEpoch, idOf(runtime)]);
  }

  function issuer(runtime: Runtime) {
    const found = issuers.get(runtime);
    if (found) return found;
    const key = (id: string) => runtime.manager.readHandoffStorageKey(id, visible);
    const receipts = createHandoffFolderReceipts({
      store: () => runtime.handoff, key, owner: () => tokenFor(runtime),
      localOwner: () => tokenFor(runtime) && activeOwnerScopeKey(), open: dir => ports.open(dir),
    });
    const commands = createGhostHandoffCommands({ store: runtime.handoff, key: id => key(id) ?? changed(), folders: receipts });
    const created = { receipts, commands, tickets: new WeakMap<DocumentRegistration, Ticket>(), watched: new WeakSet<DocumentRegistration>() };
    issuers.set(runtime, created);
    return created;
  }

  function request(caller: HostIpcHandlerContext, id: unknown) {
    const { callerDocument, signal, assertCallerAuthorized, registerReplyCheck, owner } = caller;
    if (!callerDocument || caller.caller !== 'local' || !assertCallerAuthorized || !registerReplyCheck || !caller.onReplyFinished ||
        getDeviceLinkInvokeContext() || !owner?.dataOwnerId) throwIpcError('PERMISSION_DENIED', 'Original plugin document required');
    if (!isGhostInstanceId(id)) throwIpcError('INVALID_PARAMS', 'Invalid plugin instance');
    const admission = ports.admission;
    const writable = captureHostTaskWriteAdmission(admission, caller);
    const lease = ports.lease() ?? changed();
    const runtime = ports.plugins() ?? changed();
    const db = getCurrentDbClientSnapshot() ?? changed();
    const token = tokenFor(runtime) ?? changed();

    function deliver() {
      signal.throwIfAborted();
      assertHostTaskOwner(admission, owner);
      if (caller.caller !== 'local' || caller.callerDocument !== callerDocument || caller.signal !== signal ||
          caller.assertCallerAuthorized !== assertCallerAuthorized || !matchesHostIpcOwnerStamp(owner, caller.owner) ||
          getDeviceLinkInvokeContext() || ports.admission !== admission || ports.lease() !== lease || ports.plugins() !== runtime ||
          getCurrentDbClientSnapshot() !== db || tokenFor(runtime) !== token ||
          realpathSync.native(ports.profileDir) !== lease.profile || realpathSync.native(runtime.profileDir) !== lease.profile) changed();
      assertCallerAuthorized!();
      if (typeof lease.assertDeliveryCurrent === 'function') lease.assertDeliveryCurrent();
      else lease.assertCurrent();
    }
    deliver();
    const document = ports.captureDocument(caller, { assertCurrent: deliver }) ?? changed();
    const { registration } = document;
    function current() {
      deliver();
      document.assertCurrent();
      if (document.registration !== registration || registration.document !== callerDocument || registration.signal.aborted ||
          document.signal.aborted || !matchesHostIpcOwnerStamp(owner, registration.owner)) changed();
    }
    function write() {
      current();
      writable();
      lease.assertCurrent();
    }
    write();
    const state = issuer(runtime);
    if (!state.watched.has(registration)) {
      state.watched.add(registration);
      registration.signal.addEventListener('abort', () => {
        state.tickets.delete(registration);
        state.receipts.revoke(registration);
      }, { once: true });
    }
    return { id, registration, runtime, token, state, current, write, registerReplyCheck: registerReplyCheck! };
  }

  function revoke(op: ReturnType<typeof request>, source: string) {
    if (op.state.tickets.get(op.registration)?.source === source) op.state.tickets.delete(op.registration);
    op.state.receipts.revoke(op.registration, source);
  }

  async function list(caller: HostIpcHandlerContext, id: unknown, source?: unknown): Promise<PluginHandoffListing> {
    if (source !== undefined && typeof source !== 'boolean' && (typeof source !== 'string' || !source || source.length > 512))
      throwIpcError('INVALID_PARAMS', 'Invalid handoff source');
    const op = request(caller, id);
    const access: HandoffAccess = { assertCurrent: op.current, assertWritable: op.write };
    const result = await op.state.commands.list(op.registration, op.id, source, access) as PluginHandoffListing;
    if (typeof source === 'string') revoke(op, source);
    let issued: string | null = null;
    if (source === true && result && !Array.isArray(result) && result.source) {
      issued = result.source;
      const key = op.runtime.manager.readHandoffStorageKey(op.id, visible) ?? changed();
      const dir = path.join(op.runtime.handoff.currentRoot(), key);
      const identity = physical(dir);
      if (!identity) {
        revoke(op, issued);
        changed();
      }
      op.state.tickets.set(op.registration, { source: issued, id: op.id, dir, physical: identity, token: op.token });
    }
    const settle = () => {
      try { op.current(); return true; } catch (error) {
        if (issued) revoke(op, issued);
        throw error;
      }
    };
    settle();
    op.registerReplyCheck(() => { try { return settle(); } catch { return false; } });
    return result;
  }

  async function folder(caller: HostIpcHandlerContext, id: unknown, source: unknown, open: unknown): Promise<string | null> {
    if (typeof source !== 'string' || !source || source.length > 512) throwIpcError('INVALID_PARAMS', 'Invalid handoff source');
    const op = request(caller, id);
    const ticket = op.state.tickets.get(op.registration);
    if (!ticket || ticket.source !== source || ticket.id !== op.id || ticket.token !== op.token) return null;
    const intact = () => physical(ticket.dir) === ticket.physical && tokenFor(op.runtime) === ticket.token &&
      op.state.tickets.get(op.registration) === ticket;
    if (!intact()) {
      revoke(op, source);
      return null;
    }
    const dir = await op.state.receipts.folder(op.registration, op.id, source, open === true, async () => {
      op.write();
      return intact();
    });
    if (dir !== ticket.dir || !intact()) {
      revoke(op, source);
      return null;
    }
    try { op.current(); } catch (error) {
      revoke(op, source);
      throw error;
    }
    op.registerReplyCheck(() => { try { op.current(); return intact(); } catch { return false; } });
    return dir;
  }

  return { list, folder };
}

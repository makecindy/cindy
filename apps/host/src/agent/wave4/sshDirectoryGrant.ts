import { realpathSync } from 'node:fs';
import { posix } from 'node:path';
import type { RemoteHost } from '@cindy/maker-remote-ssh';
import { getActiveDataOwnerPushStamp, isAppSessionBoundaryPending } from '../../../../desktop/src/main/appSessionState.js';
import { getDeviceLinkInvokeContext } from '../../../../desktop/src/main/device-link/invoke-context.js';
import { getCurrentDbClientSnapshot } from '../../../../desktop/src/main/localDb/client/current.js';
import { shellQuoteSh } from '../../../../desktop/src/main/remote-ssh/remoteSshAgentTransportCore.js';
import type { SshPhysicalDirectory } from '../../../../desktop/src/main/remote-ssh/sshConnectedPathCore.js';
import { getUserDataDir } from '../../../../desktop/src/main/userDataPath.js';
import { requireObject, requireString, throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import type { HostIpcHandlerContext } from '../../ipc-bindings/index.js';
import { getHostDocumentLifetime } from '../../ipc/document-lifetime.js';
import { captureSshActionTarget } from '../../ssh/explicit-action.js';
import type { createHostSshPool } from '../../ssh/pool.js';
import type { SessionRequestPorts, SessionRequestScope } from './helpAskRuntime.js';

type Registration = SessionRequestScope['registration'];
type Pool = ReturnType<typeof createHostSshPool>;
type Mode = 'select' | 'stat' | 'list' | 'create' | 'verify';

export interface SshDirectoryPorts extends SessionRequestPorts {
  pool(): Pool | null;
  selectRoot(registration: Registration, id: string, signal: AbortSignal): Promise<{
    purpose: 'ssh-directory';
    registration: Registration;
    id: string;
    root: string;
    assertCurrent(): void;
  } | null>;
}

interface Grant {
  id: string;
  physical: SshPhysicalDirectory;
  host: RemoteHost;
  identity: string;
  lifetime: AbortSignal;
  assertCurrent(): void;
}

const program = `import json, os, stat, sys
mode, root, dev, ino, path = sys.argv[1:]
flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
fd = os.open("/", flags)
def descend(name):
    global fd
    child = os.open(name, flags, dir_fd=fd)
    os.close(fd)
    fd = child
for name in filter(None, root.split("/")):
    descend(name)
selected = os.fstat(fd)
identity = [str(selected.st_dev), str(selected.st_ino)]
if mode != "select" and identity != [dev, ino]: sys.exit(65)
relative = os.path.relpath(path, root)
if relative == ".." or relative.startswith("../"): sys.exit(65)
parts = [] if relative == "." else relative.split("/")
kind, entries = "dir", []
for i, name in enumerate(parts):
    if mode == "create":
        try: descend(name)
        except FileNotFoundError:
            try: os.mkdir(name, dir_fd=fd)
            except FileExistsError: pass
            descend(name)
        continue
    if mode == "stat":
        try: info = os.stat(name, dir_fd=fd, follow_symlinks=False)
        except FileNotFoundError:
            kind = "missing"
            break
        if stat.S_ISLNK(info.st_mode): sys.exit(65)
        if i == len(parts)-1 and not stat.S_ISDIR(info.st_mode):
            kind = "file"
            break
    descend(name)
if mode == "list":
    with os.scandir(fd) as items:
        for item in items:
            if item.is_symlink(): entries.append([item.name, "symlink"])
            elif item.is_dir(follow_symlinks=False): entries.append([item.name, "dir"])
            if len(entries) > 4096: sys.exit(66)
os.close(fd)
print(json.dumps([root, *identity, path, kind, entries], ensure_ascii=True))`;

class RemoteRefusal extends Error {}

function deny(): never {
  throwIpcError('PERMISSION_DENIED', 'Original SSH directory grant unavailable');
}

function failed(): never {
  throwIpcError('SSH_EXEC_FAILED', 'Could not verify the remote directory');
}

function valid(text: unknown): text is string {
  return typeof text === 'string' && !!text && text.length <= 4096 && !/[\x00-\x1f\x7f]/.test(text)
    && Buffer.from(text).toString() === text;
}

function absolute(path: string) {
  if (!valid(path) || !posix.isAbsolute(path) || posix.normalize(path) !== path || (path !== '/' && path.endsWith('/'))) deny();
  return path;
}

function decode(stdout: string, mode: Mode, root: string, path: string, expected?: SshPhysicalDirectory) {
  let tuple: unknown;
  try { tuple = JSON.parse(stdout); } catch { failed(); }
  if (!Array.isArray(tuple) || tuple.length !== 6) failed();
  const [base, dev, ino, resolvedPath, kind, rows] = tuple;
  if (base !== root || resolvedPath !== path || typeof dev !== 'string' || !/^\d{1,20}$/.test(dev) ||
      typeof ino !== 'string' || !/^[1-9]\d{0,19}$/.test(ino) || (expected && (dev !== expected.dev || ino !== expected.ino)) ||
      (kind !== 'dir' && !(mode === 'stat' && (kind === 'file' || kind === 'missing'))) ||
      !Array.isArray(rows) || rows.length > 4096 || (mode !== 'list' && rows.length)) failed();
  const entries = rows.map(row => {
    if (!Array.isArray(row) || row.length !== 2 || !valid(row[0]) || row[0].includes('/') ||
        row[0] === '.' || row[0] === '..' || !['dir', 'symlink'].includes(row[1])) failed();
    return { name: row[0], kind: row[1] };
  }).sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }));
  return { physical: { root, dev, ino }, kind, entries };
}

export function createSshDirectoryGrant(ports: SshDirectoryPorts) {
  const selections = new WeakMap<Registration, { grant?: Grant }>();
  type Journal = Map<string, 'pending' | 'confirmed'>;
  const receipts = new WeakMap<object, Journal>();

  function capture(ctx: HostIpcHandlerContext, scope: SessionRequestScope) {
    const registration = scope.registration;
    const { document, connection, owner: { dataOwnerId, ownerGeneration } } = registration;
    const lifetime = getHostDocumentLifetime(ctx);
    const signal = AbortSignal.any([lifetime, ctx.signal, scope.signal, registration.signal]);
    const { registerReplyCheck, onReplyFinished, assertCallerAuthorized } = ctx;
    const db = getCurrentDbClientSnapshot();
    const lease = ports.admission();
    const pool = ports.pool();
    const generation = ports.holdGeneration();
    if (!registerReplyCheck || !onReplyFinished || !assertCallerAuthorized || !connection || !document ||
        !dataOwnerId || db?.userId !== dataOwnerId || !db || !lease || !pool) deny();
    let finished = false;
    onReplyFinished(() => { finished = true; });
    const current = () => {
      const now = getActiveDataOwnerPushStamp();
      if (finished || signal.aborted || ctx.caller !== 'local' || getDeviceLinkInvokeContext() ||
          ctx.callerDocument !== document || getHostDocumentLifetime(ctx) !== lifetime || registration !== scope.registration ||
          registration.connection !== connection || isAppSessionBoundaryPending() ||
          dataOwnerId !== now.dataOwnerId || ownerGeneration !== now.ownerGeneration ||
          ctx.owner.dataOwnerId !== dataOwnerId || ctx.owner.ownerGeneration !== ownerGeneration ||
          db !== getCurrentDbClientSnapshot() || lease !== ports.admission() || pool !== ports.pool() ||
          lease.profile !== realpathSync.native(getUserDataDir())) deny();
      assertCallerAuthorized();
      scope.assertCurrent();
      pool.assertReplyIdentity();
      if (typeof lease.assertDeliveryCurrent === 'function') lease.assertDeliveryCurrent();
      else lease.assertCurrent();
    };
    const admit = () => {
      current();
      scope.assertBeforeCommit();
      lease.assertCurrent();
      if (generation !== ports.holdGeneration()) deny();
    };
    const reply = (check: () => void) => registerReplyCheck(() => {
      try { current(); check(); return true; } catch { return false; }
    });
    admit();
    return { registration, signal, db, lease, pool, lifetime, current, admit, reply };
  }

  async function execute(host: RemoteHost, mode: Mode, root: string, path: string, signal: AbortSignal,
    dispatch: () => void, expected?: SshPhysicalDirectory) {
    const command = ['python3', '-I', '-c', program, mode, root, expected?.dev ?? '', expected?.ino ?? '', path]
      .map(shellQuoteSh).join(' ');
    let sent = false;
    const result = await host.exec(command, {
      label: 'ssh-directory-' + mode, timeoutMs: 15_000, maxOutputBytes: 512 * 1024, signal,
      beforeDispatch() { if (sent) deny(); dispatch(); sent = true; },
    }).catch(() => failed());
    if (mode === 'create' && result.exitCode != null && result.exitCode !== 0 && !result.signal && !result.truncated)
      throw new RemoteRefusal();
    if (!sent || result.exitCode !== 0 || result.signal || result.truncated) failed();
    return decode(result.stdout, mode, root, path, expected);
  }

  async function select(ctx: HostIpcHandlerContext, scope: SessionRequestScope, id: string) {
    const req = capture(ctx, scope);
    if (!valid(id)) deny();
    const slot: { grant?: Grant } = {};
    selections.set(req.registration, slot);
    const host = req.pool.get(id);
    if (!host || host.getStatus() !== 'ready') deny();
    const target = await captureSshActionTarget(req.pool, host);
    req.admit();
    target.assertTarget();
    const choice = await ports.selectRoot(req.registration, id, req.signal);
    if (!choice || choice.purpose !== 'ssh-directory' || choice.registration !== req.registration || choice.id !== id) deny();
    const root = absolute(choice.root);
    const { registration, lifetime, db, lease, pool } = req;
    const assertCurrent = () => {
      if (selections.get(registration) !== slot || lifetime.aborted || registration.signal.aborted ||
          db !== getCurrentDbClientSnapshot() || lease !== ports.admission() || pool !== ports.pool() ||
          host.getStatus() !== 'ready' || choice.root !== root) deny();
      choice.assertCurrent();
      target.assertTarget();
    };
    const dispatch = () => { req.admit(); assertCurrent(); };
    const { physical } = await execute(host, 'select', root, root, req.signal, dispatch);
    dispatch();
    slot.grant = { id, host, lifetime: req.lifetime, identity: target.identity, physical, assertCurrent };
    req.reply(assertCurrent);
    return { resolvedPath: root };
  }

  function bind(channel: string, ctx: HostIpcHandlerContext, scope: SessionRequestScope) {
    const mode = channel === 'maker:remote-ssh:stat-remote-path' ? 'stat'
      : channel === 'maker:remote-ssh:list-remote-dir' ? 'list'
      : channel === 'maker:remote-ssh:mkdir-p-remote' ? 'create' : null;
    if (!mode) return null;
    const req = capture(ctx, scope);
    const grant = selections.get(req.registration)?.grant ?? deny();
    if (grant.lifetime !== req.lifetime) deny();
    const { id, host, physical, assertCurrent } = grant;
    const { root } = physical;
    let used = false;
    return async (payload: unknown) => {
      if (used) deny();
      used = true;
      const input = requireObject(payload);
      if (Object.keys(input).length !== 2 || input.id !== id) deny();
      const path = absolute(requireString(input.path, 'path'));
      const relative = posix.relative(root, path);
      if (relative === '..' || relative.startsWith('../')) deny();
      const strict = () => { req.admit(); assertCurrent(); };
      const deliver = () => { req.current(); assertCurrent(); };
      strict();
      const target = await captureSshActionTarget(req.pool, host);
      if (target.identity !== grant.identity) deny();
      const dispatch = () => { strict(); target.assertTarget(); };
      dispatch();
      req.reply(assertCurrent);
      const key = JSON.stringify([grant.identity, physical, path]);
      const journal: Journal = receipts.get(req.db) ?? new Map();
      receipts.set(req.db, journal);
      if (mode !== 'create') {
        const { kind, entries } = await execute(host, mode, root, path, req.signal, dispatch, physical);
        deliver();
        if (kind === 'missing' && journal.get(key) === 'confirmed') journal.delete(key);
        return mode === 'stat' ? { resolvedPath: path, kind } : { resolvedPath: path, entries };
      }
      if (!journal.has(key)) {
        let sent = false;
        try {
          await execute(host, 'create', root, path, req.signal, () => {
            dispatch();
            if (journal.has(key)) deny();
            if (journal.size >= 1024) {
              const oldest = [...journal].find(([, status]) => status === 'confirmed');
              if (!oldest) deny();
              journal.delete(oldest[0]);
            }
            journal.set(key, 'pending'); sent = true;
          }, physical);
          journal.set(key, 'confirmed');
        } catch (error) {
          if (!sent) deny();
          if (error instanceof RemoteRefusal) {
            journal.delete(key);
            failed();
          }
        }
        deliver();
        if (journal.get(key) === 'confirmed') return { resolvedPath: path };
      }
      try {
        deliver();
        await execute(host, 'verify', root, path, req.signal, deliver, physical);
        deliver();
        journal.set(key, 'confirmed');
        return { resolvedPath: path };
      } catch {
        throwIpcError('RESULT_UNKNOWN', 'Remote directory creation could not be confirmed');
      }
    };
  }

  return { select, bind, revoke: (registration: Registration) => selections.delete(registration) };
}

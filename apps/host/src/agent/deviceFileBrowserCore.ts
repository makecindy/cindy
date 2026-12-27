import { AsyncLocalStorage } from 'node:async_hooks';
import { homedir, hostname } from 'node:os';
import path from 'node:path';
import { and, inArray, isNotNull, isNull, sql } from 'drizzle-orm';
import type { PeerLinks } from '@cindy/agent-net';
import { FILE_BROWSER_EVENT_CHANNEL, FILE_BROWSER_REMOTE_OP_CHANNEL, parseFsWatchTopic,
  type InvokePayload, type PushOwnerStamp } from '@cindy/device-link';
import { assertInsideWorkdir, getSensitiveMediaBlocklist, isDirectoryArchiveAllowed, isPathAllowedAgainst,
  type SearcherLogger } from '@cindy/file-browser-core';
import { matchesHostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import { getActiveDataOwnerPushStamp, isAppSessionBoundaryPending } from '../../../desktop/src/main/appSessionState.js';
import { captureSharedTaskPeer, sharedTaskFileOperation } from '../../../desktop/src/main/device-link/sharedTaskDispatch.js';
import { assertSharedTaskWorkdir } from '../../../desktop/src/main/device-link/sharedTaskFileAccess.js';
import { bad, decodeWriteContent, resolveRequestedWorkdir, runLocalFileOp, WorkdirWatchManager,
  type RemoteOpArgs } from '../../../desktop/src/main/file-browser/deviceOpLocalCore.js';
import { getCurrentDbClientSnapshot, getDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import { remoteVisibleSessionSql } from '../../../desktop/src/main/localDb/ipc/botRemoteVisibility.js';
import { sessions } from '../../../desktop/src/main/localDb/schema.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import { normalizeWorkingDirForStorage } from '../../../desktop/src/shared/workingDir.js';
import { createDeviceFileExports, type DeviceFileUpload } from './deviceFileExportCore.js';
import { captureDeviceController, type DeviceReviewAuthority } from './deviceGitReviewCore.js';
import { foldProfilePath, isInsideProfilePath, isProfileWorkspaceDir, resolveKnownProfileDirs, resolveRealTarget } from './deviceProfileBoundary.js';

export const DEVICE_FILE_BROWSER_NOTES = {
  arrival: 'A request is bound to the link, sign-in, account database and hold generation it arrived with, before the dispatcher waits for anything. A replaced link or a finished hold never lets an older request through.',
  visibility: 'A folder that belongs to a session is judged by the nearest session folder above it: hidden companion sessions stay hidden. Folder contents, lists, searches and change notices for a wider folder leave out hidden, sensitive and profile files, and links to them. A folder no session uses behaves as it does on Desktop, because phones browse folders before they start a task.',
  paths: 'The checks read a relative path exactly as the file operation does, so a backslash cannot mean one file here and another there. A read is judged by where the file really is; a change also by where the entry itself is, since renaming or deleting a link changes the folder that holds it. The requested folder is resolved once, and that same folder is checked and opened. Whole-folder lists and searches ignore relPath, run ripgrep with --no-config --no-follow so inherited RIPGREP_CONFIG_PATH cannot follow symlinks, and apply one path-acceptance filter before counting so protected files, links or totals never leak and nearby siblings are kept. System names for the same disk, such as /System/Volumes/Data on macOS or a share of this computer on Windows, are refused because they hide where a file really is. A home folder that is itself a blocked system folder, such as /root, does not hide the workspaces in it.',
  profile: 'Every known Cindy profile directory on this machine (Desktop, legacy brand, and both Host regions) holds sign-ins and databases. Inside any of them, only Cindy workspace layouts (dialogues/<date>/<task>, bots/<bot>/workspace, im-working-dir/<name>, chat-workspaces/<name>) belonging to the active account when under owners/ and backed by a session can be reached, also through a linked profile path. Folders holding any profile or hidden companion folder cannot be renamed or deleted.',
  watches: 'A change watch belongs to the sign-in it started under and survives a hold. When that sign-in is replaced it sends nothing more, and the next subscription starts a new one. Access and the names it may send are checked again for every batch of changes, so a folder that is hidden later stops at once. While the account database is briefly closed, changes are left out and the watch stays.',
  transfers: 'Large and binary files are uploaded for the device that asked, after the same checks as a read. Uploads from this Host are not end-to-end encrypted and go through the official relay storage, so they are refused, and a running one stops, while the user requires encryption or uses a private relay. fileUrl and folder exports are not served yet, so caps does not offer them and they answer REMOTE_UNSUPPORTED, as uploads do for shared task guests.',
};

const TRANSFER_OPS = new Set(['fileUrl', 'exportDirStart', 'exportDirStatus']);
const EXPORT_OPS = new Set(['exportFileStart', 'exportFileStatus']);
const WHOLE_FOLDER_OPS = new Set(['listAllFiles', 'searchCollect']);
type Transport = Pick<PeerLinks, 'onFrame'>;
type Operation = NonNullable<ReturnType<typeof sharedTaskFileOperation>>;
type Arrival = ReturnType<typeof captureArrival>;

export interface DeviceFilePorts {
  authority: DeviceReviewAuthority;
  profileDir: string;
  logger: SearcherLogger;
  current(): boolean;
  assertWritable(): void;
  holdGeneration(): number;
  rgPath(): string;
  upload: DeviceFileUpload;
  assertUploadAllowed(): void;
  push(channel: string, payload: unknown, owner: PushOwnerStamp): void;
}

function deny(): never {
  throwIpcError('PERMISSION_DENIED', 'Remote file access is not authorized');
}

function captureOwner(ports: DeviceFilePorts) {
  const owner = getActiveDataOwnerPushStamp();
  const database = getCurrentDbClientSnapshot();
  if (!owner.dataOwnerId || owner.dataOwnerId !== database?.userId) deny();
  const ownerId = owner.dataOwnerId;
  const sameOwner = () => ports.current() && matchesHostIpcOwnerStamp(owner, getActiveDataOwnerPushStamp());
  return {
    owner, ownerId, sameOwner,
    current: () => sameOwner() && !isAppSessionBoundaryPending() && getCurrentDbClientSnapshot() === database,
  };
}

function captureArrival(ports: DeviceFilePorts, peer: string) {
  const shared = captureSharedTaskPeer(peer);
  const controller = captureDeviceController(ports.authority, peer, FILE_BROWSER_REMOTE_OP_CHANNEL, () => true, shared);
  const { ownerId, current } = captureOwner(ports);
  const generation = ports.holdGeneration();
  function assertCurrent(operation: Operation) {
    try { controller.assertInvocation(); } catch { deny(); }
    if (!current() || (shared && !shared.authorize(operation))) deny();
  }
  function assertNotHeld() {
    ports.assertWritable();
    if (ports.holdGeneration() !== generation) throwIpcError('PRECONDITION_FAILED', 'The profile was handed over after this request arrived');
  }
  return {
    ownerId, peer, shared, assertCurrent,
    assertWritable() { assertCurrent('file.write'); assertNotHeld(); },
    assertTransfer() {
      try { controller.assertCurrent(); } catch { deny(); }
      if (!current()) deny();
      assertNotHeld();
      ports.assertUploadAllowed();
    },
  };
}

const fold = foldProfilePath;
const inside = isInsideProfilePath;
const toPosixRel = (root: string, target: string) => path.relative(root, target).split(path.sep).join('/');
const normalizeRelCandidate = (root: string, relPath: string) =>
  path.resolve(root, process.platform === 'win32' ? relPath.replace(/\\/g, '/') : relPath);

function ancestors(file: string) {
  const found: string[] = [];
  for (let dir = file; ; dir = path.dirname(dir)) {
    const stored = normalizeWorkingDirForStorage(dir);
    if (stored) found.push(stored);
    if (path.dirname(dir) === dir) return found;
  }
}

async function sessionFolders(files: string[]) {
  const rows = await getDbClient().drizzle.select({
    dir: sessions.workingDir,
    visible: sql<number>`MAX(${sql.raw(remoteVisibleSessionSql('sessions'))})`,
  }).from(sessions).where(and(inArray(sessions.workingDir, [...new Set(files.flatMap(ancestors))]), isNull(sessions.remoteHostId)))
    .groupBy(sessions.workingDir);
  const visible = new Map(rows.map(row => [normalizeWorkingDirForStorage(row.dir), row.visible === 1]));
  return (file: string) => {
    const dir = ancestors(file).find(candidate => visible.has(candidate));
    return dir === undefined ? undefined : { dir, visible: visible.get(dir) === true };
  };
}

const SYSTEM_ALIASES = process.platform === 'darwin' ? ['/System/Volumes', '/.nofollow', '/.resolve', '/.vol'] : [];
const OWN_SHARE = process.platform === 'win32' ? new RegExp(`^\\\\\\\\(localhost|127\\.[\\d.]+|${hostname()}(\\.[^\\\\]+)?|[^\\\\]+\\.ipv6-literal\\.net)\\\\`, 'i') : null;

async function sensitivePaths() {
  const homes = [homedir(), await resolveRealTarget(homedir())].map(fold);
  return [...getSensitiveMediaBlocklist().filter(entry => !homes.includes(fold(entry))), ...SYSTEM_ALIASES];
}

async function hiddenFolders() {
  const rows = await getDbClient().drizzle.select({ dir: sessions.workingDir }).from(sessions)
    .where(and(isNull(sessions.remoteHostId), isNotNull(sessions.workingDir)))
    .groupBy(sessions.workingDir).having(sql`MAX(${sql.raw(remoteVisibleSessionSql('sessions'))}) = 0`);
  return Promise.all(rows.map(row => resolveRealTarget(row.dir!).catch(() => row.dir!)));
}

async function assertReachable(profileDir: string, ownerId: string, workdir: string, relPaths: string[], write: boolean, shared: boolean) {
  const [root, profiles, sensitive, folders] = await Promise.all([
    resolveRealTarget(workdir), resolveKnownProfileDirs(profileDir), sensitivePaths(), hiddenFolders(),
  ]);
  const hidden = shared ? folders.filter(dir => !inside(dir, root)) : folders;
  const protectionPaths = relPaths.flatMap(rel => process.platform !== 'win32' && rel.includes('\\')
    ? [rel, rel.replace(/\\/g, '/')] : [rel]);
  const files = protectionPaths.map(relPath => path.join(workdir, assertInsideWorkdir(workdir, relPath)));
  const targets = await Promise.all(files.map(async file => ({ file, spots: [await resolveRealTarget(file),
    ...write ? [path.join(await resolveRealTarget(path.dirname(file)), path.basename(file))] : []] })));
  const folder = await sessionFolders(targets.flatMap(({ file, spots }) => [file, ...spots]));
  for (const { file, spots } of targets) {
    const found = await Promise.all([file, ...spots].map(folder).filter(session => session !== undefined)
      .map(async session => ({ ...session, dir: await resolveRealTarget(session.dir) })));
    for (const spot of spots) {
      const own = found.filter(({ dir }) => inside(dir, spot) && !(write && inside(spot, dir)));
      const holdingProfiles = profiles.filter(profile => inside(profile, spot));
      if (!holdingProfiles.every(profile => own.some(({ dir }) => isProfileWorkspaceDir(profile, dir, ownerId)))) deny();
      if (hidden.some(dir => inside(dir, spot) && !own.some(session => session.visible && inside(dir, session.dir)))) deny();
      if (write && [...profiles, ...hidden].some(kept => inside(spot, kept))) deny();
    }
    for (const place of [file, ...spots])
      if (OWN_SHARE?.test(place) || !isPathAllowedAgainst(fold(place), sensitive.map(fold)) || (write && !isDirectoryArchiveAllowed(place, sensitive))) deny();
  }
}

async function openedFolder(...args: Parameters<typeof resolveRequestedWorkdir>) {
  const { exec, workdir } = await resolveRequestedWorkdir(...args);
  return { exec, workdir: exec.kind === 'local' ? path.resolve(workdir) : workdir };
}

async function createFolderScanPolicy(workdir: string, profileDir: string) {
  const root = await resolveRealTarget(workdir);
  const kept = [...await sensitivePaths(), ...await resolveKnownProfileDirs(profileDir), ...await hiddenFolders()];
  const blocked = kept.filter(entry => entry !== root && inside(root, entry));
  const refused = blocked.map(fold);
  const accepts = (relPath: string) => {
    const candidate = normalizeRelCandidate(root, relPath);
    return inside(root, candidate) && isPathAllowedAgainst(fold(candidate), refused);
  };
  return {
    root,
    accepts,
    scanOptions: {
      projectRootOnly: true as const,
      searchExclude: blocked.map(entry => toPosixRel(root, entry)),
      accepts,
    },
  };
}

export function createDeviceFileBrowser(ports: DeviceFilePorts) {
  const arrivals = new AsyncLocalStorage<Arrival | null>();
  const watches = new Map<string, { sameOwner(): boolean; stop(): void }>();
  const exports = createDeviceFileExports(ports);
  let closed = false;

  function admit<T>(peer: string, channel: string | undefined, run: () => T): T {
    if (channel !== FILE_BROWSER_REMOTE_OP_CHANNEL) return run();
    let arrival: Arrival | null = null;
    try { arrival = closed ? null : captureArrival(ports, peer); } catch { }
    return arrivals.run(arrival, run);
  }

  async function invoke(args: unknown[]) {
    const input = args[0] as RemoteOpArgs | undefined;
    if (args.length !== 1 || typeof input?.op !== 'string' || typeof input.workdir !== 'string' || !input.workdir)
      return bad('invalid remote-op args');
    const arrival = arrivals.getStore() ?? deny();
    arrival.assertCurrent('file.read');
    const exporting = EXPORT_OPS.has(input.op);
    if (TRANSFER_OPS.has(input.op) || (exporting && arrival.shared)) return bad('REMOTE_UNSUPPORTED');
    const assertTransfer = () => { if (closed) deny(); arrival.assertTransfer(); };
    if (input.op === 'exportFileStatus') return exports.status(arrival.peer, input.transferId);
    const operation = exporting ? 'file.read' : sharedTaskFileOperation(input.op);
    if (!operation) return bad(`unknown op: ${input.op}`);
    const write = operation === 'file.write';
    const admitted = () => { if (exporting) assertTransfer(); return write ? arrival.assertWritable() : arrival.assertCurrent(operation); };
    admitted();
    if (input.op === 'caps') return { ok: true as const, gzip: true as const, showIgnoredDirs: true as const,
      completeDirectoryListing: true as const, fileRead: false as const, dirExport: false as const, folderAttachment: false as const };
    const { shared } = arrival;
    const sharedWorkdir = () => shared ? assertSharedTaskWorkdir(shared, input.workdir, operation) : null;
    const { exec, workdir } = await openedFolder(input, await sharedWorkdir(), ports.logger);
    if (exec.kind === 'ssh') throwIpcError('UNSUPPORTED_CAPABILITY', 'SSH workspace files are not available from this computer yet');
    const decoded = await decodeWriteContent(input, ports.logger);
    if (!decoded.ok) return bad('invalid contentGz');
    const whole = WHOLE_FOLDER_OPS.has(input.op);
    const targets = input.op === 'renameEntry' ? [input.fromRel ?? '', input.toRel ?? ''] : [whole ? '' : input.relPath ?? ''];
    await assertReachable(ports.profileDir, arrival.ownerId, workdir, targets, write, !!shared);
    const policy = whole || input.op === 'listDir' ? await createFolderScanPolicy(workdir, ports.profileDir) : null;
    await sharedWorkdir();
    admitted();
    if (exporting) return exports.start(arrival.peer, workdir, input, assertTransfer);
    const result = await runLocalFileOp(policy ? policy.root : workdir, input, decoded.content, {
      rgPath: ports.rgPath,
      logger: ports.logger,
      assertWritable: arrival.assertWritable,
      ...policy?.scanOptions,
    });
    await sharedWorkdir();
    arrival.assertCurrent(operation);
    return result;
  }

  function drop(topicDir: string, entry = watches.get(topicDir)) {
    if (watches.get(topicDir) === entry) watches.delete(topicDir);
    entry?.stop();
  }

  async function watch(topicDir: string) {
    if (closed || watches.get(topicDir)?.sameOwner()) return;
    drop(topicDir);
    const entry = { sameOwner: () => true, stop() {} };
    watches.set(topicDir, entry);
    const failed = (error: unknown, ends = true) => {
      ports.logger.warn('device file watch failed', { ends, error: String(error) });
      if (ends) drop(topicDir, entry);
    };
    try {
      const { owner, ownerId, sameOwner, current } = captureOwner(ports);
      entry.sameOwner = sameOwner;
      const wanted = () => !closed && watches.get(topicDir) === entry && sameOwner();
      const { exec, workdir } = await openedFolder({ op: 'watch', workdir: topicDir }, null, ports.logger);
      if (!wanted() || !current() || exec.kind === 'ssh') return drop(topicDir, entry);
      const visible = async () => {
        await assertReachable(ports.profileDir, ownerId, workdir, [''], false, false);
        return createFolderScanPolicy(workdir, ports.profileDir);
      };
      await visible();
      if (!wanted() || !current()) return drop(topicDir, entry);
      let changes: Parameters<ConstructorParameters<typeof WorkdirWatchManager>[0]>[0][] = [];
      let sent = Promise.resolve();
      const send = async () => {
        const batch = changes;
        changes = [];
        if (!wanted()) return drop(topicDir, entry);
        if (batch.length === 0) return;
        const { accepts } = await visible();
        if (!wanted()) return drop(topicDir, entry);
        for (const event of batch) if (accepts(event.relPath)) ports.push(FILE_BROWSER_EVENT_CHANNEL, { ...event, workdir: topicDir }, owner);
      };
      const manager = new WorkdirWatchManager(event => {
        if (!wanted()) return drop(topicDir, entry);
        if (changes.push(event) === 1) sent = sent.then(send).catch(error => failed(error, error?.code === 'PERMISSION_DENIED'));
      });
      entry.stop = () => {
        changes = [];
        manager.stopAll();
      };
      await manager.start(workdir, { hideMetaFiles: true });
      if (!wanted()) drop(topicDir, entry);
    } catch (error) { failed(error); }
  }

  const folders = (topics: readonly string[]) => topics.map(parseFsWatchTopic).filter(dir => dir !== null);
  return {
    admit, invoke,
    transport: <T extends Transport>(client: T): T => new Proxy(client, {
      get(target, prop) {
        if (prop === 'onFrame') return (receive: Parameters<Transport['onFrame']>[0]) => target.onFrame(env =>
          env.kind === 'invoke' && env.src
            ? admit(env.src, (env.payload as InvokePayload | undefined)?.channel, () => receive(env)) : receive(env));
        const value = Reflect.get(target, prop);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    }),
    subscribed(topics: readonly string[]) { for (const dir of folders(topics)) void watch(dir); },
    released(topics: readonly string[]) {
      for (const dir of folders(topics)) drop(dir);
    },
    watching: () => watches.size,
    dispose() {
      closed = true;
      for (const dir of [...watches.keys()]) drop(dir);
    },
  };
}

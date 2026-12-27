import { realpath } from 'node:fs/promises';
import { hostname } from 'node:os';
import path from 'node:path';
import { and, eq, inArray, isNotNull, isNull, sql } from 'drizzle-orm';
import { legacyBrandUserDataDirNames } from '@cindy/maker-shared/brand-identity';
import { activeOwnerScopeKey, dataOwnerStorageKey, getActiveAppSession } from '../../../desktop/src/main/appSessionState.js';
import { getBlobInfo } from '../../../desktop/src/main/cindy-media/ledger.js';
import { resolveOfficialUserDataDirs } from '../../../desktop/src/main/devCliFlags.js';
import { getDeviceLinkInvokeContext } from '../../../desktop/src/main/device-link/invoke-context.js';
import { createMediaFetch, type MediaFetchPorts } from '../../../desktop/src/main/device-link/mediaFetch.js';
import { assertSharedTaskMedia, messagesShowMedia } from '../../../desktop/src/main/device-link/sharedTaskMediaAccess.js';
import { isPathAllowedAgainst } from '../../../desktop/src/main/filePathPolicy.js';
import { createImageCacheStore } from '../../../desktop/src/main/imageCacheStore.js';
import { getCurrentDbClientSnapshot } from '../../../desktop/src/main/localDb/client/current.js';
import { remoteVisibleSessionSql } from '../../../desktop/src/main/localDb/ipc/botRemoteVisibility.js';
import { sessions } from '../../../desktop/src/main/localDb/schema.js';
import { getSessionFsSnapshot } from '../../../desktop/src/main/localDb/sessionFsSnapshot.js';
import { createReservedMediaResolver, RESERVED_VIDEO_MIME_BY_EXT, reservedVideoHosts } from '../../../desktop/src/main/reservedMediaUrlCore.js';
import { getAppDataDir, getUserDataDir } from '../../../desktop/src/main/userDataPath.js';
import { normalizeWorkingDirForStorage } from '../../../desktop/src/shared/workingDir.js';
import { hostBlobStore } from '../media-store.js';

export const DEVICE_MEDIA_NOTES = {
  origin: 'The split into a shared core and the account checks for stored media follow the approach of PR 14043.',
  owner: 'All accounts of one profile share the media folders. A stored picture or attachment is served only when the ledger or the sessions of the signed-in account know it, also when it is asked for by its path. Old videos and imported pictures have no ledger, so a message of this account must show them.',
  paths: 'A Cindy profile holds sign-ins and databases, and Desktop and the Hosts of both regions each have one next to the other. Inside any of them only owned media, files that arrived for a session or a group of this account, and the folders where Cindy keeps workspaces can be read. A task that was started in another folder of a profile does not open that folder. Folders of hidden companions stay hidden, also from a guest whose task is outside of them. A shared-task guest is held to the task by the shared check before these.',
  replies: 'Failures reach the other device as text, so a failure that names a path on this computer is replaced.',
  uploads: 'Uploads from Host are not end-to-end encrypted. They are refused, and a running one stops, while the user requires encryption or uses a private relay. An upload for a guest stops when the guest loses access. Small files are still sent inside the reply.',
  ssh: 'Files of an SSH task are not served yet and answer REMOTE_UNSUPPORTED.',
};

export interface DeviceMediaPorts extends Pick<MediaFetchPorts, 'access' | 'uploadLocalFile' | 'removeRemote'> {
  assertUploadAllowed(): void;
}

const images = createImageCacheStore(getUserDataDir);
const resolveVideo = createReservedMediaResolver('xdt-video', reservedVideoHosts(getUserDataDir), RESERVED_VIDEO_MIME_BY_EXT);
const LOCAL_PATH = /(?:^|[^\w/])(?:\/(?!\/)|[A-Za-z]:[\\/](?!\/)|\\\\)/;
const OTHER_NAMES = process.platform === 'darwin' ? ['/System/Volumes', '/.nofollow', '/.resolve', '/.vol'] : [];
const OWN_SHARE = process.platform === 'win32' ? new RegExp(`^\\\\\\\\(localhost|127\\.[\\d.]+|${hostname()}(\\.[^\\\\]+)?|[^\\\\]+\\.ipv6-literal\\.net)\\\\`, 'i') : null;

const WORKSPACE = /^(?:dialogues\/[^/]+\/[^/]+|bots\/[^/]+\/workspace|bot-groups\/[^/]+\/files|(?:im-working-dir|chat-workspaces)\/[^/]+|task-copies\/project-[^/]+)(?:\/|$)/;
const TASK_FILE = /^(?:cc-agent\/shared-media|hook-attachments)\/([^/]+)\/./;
const OWN_TASK_FILE = /^im-attachments\/[^/]+\/sessions\/([^/]+)\/./;
const OWN_GROUP_FILE = /^bot-groups\/[^/]+\/attachments\/[^/]+\/./;

function refuse(): never {
  throw new Error('[PERMISSION_DENIED] Media is not available in this account');
}

async function forOwner<T>(read: (client: NonNullable<ReturnType<typeof getCurrentDbClientSnapshot>>['client']) => Promise<T>): Promise<T> {
  const database = getCurrentDbClientSnapshot();
  const scope = activeOwnerScopeKey();
  const changed = () => scope !== activeOwnerScopeKey() || database !== getCurrentDbClientSnapshot();
  if (!database || database.userId !== getActiveAppSession().dataOwnerId) throw new Error('DEVICE_LINK_SCOPE_CHANGED');
  const result = await read(database.client);
  if (changed()) throw new Error('DEVICE_LINK_SCOPE_CHANGED');
  return result;
}

const inside = (root: string, file: string) => !isPathAllowedAgainst(file, [root]);
const real = (file: string) => realpath(file).catch(() => path.resolve(file));

function below(root: string, file: string): string[] | null {
  return file !== root && inside(root, file) ? path.relative(root, file).split(path.sep) : null;
}

async function resolveBlob(url: string) {
  const blob = hostBlobStore.resolveSafe(url);
  const info = await forOwner(client => getBlobInfo(blob.hash, client.drizzle));
  if (info?.mimeType !== blob.mimeType || info.ext !== path.extname(blob.absPath)) refuse();
  return blob;
}

async function assertOwnSession(id: string) {
  const [row] = await forOwner(async client => client.drizzle.select({ id: sessions.id }).from(sessions).where(eq(sessions.id, id)).limit(1).all());
  if (!row) refuse();
}

const shown = new WeakMap<object, Set<string>>();
async function assertShown(url: string) {
  await forOwner(async client => {
    const known = shown.get(client) ?? new Set<string>();
    if (known.has(url)) return;
    if (!await messagesShowMedia(url)) refuse();
    shown.set(client, known.add(url));
  });
}

async function resolveImage(url: string) {
  const image = images.resolveSafe(url);
  const session = below(images.getCacheRoot(), image.absPath)?.[0];
  if (session) await assertOwnSession(session);
  else await assertShown(url);
  return image;
}

function ancestors(file: string) {
  const found: string[] = [];
  for (let dir = file; ; dir = path.dirname(dir)) {
    const stored = normalizeWorkingDirForStorage(dir);
    if (stored) found.push(stored);
    if (path.dirname(dir) === dir) return found;
  }
}

async function sessionFolders(names: string[]) {
  const visible = sql<number>`MAX(${sql.raw(remoteVisibleSessionSql('sessions'))})`;
  const [above, hidden] = await forOwner(({ drizzle }) => Promise.all([
    drizzle.select({ dir: sessions.workingDir, visible }).from(sessions)
      .where(and(inArray(sessions.workingDir, [...new Set(names.flatMap(ancestors))]), isNull(sessions.remoteHostId))).groupBy(sessions.workingDir).all(),
    drizzle.select({ dir: sessions.workingDir }).from(sessions)
      .where(and(isNotNull(sessions.workingDir), isNull(sessions.remoteHostId))).groupBy(sessions.workingDir).having(sql`${visible} = 0`).all(),
  ]));
  return {
    above: await Promise.all(above.map(async row => ({ dir: await real(row.dir!), visible: row.visible === 1 }))),
    hidden: await Promise.all(hidden.map(row => real(row.dir!))),
  };
}

function profileFolders() {
  const apps = getAppDataDir();
  return [getUserDataDir(), ...resolveOfficialUserDataDirs(apps),
    ...[...legacyBrandUserDataDirNames(), path.join('CindyHost', 'cn'), path.join('CindyHost', 'global')].map(name => path.join(apps, name))];
}

function placeInProfile(profile: string, file: string) {
  const parts = below(profile, file) ?? [];
  if (parts[0] !== 'owners') return { own: false, place: parts.join('/') };
  const own = parts[1] === dataOwnerStorageKey(getActiveAppSession().dataOwnerId ?? '');
  return { own, place: own ? parts.slice(2).join('/') : '' };
}

async function hiddenFrom(hidden: string[]) {
  const guest = getDeviceLinkInvokeContext()?.sharedTask;
  const folder = guest && (await getSessionFsSnapshot(guest.author.sessionId))?.workingDir;
  if (!folder) return hidden;
  const root = await real(folder);
  return hidden.filter(dir => !inside(dir, root));
}

async function assertLocalMediaPath(file: string, requested: string) {
  if (OWN_SHARE?.test(file) || !isPathAllowedAgainst(file, OTHER_NAMES)) refuse();
  const [blobs, cache, ...profiles] = await Promise.all([hostBlobStore.getBlobsRoot(), images.getCacheRoot(), ...profileFolders()].map(real));
  if (below(blobs, file)) {
    const { absPath } = await resolveBlob(`cindy-media://blobs/${path.basename(file)}`);
    if (await real(absPath) !== file) refuse();
    return;
  }
  const cached = below(cache, file);
  if (cached) return assertOwnSession(cached[0]);
  const holding = profiles.filter(profile => inside(profile, file));
  const places = holding.map(profile => placeInProfile(profile, file));
  if (places.some(({ own, place }) => own && OWN_GROUP_FILE.test(place))) return;
  const task = places.map(({ own, place }) => (own ? OWN_TASK_FILE : TASK_FILE).exec(place)?.[1]).find(Boolean);
  if (task) return assertOwnSession(task);
  const folders = await sessionFolders([requested, file]);
  const own = folders.above.filter(({ dir }) => inside(dir, file));
  if (!holding.every(profile => own.some(({ dir }) => WORKSPACE.test(placeInProfile(profile, dir).place)))) refuse();
  if ((await hiddenFrom(folders.hidden)).some(dir => inside(dir, file) && !own.some(folder => folder.visible && inside(dir, folder.dir)))) refuse();
}

export function createDeviceMedia(ports: DeviceMediaPorts) {
  const media = createMediaFetch({
    access: ports.access,
    resolveImage, resolveBlob, assertLocalMediaPath,
    async resolveVideo(url) {
      const video = resolveVideo(url);
      await assertShown(url);
      return video;
    },
    assertSharedTaskMedia: (url, capture) => assertSharedTaskMedia(url, capture, hostBlobStore.parseBlobUrl),
    async materializeSshRemoteMedia() {
      throw new Error('[REMOTE_UNSUPPORTED] Files of an SSH task are not available from this computer yet');
    },
    async uploadLocalFile(file, options) {
      const guest = getDeviceLinkInvokeContext()?.sharedTask;
      const assertCurrent = () => {
        options?.assertCurrent?.();
        ports.assertUploadAllowed();
        if (guest && !guest.authorize('attachment.read')) refuse();
      };
      assertCurrent();
      return ports.uploadLocalFile(file, { ...options, assertCurrent });
    },
    removeRemote: ports.removeRemote,
  });
  return async (request: unknown) => {
    try {
      return await media.fetchLocalMediaToOss(request);
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') throw new Error('[MEDIA_SOURCE_MISSING] Media source is missing on this Host');
      if (LOCAL_PATH.test(error instanceof Error ? error.message : String(error))) throw new Error('Media could not be read on this Host');
      throw error;
    }
  };
}

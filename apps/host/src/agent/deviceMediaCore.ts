import { AsyncLocalStorage } from 'node:async_hooks';
import { lstat, realpath } from 'node:fs/promises';
import path from 'node:path';
import { isScopedPeer } from '@cindy/device-link';
import { readMessageSourceDevice } from '@cindy/maker-shared/message-source';
import { and, eq, inArray, isNotNull, isNull, sql } from 'drizzle-orm';
import { activeOwnerScopeKey, getActiveAppSession, isAppSessionBoundaryPending } from '../../../desktop/src/main/appSessionState.js';
import { getBlobInfo } from '../../../desktop/src/main/cindy-media/ledger.js';
import { ownerScopedPath } from '../../../desktop/src/main/dataOwnerPath.js';
import { agentNetMediaDestination } from '../../../desktop/src/main/device-link/agentNetMediaRouting.js';
import { getDeviceLinkInvokeContext } from '../../../desktop/src/main/device-link/invoke-context.js';
import { createMediaFetch, type MediaFetchPorts } from '../../../desktop/src/main/device-link/mediaFetch.js';
import { assertSharedTaskMedia, messagesShowMedia } from '../../../desktop/src/main/device-link/sharedTaskMediaAccess.js';
import { createImageCacheStore } from '../../../desktop/src/main/imageCacheStore.js';
import { getCurrentDbClientSnapshot } from '../../../desktop/src/main/localDb/client/current.js';
import { remoteVisibleSessionSql } from '../../../desktop/src/main/localDb/ipc/botRemoteVisibility.js';
import { messages, sessions } from '../../../desktop/src/main/localDb/schema.js';
import { getSessionFsSnapshot } from '../../../desktop/src/main/localDb/sessionFsSnapshot.js';
import { createReservedMediaResolver, RESERVED_VIDEO_MIME_BY_EXT, reservedVideoHosts } from '../../../desktop/src/main/reservedMediaUrlCore.js';
import { getUserDataDir } from '../../../desktop/src/main/userDataPath.js';
import { resolveApprovedUserDataRoot } from '../../../desktop/src/main/utils/approvedUserDataRoot.js';
import { isSerializedUserContentEnvelope } from '../../../desktop/src/shared/messageContentShape.js';
import { hostBlobStore } from '../media-store.js';
import { sensitivePaths } from './deviceFileBrowserCore.js';
import { isInsideProfilePath as inside, isProfileWorkspaceDir, OWN_SHARE, placeInProfile, relativePartsBelowProfile, resolveKnownProfileDirs,
  storedAncestors } from './deviceProfileBoundary.js';

export const DEVICE_MEDIA_NOTES = {
  origin: 'The split into a shared core and the account checks for stored media follow the approach of PR 14043.',
  owner: 'All accounts of one profile share the media folders. A stored picture or attachment is served only when the ledger or the sessions of the signed-in account know it, also when it is asked for by its path. Old videos and imported pictures have no ledger, so a message of this account must show them.',
  paths: 'A Cindy profile holds sign-ins and databases, and Desktop and the Hosts of both regions each have one next to the other. Inside any of them only owned media, files that arrived for a session or a group of this account, and the folders where Cindy keeps workspaces can be read. A task that was started in another folder of a profile does not open that folder. The profiles and their workspace folders are the ones the file browser uses. Folders of hidden companions stay hidden, also from a guest whose task is outside of them. A shared-task guest is held to the task by the shared check before these.',
  replies: 'Failures reach the other device as text, so a failure that names a path on this computer is replaced.',
  uploads: 'Uploads from Host are not end-to-end encrypted. They are refused, and a running one stops, while the user requires encryption or uses a private relay. An object that was uploaded earlier is not handed out then either. An upload stops when the guest or the device that asked for it loses access, or when remote control is turned off. Another one that waited for the same upload then starts its own. Small files are still sent inside the reply.',
  covers: 'Host has no system thumbnails, so a request for a video cover gets the file facts without a picture and the other device shows its file icon. Nothing is uploaded for it.',
  ssh: 'Files of an SSH task are not served yet and answer REMOTE_UNSUPPORTED.',
};

export interface DeviceMediaPorts extends Pick<MediaFetchPorts, 'access' | 'uploadLocalFile' | 'removeRemote'> {
  assertUploadAllowed(): void;
}

const images = createImageCacheStore(getUserDataDir);
const resolveVideo = createReservedMediaResolver('xdt-video', reservedVideoHosts(getUserDataDir), RESERVED_VIDEO_MIME_BY_EXT);
const LOCAL_PATH = /(?:^|[^\w/])(?:\/(?!\/)|[A-Za-z]:[\\/](?!\/)|\\\\)/;
const TASK_FILE = /^(?:cc-agent\/shared-media|hook-attachments)\/([^/]+)\/./;
const OWN_TASK_FILE = /^im-attachments\/[^/]+\/sessions\/([^/]+)\/./;
const OWN_GROUP_FILE = /^bot-groups\/[^/]+\/attachments\/[^/]+\/./;
const STAGED_FILE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}-[a-zA-Z0-9._-]{1,120}$/;

const REFUSED = '[PERMISSION_DENIED] Media is not available in this account';

function refuse(): never {
  throw new Error(REFUSED);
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

const real = (file: string) => realpath(file).catch(() => path.resolve(file));

const lastNames = (file: string, count: number) => count ? file.split(path.sep).slice(-count) : [];

function below(root: string, file: string) {
  const parts = relativePartsBelowProfile(root, file);
  return parts && lastNames(file, parts.length);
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

async function sessionFolders(names: string[]) {
  const visible = sql<number>`MAX(${sql.raw(remoteVisibleSessionSql('sessions'))})`;
  const [above, hidden] = await forOwner(({ drizzle }) => Promise.all([
    drizzle.select({ dir: sessions.workingDir, visible }).from(sessions)
      .where(and(inArray(sessions.workingDir, [...new Set(names.flatMap(storedAncestors))]), isNull(sessions.remoteHostId))).groupBy(sessions.workingDir).all(),
    drizzle.select({ dir: sessions.workingDir }).from(sessions)
      .where(and(isNotNull(sessions.workingDir), isNull(sessions.remoteHostId))).groupBy(sessions.workingDir).having(sql`${visible} = 0`).all(),
  ]));
  return {
    above: await Promise.all(above.map(async row => ({ dir: await real(row.dir!), visible: row.visible === 1 }))),
    hidden: await Promise.all(hidden.map(row => real(row.dir!))),
  };
}

function placeOf(profile: string, file: string) {
  const { shared, parts } = placeInProfile(profile, file);
  return { shared, place: lastNames(file, parts.length).join('/') };
}

async function hiddenFrom(hidden: string[]) {
  const guest = getDeviceLinkInvokeContext()?.sharedTask;
  const folder = guest && (await getSessionFsSnapshot(guest.author.sessionId))?.workingDir;
  if (!folder) return hidden;
  const root = await real(folder);
  return hidden.filter(dir => !inside(dir, root));
}

function sentFromDevice(row: { content: string; agentMeta: string | null }, requested: string) {
  if (!row.agentMeta) return false;
  try {
    const meta = JSON.parse(row.agentMeta);
    if (!readMessageSourceDevice(meta) || meta.sharedTaskAuthor || meta.sourcePlugin || meta.silentInput) return false;
    const body: unknown = JSON.parse(row.content);
    return isSerializedUserContentEnvelope(body) && Array.isArray(body.files)
      && body.files.some(entry => entry?.path === requested && typeof entry.name === 'string' && entry.name.length > 0);
  } catch {
    return false;
  }
}

async function assertSentDraftFile(file: string, requested: string) {
  const caller = getDeviceLinkInvokeContext();
  if (caller?.sharedTask || isScopedPeer(caller?.controllerDeviceId) || isScopedPeer(agentNetMediaDestination())) refuse();
  const name = path.basename(requested);
  if (!STAGED_FILE.test(name) || isAppSessionBoundaryPending()) refuse();
  await forOwner(async ({ drizzle }) => {
    const rows = await drizzle.select({ content: messages.content, agentMeta: messages.agentMeta })
      .from(messages).innerJoin(sessions, eq(messages.sessionId, sessions.id))
      .where(and(eq(messages.role, 'user'), isNotNull(messages.agentMeta), isNull(messages.rewindAt), isNull(sessions.remoteHostId),
        sql.raw(remoteVisibleSessionSql('sessions')),
        sql`(${sessions.clearedAt} IS NULL OR ${messages.createdAt} > ${sessions.clearedAt})`,
        sql`instr(${messages.content}, ${JSON.stringify(requested)}) > 0`)).all();
    if (!rows.some(row => sentFromDevice(row, requested))) refuse();
    const [target, entry] = await Promise.all([realpath(requested), lstat(file)]);
    const directory = path.dirname(requested);
    const root = resolveApprovedUserDataRoot(directory);
    if (root.status === 'missing' || root.status === 'invalidated') refuse();
    const expected = path.join(root.status === 'approved' ? root.physicalPath : directory, name);
    if (file !== expected || target !== file || !entry.isFile() || entry.nlink !== 1 || isAppSessionBoundaryPending()) refuse();
  });
}

async function assertLocalMediaPath(file: string, requested: string) {
  if (OWN_SHARE?.test(file) || (await sensitivePaths()).some(entry => inside(entry, file))) refuse();
  const owner = getActiveAppSession().dataOwnerId;
  if (owner && path.dirname(requested) === ownerScopedPath(getUserDataDir(), owner, 'chat-attachments', 'drafts'))
    return assertSentDraftFile(file, requested);
  const [blobs, cache, profiles] = await Promise.all([real(hostBlobStore.getBlobsRoot()), real(images.getCacheRoot()), resolveKnownProfileDirs()]);
  if (below(blobs, file)) {
    const { absPath } = await resolveBlob(`cindy-media://blobs/${path.basename(file)}`);
    if (await real(absPath) !== file) refuse();
    return;
  }
  const cached = below(cache, file);
  if (cached) return assertOwnSession(cached[0]);
  const holding = profiles.filter(profile => inside(profile, file));
  const places = holding.map(profile => placeOf(profile, file));
  if (places.some(({ shared, place }) => !shared && OWN_GROUP_FILE.test(place))) return;
  const task = places.map(({ shared, place }) => (shared ? TASK_FILE : OWN_TASK_FILE).exec(place)?.[1]).find(Boolean);
  if (task) return assertOwnSession(task);
  const folders = await sessionFolders([requested, file]);
  const own = folders.above.filter(({ dir }) => inside(dir, file));
  if (!holding.every(profile => own.some(({ dir }) => isProfileWorkspaceDir(profile, dir)))) refuse();
  if ((await hiddenFrom(folders.hidden)).some(dir => inside(dir, file) && !own.some(folder => folder.visible && inside(dir, folder.dir)))) refuse();
}

class RequesterLostAccess extends Error {}

export function createDeviceMedia(ports: DeviceMediaPorts) {
  const requesters = new AsyncLocalStorage<() => void>();
  function captureRequester() {
    const guest = getDeviceLinkInvokeContext()?.sharedTask;
    if (guest) return () => {
      if (!guest.authorize('attachment.read')) throw new RequesterLostAccess(REFUSED);
    };
    const peer = agentNetMediaDestination();
    if (!peer) return () => {};
    const { remoteControlAccessGeneration, deviceAccessGeneration, isControllerAccessAllowed } = ports.access;
    const control = remoteControlAccessGeneration();
    const device = deviceAccessGeneration(peer);
    return () => {
      if (control !== remoteControlAccessGeneration() || device !== deviceAccessGeneration(peer) || !isControllerAccessAllowed(peer))
        throw new RequesterLostAccess('ACCESS_REVOKED');
    };
  }
  const media = createMediaFetch({
    access: ports.access,
    resolveImage, resolveBlob, assertLocalMediaPath,
    loadVideoCover: async () => null,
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
      const assertRequester = requesters.getStore();
      const assertCurrent = () => {
        options?.assertCurrent?.();
        assertRequester?.();
        ports.assertUploadAllowed();
      };
      assertCurrent();
      return ports.uploadLocalFile(file, { ...options, assertCurrent });
    },
    removeRemote: ports.removeRemote,
  });
  async function fetchFor(assertRequester: () => void, request: unknown) {
    for (;;) {
      try {
        return await requesters.run(assertRequester, () => media.fetchLocalMediaToOss(request));
      } catch (error) {
        if (!(error instanceof RequesterLostAccess)) throw error;
        assertRequester();
      }
    }
  }
  return async (request: unknown) => {
    try {
      const assertRequester = captureRequester();
      const reply = await fetchFor(assertRequester, request);
      if (reply.ossKey) {
        assertRequester();
        ports.assertUploadAllowed();
      }
      return reply;
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') throw new Error('[MEDIA_SOURCE_MISSING] Media source is missing on this Host');
      if (LOCAL_PATH.test(error instanceof Error ? error.message : String(error))) throw new Error('Media could not be read on this Host');
      throw error;
    }
  };
}

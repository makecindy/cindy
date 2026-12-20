import { BrowserWindow, session, webContents, type CustomScheme } from 'electron';
import fs from 'node:fs/promises';
import { createHash } from 'node:crypto';
import * as nodeFs from 'node:fs';
import { Readable } from 'node:stream';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { createLogger } from '../../logger.js';
import { createSecureWebPreferences } from '../../security/secureWebPreferences.js';
import {
  GHOST_SCHEME,
  type GhostAppContextResult,
  type GhostAgentModelsResult,
  type GhostMediaModelsResult,
  type GhostMediaModelType,
  type InstalledGhost,
  ghostLoopbackOrigin,
  ghostPanelLoopbackEmbedAllowed,
} from '../../../shared/ghost.js';
import { getActiveAppSession, type ActiveAppSession } from '../../appSessionState.js';
import { isHostClientMode } from '../../host-client-mode.js';
import { assertEmbeddedPluginPipeOwner } from '../pluginPipeOwnershipCore.js';
import { ownerScopedGhostPartition, ownerScopedGhostPartitionForInstalledGhost } from '../ghostWebviewPartition.js';
import { installedGhostStoragePart } from '../../../shared/pluginIdentity.js';
import { GHOST_BOOT_PATH, GHOST_MAIL_SDK_PATH, ghostBootHtml, ghostFileMime, mediaTypeForLibraryPath, resolveGhostFilePath } from './ghostFiles.js';
import { createGhostPageHandler, GHOST_HTML_CSP } from './ghostPageHandler.js';
export { GHOST_HTML_CSP } from './ghostPageHandler.js';
import { handleGhostKvRequest, readBoundedBodyText } from './ghostKvEndpoint.js';
import { resolveHashRef as resolveBlobHashRef } from '../../cindy-media/blobStore.desktop.js';
import { buildRangedMediaResponse } from '../../cindy-media/rangeResponse.js';
import {
  ghostCanRead as ghostCanReadMedia,
  listGhostGallery as listGhostGalleryFromLedger,
} from '../../cindy-media/ledger.js';
import type { SandboxHandle, SandboxHostAdapter } from './GhostRuntime.js';
import { mobilePageRelayScript, type MobileRelayOperation } from './mobilePageRelay.js';

const log = createLogger('brain-runtime');

const SCHEME = GHOST_SCHEME;

export const cindyGhostSchemePrivilege: CustomScheme = {
  scheme: SCHEME,
  privileges: {
    standard: true,
    secure: true,
    supportFetchAPI: true,
    bypassCSP: false,
    stream: false,
    corsEnabled: false,
  },
};

const ghostWebContentsIds = new Set<number>();

export function isGhostSandboxWebContentsId(id: number): boolean {
  return ghostWebContentsIds.has(id);
}

export function registerGhostWebContents(id: number): void {
  ghostWebContentsIds.add(id);
}

const logicWebContentsToGhost = new Map<number, string>();

export function ghostIdForLogicWebContents(webContentsId: number): string | null {
  return isHostClientMode() ? null : (logicWebContentsToGhost.get(webContentsId) ?? null);
}

export function sendToGhostLogic(ghostId: string, payload: unknown): boolean {
  return sendToGhostLogicSession(ghostId, payload);
}

export function sendToCurrentGhostLogic(ghost: InstalledGhost, payload: unknown): boolean {
  const partition = ownerScopedGhostPartitionForInstalledGhost(ghost, getActiveAppSession());
  return !!partition && sendToGhostLogicSession(installedGhostStoragePart(ghost), payload, session.fromPartition(partition));
}

function sendToGhostLogicSession(ghostId: string, payload: unknown, target?: Electron.Session): boolean {
  for (const [wcId, gid] of logicWebContentsToGhost) {
    if (gid !== ghostId) continue;
    const wc = webContents.fromId(wcId);
    if (wc && !wc.isDestroyed() && (!target || wc.session === target)) {
      wc.send('ghost-pipe:message', payload);
      return true;
    }
  }
  return false;
}

export async function invokeGhostMobileRelay(ghost: InstalledGhost, operation: MobileRelayOperation): Promise<unknown> {
  const ghostId = installedGhostStoragePart(ghost);
  const partition = ownerScopedGhostPartitionForInstalledGhost(ghost, getActiveAppSession());
  if (!partition) throw new Error('PLUGIN_PAGE_UNAVAILABLE');
  const isCurrent = captureGhostProtocolTargetGuard(partition);
  if (!isCurrent()) throw new Error('PLUGIN_PAGE_UNAVAILABLE');
  const ownerSession = session.fromPartition(partition);
  for (const [id, plugin] of logicWebContentsToGhost) {
    if (plugin !== ghostId) continue;
    const wc = webContents.fromId(id);
    if (wc && !wc.isDestroyed() && wc.session === ownerSession) {
      const result = await wc.executeJavaScript(mobilePageRelayScript(operation));
      if (!isCurrent()) throw new Error('PLUGIN_PAGE_UNAVAILABLE');
      return result;
    }
  }
  throw new Error('PLUGIN_PAGE_UNAVAILABLE');
}

export async function fetchGhostMobilePage(ghost: InstalledGhost, pathname: string, method: string, body?: string, offset = 0, expectedRevision?: string) {
  const partition = ownerScopedGhostPartitionForInstalledGhost(ghost, getActiveAppSession());
  if (!partition) throw new Error('PLUGIN_PAGE_UNAVAILABLE');
  ensureGhostProtocolRegistered(ghost);
  const isCurrent = captureGhostProtocolTargetGuard(partition);
  if (!isCurrent()) throw new Error('PLUGIN_PAGE_UNAVAILABLE');
  if (pathname.startsWith('/media/')) {
    const match = /^\/media\/([a-f0-9]{64})(\.[a-z0-9]+)$/.exec(pathname);
    const missing = { status: 404, mime: 'application/octet-stream', base64: '' };
    if (!match || method !== 'GET' || !Number.isSafeInteger(offset) || offset < 0) return missing;
    if (!(await ghostCanReadMedia(match[1], installedGhostStoragePart(ghost)))) return missing;
    let resolved: { absPath: string; mimeType: string };
    try { resolved = resolveBlobHashRef(match[1], match[2]); } catch { return missing; }
    const handle = await fs.open(resolved.absPath, nodeFs.constants.O_RDONLY | nodeFs.constants.O_NOFOLLOW);
    try {
      const stat = await handle.stat();
      if (!stat.isFile() || offset > stat.size) return missing;
      const data = Buffer.alloc(Math.min(49_152, stat.size - offset));
      const { bytesRead } = await handle.read(data, 0, data.length, offset);
      if (bytesRead !== data.length) throw new Error('PLUGIN_MEDIA_CHANGED');
      if (!isCurrent()) throw new Error('PLUGIN_PAGE_UNAVAILABLE');
      return { status: 200, mime: resolved.mimeType, base64: data.toString('base64'), revision: match[1],
        ...(offset + bytesRead < stat.size ? { nextOffset: offset + bytesRead } : {}),
      };
    } finally { await handle.close(); }
  }
  const file = /^\/(?:library|media)\//.test(pathname);
  const response = await session.fromPartition(partition).fetch(`${GHOST_SCHEME}://${ghost.manifest.id}${pathname}`, { method, body,
    ...(file && offset ? { headers: { Range: `bytes=${offset}-` } } : {}),
  });
  const revision = response.headers.get('etag') ?? undefined;
  if (pathname.startsWith('/library/') && offset > 0 && (!expectedRevision || revision !== expectedRevision)) {
    await response.body?.cancel(); throw new Error('PLUGIN_LIBRARY_CHANGED');
  }
  const reader = response.body?.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  if (reader) {
    try {
      for (;;) {
        const part = await reader.read();
        if (part.done) break;
        if (file) {
          const chunk = part.value.subarray(0, 49_152 - total); chunks.push(chunk); total += chunk.length;
          if (total >= 49_152) break;
        } else {
          total += part.value.length;
          if (total > 1_048_576) throw new Error('PLUGIN_RESPONSE_TOO_LARGE');
          chunks.push(part.value);
        }
      }
    } finally { await reader.cancel(); }
  }
  const remaining = Number(response.headers.get('content-length'));
  if (!isCurrent()) throw new Error('PLUGIN_PAGE_UNAVAILABLE');
  return { status: response.status === 206 ? 200 : response.status, mime: response.headers.get('content-type') ?? 'application/json', base64: Buffer.concat(chunks).toString('base64'), ...(revision ? { revision } : {}),
    ...(file && remaining > total ? { nextOffset: offset + total } : {}),
  };
}

export async function fetchGhostSettings(ghost: InstalledGhost, pathname: string, method: string, body: string | undefined, current: () => boolean, confirmConnection?: (label: string, host: string) => Promise<boolean>) {
  const partition = ownerScopedGhostPartitionForInstalledGhost(ghost, getActiveAppSession());
  if (!partition || !current()) throw new Error('PLUGIN_PAGE_UNAVAILABLE');
  ensureGhostProtocolRegistered(ghost);
  const target = captureGhostProtocolTargetGuard(partition);
  const isCurrent = () => current() && target();
  const id = installedGhostStoragePart(ghost), path = new URL(pathname, 'https://plugin.invalid').pathname;
  if (!isCurrent()) throw new Error('PLUGIN_PAGE_UNAVAILABLE');
  const args = { ghostId: id, pathname: path, method, readBodyText: async () => body ?? '', isCurrent, confirmConnection };
  const handler = path === '/secrets' || path.startsWith('/secrets/') ? ghostSecretsHandler
    : path === '/oauth' || path.startsWith('/oauth/') ? ghostOauthHandler
    : path === '/connections' || path.startsWith('/connections/') ? ghostConnectionsHandler
    : path === '/models' ? ghostModelsHandler
    : path === '/harnesses' ? ghostHarnessesHandler : null;
  let result: { status: number; body?: string };
  if (handler) result = await handler(args);
  else if (path === '/kv' && ghostKvStore) result = await handleGhostKvRequest({
    method, readBodyText: args.readBodyText, store: ghostKvStore, ghostId: id, isCurrent,
  });
  else {
    if (method !== 'GET') return { status: 405, mime: 'application/json', base64: '' };
    const response = await fetchGhostMobilePage(ghost, pathname, method);
    if (!isCurrent()) throw new Error('PLUGIN_PAGE_UNAVAILABLE');
    return response;
  }
  if (!isCurrent()) throw new Error('PLUGIN_PAGE_UNAVAILABLE');
  return { status: result.status, mime: 'application/json', base64: Buffer.from(result.body ?? '').toString('base64') };
}

const GHOST_PRELOAD_PATH = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  'ghostPreload.js',
);

let ghostWakeHandler: ((ghostId: string) => Promise<{ state: string }>) | null = null;

export function setGhostWakeHandler(
  handler: (ghostId: string) => Promise<{ state: string }>,
): void {
  ghostWakeHandler = handler;
}

let ghostAppContextProvider: (() => GhostAppContextResult) | null = null;

export function setGhostAppContextProvider(provider: () => GhostAppContextResult): void {
  ghostAppContextProvider = provider;
}

let ghostMediaModelsProvider:
  | ((ghostId: string, type: GhostMediaModelType) => Promise<GhostMediaModelsResult>)
  | null = null;

export function setGhostMediaModelsProvider(
  provider: (ghostId: string, type: GhostMediaModelType) => Promise<GhostMediaModelsResult>,
): void {
  ghostMediaModelsProvider = provider;
}

let ghostAgentModelsProvider: ((ghostId: string, agentDeviceId?: string) => Promise<GhostAgentModelsResult>) | null = null;
let ghostModelPickerProvider: ((id: string, options: unknown, current: () => boolean, signal: AbortSignal) => Promise<import('../../../shared/pluginModelPicker.js').PluginModelPickerResult>) | null = null;
export function setGhostModelPickerProvider(provider: NonNullable<typeof ghostModelPickerProvider>): void {
  ghostModelPickerProvider = provider;
}
let ghostModelPreferencesProvider: import('./ghostPageHandler.js').GhostModelPreferencesProvider | null = null;
export function setGhostModelPreferencesProvider(provider: import('./ghostPageHandler.js').GhostModelPreferencesProvider): void {
  ghostModelPreferencesProvider = provider;
}
export function setGhostAgentModelsProvider(
  provider: (ghostId: string, agentDeviceId?: string) => Promise<GhostAgentModelsResult>,
): void {
  ghostAgentModelsProvider = provider;
}

interface GhostKvProtocolStore {
  read(ghostId: string): Record<string, unknown>;
  write(ghostId: string, value: Record<string, unknown>): void;
  captureTarget(ghostId: string): unknown;
  isTargetCurrent(ghostId: string, expectedTarget: unknown): boolean;
}

let ghostKvStore: GhostKvProtocolStore | null = null;

export function setGhostKvStore(store: GhostKvProtocolStore): void {
  ghostKvStore = store;
}

type GhostSecretsProtocolHandler = (args: {
  ghostId: string;
  method: string;
  pathname: string;
  readBodyText: () => Promise<string>;
  isCurrent: () => boolean;
}) => Promise<{ status: number; body?: string }>;

let ghostSecretsHandler: GhostSecretsProtocolHandler | null = null;
let ghostModelsHandler: GhostSecretsProtocolHandler | null = null;

export function setGhostModelsHandler(handler: GhostSecretsProtocolHandler): void {
  ghostModelsHandler = handler;
}

let ghostHarnessesHandler: GhostSecretsProtocolHandler | null = null;

export function setGhostHarnessesHandler(handler: GhostSecretsProtocolHandler): void {
  ghostHarnessesHandler = handler;
}

let ghostEngineSettingsHandler: GhostSecretsProtocolHandler | null = null;

export function setGhostEngineSettingsHandler(handler: GhostSecretsProtocolHandler): void {
  ghostEngineSettingsHandler = handler;
}

export function setGhostSecretsHandler(handler: GhostSecretsProtocolHandler): void {
  ghostSecretsHandler = handler;
}

type GhostOauthProtocolHandler = (args: {
  ghostId: string;
  method: string;
  pathname: string;
  readBodyText: () => Promise<string>;
  isCurrent: () => boolean;
}) => Promise<{ status: number; body?: string }>;

let ghostOauthHandler: GhostOauthProtocolHandler | null = null;

export function setGhostOauthHandler(handler: GhostOauthProtocolHandler): void {
  ghostOauthHandler = handler;
}

type GhostConnectionsProtocolHandler = (args: {
  ghostId: string;
  method: string;
  pathname: string;
  readBodyText: () => Promise<string>;
  isCurrent: () => boolean;
  confirmConnection?: (label: string, host: string) => Promise<boolean>;
}) => Promise<{ status: number; body?: string }>;

let ghostConnectionsHandler: GhostConnectionsProtocolHandler | null = null;

export function setGhostConnectionsHandler(handler: GhostConnectionsProtocolHandler): void {
  ghostConnectionsHandler = handler;
}

const partitionRegistered = new Set<string>();
const revokedPartitions = new Set<string>();
const partitionGhost = new Map<string, { dir: string; entry: string; storagePart: string }>();
const partitionTargetGuard = new Map<string, () => boolean>();
type GhostProtocolOwnerIdentity = Pick<ActiveAppSession, 'mode' | 'dataOwnerId' | 'generation'>;
const partitionOwner = new Map<string, GhostProtocolOwnerIdentity>();

function ghostProtocolOwnerSnapshot(owner: ActiveAppSession): GhostProtocolOwnerIdentity {
  return { mode: owner.mode, dataOwnerId: owner.dataOwnerId, generation: owner.generation };
}

function isSameGhostProtocolOwner(
  left: GhostProtocolOwnerIdentity,
  right: GhostProtocolOwnerIdentity,
): boolean {
  return left.mode === right.mode && left.dataOwnerId === right.dataOwnerId;
}

function isGhostProtocolOwnerActive(owner: GhostProtocolOwnerIdentity): boolean {
  const current = getActiveAppSession();
  return isSameGhostProtocolOwner(owner, current) && owner.generation === current.generation;
}

export function ensureGhostProtocolRegistered(
  ghost: InstalledGhost,
  owner: ActiveAppSession = getActiveAppSession(),
): void {
  const partition = ownerScopedGhostPartitionForInstalledGhost(ghost, owner);
  if (!partition) throw new Error('ghost protocol requires an active data owner');
  registerGhostProtocol(partition, ghost, ghostProtocolOwnerSnapshot(owner));
}

export function revokeLegacyGhostProtocolPartition(ghostId: string): void {
  const partition = ownerScopedGhostPartition(ghostId, getActiveAppSession());
  if (!partition) return;
  revokedPartitions.add(partition);
  for (const registered of partitionRegistered) {
    if (registered.startsWith(partition + ':receipt:')) revokedPartitions.add(registered);
  }
}

const GHOST_LOOPBACK_FRAME_CSP = "frame-src 'self' http://127.0.0.1:* http://localhost:*";

interface LoopbackEmbedRequestDetails {
  url: string;
  resourceType: string;
  referrer?: string;
  frame?: { url: string; parent?: { url: string } | null } | null;
}

function loopbackEmbedRequestAllowed(details: LoopbackEmbedRequestDetails, selfPrefix: string): boolean {
  const target = ghostLoopbackOrigin(details.url);
  if (!target) return false;
  if (details.resourceType === 'mainFrame') return false;
  const isSubFrame = details.resourceType === 'subFrame';
  let frameUrl: string | undefined;
  try {
    frameUrl = isSubFrame ? details.frame?.parent?.url : details.frame?.url;
  } catch {
    return false;
  }
  const source = frameUrl ?? details.referrer ?? '';
  return (isSubFrame && source.startsWith(selfPrefix)) || ghostLoopbackOrigin(source) === target;
}

function createGhostProtocolTargetGuard(
  ghostId: string,
  partition: string,
  owner: GhostProtocolOwnerIdentity,
): () => boolean {
  const store = ghostKvStore;
  if (!store) return () => false;
  const expectedTarget = store.captureTarget(ghostId);
  return () => expectedTarget !== null && expectedTarget !== undefined &&
    ghostKvStore === store && !revokedPartitions.has(partition) &&
    isGhostProtocolOwnerActive(owner) &&
    store.isTargetCurrent(ghostId, expectedTarget);
}

function captureGhostProtocolTargetGuard(partition: string): () => boolean {
  return partitionTargetGuard.get(partition) ?? (() => false);
}

function registerGhostProtocol(
  partition: string,
  ghost: InstalledGhost,
  owner: GhostProtocolOwnerIdentity,
): void {
  const registeredOwner = partitionOwner.get(partition);
  if (registeredOwner && !isSameGhostProtocolOwner(registeredOwner, owner)) {
    throw new Error('ghost protocol partition already belongs to a different data owner');
  }
  const binding = {
    dir: ghost.dir,
    entry: ghost.manifest.entry,
    storagePart: installedGhostStoragePart(ghost),
  };
  if (partitionRegistered.has(partition)) {
    const registered = partitionGhost.get(partition);
    if (!registered || registered.dir !== binding.dir || registered.entry !== binding.entry || registered.storagePart !== binding.storagePart) {
      revokedPartitions.add(partition);
    }
    return;
  }
  const isRegistrationCurrent = createGhostProtocolTargetGuard(binding.storagePart, partition, owner);
  const ses = session.fromPartition(partition);
  const ghostId = ghost.manifest.id;
  ses.setPermissionRequestHandler((_webContents, _permission, callback) => callback(false));
  ses.setPermissionCheckHandler(() => false);
  ses.on('will-download', (event) => event.preventDefault());
  const selfPrefix = `${SCHEME}://${ghostId}/`;
  const loopbackEmbed = ghostPanelLoopbackEmbedAllowed(ghost.manifest);
  const htmlCsp = loopbackEmbed ? `${GHOST_HTML_CSP}; ${GHOST_LOOPBACK_FRAME_CSP}` : GHOST_HTML_CSP;
  ses.webRequest.onBeforeRequest((details, callback) => {
    let allowed = details.url.startsWith(selfPrefix);
    if (!allowed && isGhostProtocolOwnerActive(owner) && details.resourceType === 'image') {
      try {
        allowed = new URL(details.url).protocol === 'https:';
      } catch {
        allowed = false;
      }
    }
    if (!allowed && loopbackEmbed && isGhostProtocolOwnerActive(owner)) {
      allowed = loopbackEmbedRequestAllowed(details, selfPrefix);
    }
    callback({ cancel: !allowed });
  });
  const handleRequest = createGhostPageHandler({
    ghost, isCurrent: isRegistrationCurrent, log,
    get ghostKvStore() { return ghostKvStore; },
    get ghostWakeHandler() { return ghostWakeHandler; },
    get ghostAppContextProvider() { return ghostAppContextProvider; },
    get ghostModelPickerProvider() { return ghostModelPickerProvider; },
    get ghostAgentModelsProvider() { return ghostAgentModelsProvider; },
    get ghostModelPreferencesProvider() { return ghostModelPreferencesProvider; },
    get ghostMediaModelsProvider() { return ghostMediaModelsProvider; },
    get ghostModelsHandler() { return ghostModelsHandler; },
    get ghostHarnessesHandler() { return ghostHarnessesHandler; },
    get ghostEngineSettingsHandler() { return ghostEngineSettingsHandler; },
    get ghostSecretsHandler() { return ghostSecretsHandler; },
    get ghostOauthHandler() { return ghostOauthHandler; },
    get ghostConnectionsHandler() { return ghostConnectionsHandler; },
    serveGhostMedia, serveGhostLibraryFile,
    serveGhostGallery: (id, origin) => serveGhostGallery(id, new URL(origin).host),
  });
  ses.protocol.handle(SCHEME, async (request) => {
    const response = await handleRequest(request);
    if (isRegistrationCurrent()) return response;
    void response.body?.cancel().catch(() => undefined);
    return new Response(null, { status: 403, headers: { 'Cache-Control': 'no-store' } });
  });
  partitionOwner.set(partition, owner);
  partitionGhost.set(partition, binding);
  partitionTargetGuard.set(partition, isRegistrationCurrent);
  partitionRegistered.add(partition);
}

async function serveGhostMedia(
  ghostId: string,
  fileRef: string,
  rangeHeader: string | null,
): Promise<Response> {
  const dotIdx = fileRef.lastIndexOf('.');
  if (dotIdx <= 0) return new Response(null, { status: 404 });
  const hash = fileRef.slice(0, dotIdx);
  const ext = fileRef.slice(dotIdx).toLowerCase();
  let resolved: { absPath: string; mimeType: string };
  try {
    resolved = resolveBlobHashRef(hash, ext);
  } catch {
    return new Response(null, { status: 404 });
  }
  if (!(await ghostCanReadMedia(hash, ghostId))) return new Response(null, { status: 404 });
  try {
    const data = await fs.readFile(resolved.absPath);
    return buildRangedMediaResponse({
      buffer: data,
      mimeType: resolved.mimeType,
      rangeHeader,
      cacheControl: 'public, max-age=31536000, immutable',
    });
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT' || code === 'EISDIR') return new Response(null, { status: 404 });
    log.error('ghost media serve error', { error: err instanceof Error ? err.message : String(err) });
    return new Response(null, { status: 500 });
  }
}

export type GhostLibraryFileResolver = (ghostId: string, relPath: string) => Promise<string | null>;
let ghostLibraryFileResolver: GhostLibraryFileResolver | null = null;
export function setGhostLibraryFileResolver(resolver: GhostLibraryFileResolver | null): void {
  ghostLibraryFileResolver = resolver;
}

async function serveGhostLibraryFile(ghostId: string, relPath: string, rangeHeader: string | null): Promise<Response> {
  if (!ghostLibraryFileResolver) return new Response(null, { status: 404 });
  const absPath = await ghostLibraryFileResolver(ghostId, relPath);
  if (!absPath) return new Response(null, { status: 404 });
  const mimeType = mediaTypeForLibraryPath(relPath);
  const headers: Record<string, string> = {
    'Content-Type': mimeType,
    'Cache-Control': 'no-cache',
    'Accept-Ranges': 'bytes',
  };
  try {
    const st = await fs.stat(absPath);
    if (!st.isFile()) return new Response(null, { status: 404 });
    const total = st.size;
    headers.ETag = `"${createHash('sha256').update(JSON.stringify([st.dev, st.ino, st.size, st.mtimeMs, st.ctimeMs])).digest('hex')}"`;
    if (rangeHeader !== null && rangeHeader !== undefined && rangeHeader !== '') {
      const match = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader.trim());
      if (match && (match[1] !== '' || match[2] !== '')) {
        let start = match[1] === '' ? 0 : Number(match[1]);
        let end = match[2] === '' ? total - 1 : Number(match[2]);
        if (match[1] === '' && match[2] !== '') {
          start = Math.max(0, total - Number(match[2]));
          end = total - 1;
        }
        if (start > end || end >= total) {
          return new Response(null, { status: 416, headers: { 'Content-Range': `bytes */${total}` } });
        }
        end = Math.min(end, total - 1);
        const stream = nodeFs.createReadStream(absPath, { start, end });
        return new Response(Readable.toWeb(stream) as ReadableStream, {
          status: 206,
          headers: {
            ...headers,
            'Content-Range': `bytes ${start}-${end}/${total}`,
            'Content-Length': String(end - start + 1),
          },
        });
      }
    }
    const stream = nodeFs.createReadStream(absPath);
    return new Response(Readable.toWeb(stream) as ReadableStream, {
      status: 200,
      headers: { ...headers, 'Content-Length': String(total) },
    });
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT' || code === 'EISDIR') return new Response(null, { status: 404 });
    log.error('ghost library serve error', { ghostId, error: err instanceof Error ? err.message : String(err) });
    return new Response(null, { status: 500 });
  }
}

async function serveGhostGallery(storagePart: string, protocolHost: string): Promise<Response> {
  let items: Awaited<ReturnType<typeof listGhostGalleryFromLedger>> = [];
  try {
    items = await listGhostGalleryFromLedger(storagePart);
  } catch (err) {
    log.warn('ghost gallery list unavailable', { ghostId: storagePart, error: err instanceof Error ? err.message : String(err) });
  }
  const payload = items.map((it) => ({
    src: `${SCHEME}://${protocolHost}/media/${it.hash}${it.ext}`,
    caption: it.label ?? '',
  }));
  return new Response(JSON.stringify(payload), {
    status: 200,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-cache' },
  });
}

class ElectronSandboxHandle implements SandboxHandle {
  private win: BrowserWindow | null;
  private readonly logicWebContentsId: number;
  private goneCb: ((details: { reason: string }) => void) | null = null;
  private destroyed = false;

  constructor(private readonly ghost: InstalledGhost) {
    const activeOwner = getActiveAppSession();
    const partition = ownerScopedGhostPartitionForInstalledGhost(ghost, activeOwner);
    if (!partition) throw new Error('ghost sandbox requires an active data owner');
    registerGhostProtocol(partition, ghost, ghostProtocolOwnerSnapshot(activeOwner));
    this.win = new BrowserWindow({
      show: false,
      paintWhenInitiallyHidden: false,
      width: 480,
      height: 320,
      webPreferences: createSecureWebPreferences({
        partition,
        preload: GHOST_PRELOAD_PATH,
        devTools: !ghostSandboxDevToolsDisabled,
      }),
    });
    this.logicWebContentsId = this.win.webContents.id;
    ghostWebContentsIds.add(this.logicWebContentsId);
    logicWebContentsToGhost.set(this.logicWebContentsId, installedGhostStoragePart(ghost));
    this.win.webContents.on('render-process-gone', (_event, details) => {
      if (this.destroyed) return;
      setImmediate(() => {
        if (this.destroyed) return;
        this.goneCb?.({ reason: details.reason });
      });
    });
  }

  async load(): Promise<void> {
    if (!this.win) throw new Error('sandbox already destroyed');
    await this.win.loadURL(`${SCHEME}://${this.ghost.manifest.id}${GHOST_BOOT_PATH}`);
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    const win = this.win;
    this.win = null;
    ghostWebContentsIds.delete(this.logicWebContentsId);
    logicWebContentsToGhost.delete(this.logicWebContentsId);
    if (win && !win.isDestroyed()) win.destroy();
  }

  crashForTest(): void {
    if (!this.win || this.win.isDestroyed()) return;
    this.win.webContents.forcefullyCrashRenderer();
  }

  onGone(cb: (details: { reason: string }) => void): void {
    this.goneCb = cb;
  }
}

let ghostSandboxDevToolsDisabled = false;
export function setGhostSandboxDevToolsDisabled(disabled: boolean): void {
  ghostSandboxDevToolsDisabled = disabled;
}

export const electronSandboxAdapter: SandboxHostAdapter = {
  create(ghost: InstalledGhost): SandboxHandle {
    assertEmbeddedPluginPipeOwner(isHostClientMode());
    log.info('spawn ghost sandbox', { id: ghost.manifest.id });
    return new ElectronSandboxHandle(ghost);
  },
};

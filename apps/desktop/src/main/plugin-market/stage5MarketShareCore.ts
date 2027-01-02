import type { FileHandle } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { isLocalPluginSnapshotId, parseLocalPluginShareCheck, parseLocalPluginShareSnapshot, parseLocalPluginShareUpload,
  type LocalPluginShareSnapshot, type PluginObjectUrlOptions } from '@cindy/plugin-protocol';
import { ghostInstallApprovalToken, isGhostInstallApprovalToken, type InstalledGhost } from '../../shared/ghost.js';
import { findInstalledGhostByInstanceId, LOCAL_PLUGIN_NAMESPACE } from '../../shared/pluginIdentity.js';
import type { LocalPluginShareBinding, SharePreparation, ShareOptions } from '../../shared/share.js';
import { inspectInstalledGhostPackageContent, snapshotInstalledGhostPackage } from '../cindy-brain/exportGhostPackage.js';
import type { GhostManager } from '../cindy-brain/GhostManager.js';
import { groupPluginSharePath, publicGroupPlugin } from '@cindy/maker-shared/botGroupChat';
import { isValidPluginResourceId, parsePublicPluginPresentation } from '@cindy/plugin-protocol';
import { buildDeepLink } from '../../shared/deepLinkSchemes.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import { isIpcError } from '../../shared/ipc-errors.js';
import type { ShareContent } from '../../shared/share.js';
import { ServerApiError, type ApiFetchOptions } from '../serverApiClient.js';
import { marketOperation, marketRequestOptions, refreshMarketCredential } from './stage5MarketCatalogCore.js';
import fs from 'node:fs';
import path from 'node:path';
import { readBoundedFileNoFollowWithStat } from '../utils/readBoundedFile.js';

export function marketPackageReads(root: string, check: () => void) {
  const directoryIds = new Map<string, { dev: bigint; ino: bigint }>();
  check();
  const source = path.resolve(root);
  const base = fs.realpathSync.native(source);
  function physicalPath(target: string) {
    const relative = path.relative(source, target);
    if (relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) {
      throw new Error('Outside plugin directory');
    }
    return path.join(base, relative);
  }
  function directory(target: string) {
    check();
    const absolute = physicalPath(target);
    if (fs.realpathSync.native(source) !== base) throw new Error('Plugin directory changed');
    let current = path.parse(absolute).root;
    for (const part of absolute.slice(current.length).split(path.sep).filter(Boolean)) {
      current = path.join(current, part);
      const stat = fs.lstatSync(current, { bigint: true });
      const pinned = directoryIds.get(current);
      if (!stat.isDirectory() || (pinned && (pinned.dev !== stat.dev || pinned.ino !== stat.ino))) {
        throw new Error('Plugin directory changed');
      }
      directoryIds.set(current, stat);
    }
  }
  function file(target: string) {
    directory(path.dirname(target));
    const stat = fs.lstatSync(physicalPath(target), { bigint: true });
    if (!stat.isFile() || stat.nlink !== 1n) throw new Error('Invalid plugin file');
    return stat;
  }
  directory(source);
  return {
    directory, file,
    async read(target: string, limit: number) {
      const parent = path.dirname(target);
      const initial = file(target);
      if (initial.size > BigInt(limit)) throw new Error('Invalid plugin file');
      const data = await readBoundedFileNoFollowWithStat(physicalPath(target), limit, {
        containWithin: base, nonBlocking: true, rejectHardLinks: true, verifyContentStability: true,
        async attestOpenFile(fd) {
          directory(parent);
          const opened = fs.fstatSync(fd, { bigint: true });
          return opened.dev === initial.dev && opened.ino === initial.ino && opened.ctimeNs === initial.ctimeNs;
        },
      });
      directory(parent);
      const after = file(target);
      if (!data || after.ino !== initial.ino || after.dev !== initial.dev || after.ctimeNs !== initial.ctimeNs) {
        throw new Error('Plugin file changed');
      }
      return data;
    },
  };
}

export interface MarketSharePorts {
  serverError: typeof ServerApiError;
  session(): { ownerGeneration: number; user?: { id: string } | null; mode: string; isAuthenticated: boolean };
  realm(): string;
  baseUrl(): string;
  region: 'cn' | 'global';
  token(): string | null;
  refresh(): Promise<boolean>;
  request<T>(path: string, options: ApiFetchOptions): Promise<T>;
  allowClipboard(url: string): void;
}

async function readShareRecord(
  ports: Pick<MarketSharePorts, 'baseUrl' | 'request'>,
  url: string,
  timeoutMs: number,
): Promise<unknown | null> {
  const baseUrl = ports.baseUrl();
  const sharePath = groupPluginSharePath(url, baseUrl);
  if (!sharePath) return null;
  const check = marketOperation()?.check ?? (() => {});
  const value = await ports.request<unknown>(sharePath, {
    baseUrl, token: null, redirect: 'error', timeoutMs, cache: 'no-store',
    beforeHop: check, beforeDispatch: check,
    skipAutoRefresh: true, skipSessionInvalidation: true, redactErrorDetails: true, logLabel: '/api/shares/:id',
  });
  check();
  return value;
}

function localPluginShareSnapshotId(value: unknown, url: string): string | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const row = value as Record<string, unknown>;
  if (row.schemaVersion !== 1 || row.kind !== 'local-plugin' || row.url !== url) return null;
  try {
    const snapshot = parseLocalPluginShareSnapshot(row.snapshot);
    return isLocalPluginSnapshotId(snapshot.snapshotId) ? snapshot.snapshotId : null;
  } catch {
    return null;
  }
}

export async function readMarketSharePreview(ports: Pick<MarketSharePorts, 'baseUrl' | 'request'>, url: string) {
  const value = await readShareRecord(ports, url, 8000);
  if (value === null) return null;
  const plugin = publicGroupPlugin(value, url, parsePublicPluginPresentation);
  if (!plugin) return null;
  const { pluginId, name, description, icon } = plugin;
  return { pluginId, name, description, ...(icon !== undefined ? { icon } : {}) };
}

export async function resolvePluginShareDeepLink(
  ports: Pick<MarketSharePorts, 'baseUrl' | 'request'>,
  url: string,
): Promise<string | null> {
  const value = await readShareRecord(ports, url, 5000);
  if (value === null) return null;
  const plugin = publicGroupPlugin(value, url, parsePublicPluginPresentation);
  if (plugin && isValidPluginResourceId(plugin.pluginId)) {
    return buildDeepLink(`plugin/${plugin.pluginId}`);
  }
  const snapshotId = localPluginShareSnapshotId(value, url);
  if (snapshotId) {
    return buildDeepLink(`plugin-share/${snapshotId}`);
  }
  return null;
}

export async function prepareMarketShare(
  ports: MarketSharePorts,
  pluginId: unknown,
  options: unknown = undefined,
): Promise<ShareContent> {
  if (!isValidPluginResourceId(pluginId))
    throwIpcError('INVALID_PARAMS', 'Invalid public plugin reference');
  if (
    options !== undefined &&
    (!options ||
      typeof options !== 'object' ||
      Array.isArray(options) ||
      typeof (options as Record<string, unknown>).includeAttribution !== 'boolean' ||
      Object.keys(options).some((key) => key !== 'includeAttribution'))
  ) {
    throwIpcError('INVALID_PARAMS', 'Invalid share options');
  }
  const includeAttribution =
    (options as { includeAttribution?: boolean } | undefined)?.includeAttribution === true;
  const session = ports.session();
  const realm = ports.realm();
  const original = marketOperation();
  const isCurrent = (delivery = false) => {
    if (delivery && original?.reply) original.reply();
    else original?.check();
    const current = ports.session();
    return (
      current.ownerGeneration === session.ownerGeneration &&
      current.user?.id === session.user?.id &&
      ports.realm() === realm &&
      ports.baseUrl() === baseUrl && current.mode === session.mode
    );
  };
  const baseUrl = ports.baseUrl();
  if (!baseUrl) throwIpcError('SHARE_NOT_CONFIGURED', 'Sharing is not configured');
  const region = ports.region;
  try {
    const signed = includeAttribution && session.isAuthenticated && !!session.user;
    const request = (token: string | null) => {
      if (!isCurrent() || (signed && !token)) throw new Error('Share owner unavailable');
      const check = () => { if (!isCurrent()) throw new Error('Share owner changed'); };
      return ports.request<unknown>('/api/shares', {
        baseUrl, beforeHop: check, beforeDispatch: check,
        method: 'POST',
        body: { kind: 'plugin', reference: pluginId, includeAttribution: signed,
          region, lang: region === 'cn' ? 'zh-CN' : 'en', ...(signed ? { authRealm: realm } : {}) },
        token,
        skipAutoRefresh: true,
        skipSessionInvalidation: true,
        timeoutMs: 20000,
        cache: 'no-store',
        redactErrorDetails: true,
        allowedRedactedErrorCodes: ['TOKEN_EXPIRED'],
        logLabel: '/api/shares',
      });
    };
    let raw: unknown;
    try {
      raw = await request(signed ? ports.token() : null);
    } catch (error) {
      if (!signed || !isCurrent() || !(error instanceof ports.serverError) ||
        error.statusCode !== 401 || error.code !== 'TOKEN_EXPIRED') throw error;
      if (!(await refreshMarketCredential(() => { if (!isCurrent()) throw error; }, ports.refresh)) || !isCurrent())
        throwIpcError('ACCOUNT_REAUTH_REQUIRED', 'Sign in again to share');
      raw = await request(ports.token());
    }
    if (!raw || typeof raw !== 'object') throw new Error('Invalid share response');
    const row = raw as Record<string, unknown>;
    if (row.schemaVersion !== 1 || row.kind !== 'plugin')
      throw new Error('Unsupported share response');
    const plugin = parsePublicPluginPresentation(row.plugin);
    if (original?.reply && plugin.pluginId !== pluginId) {
      const current = parsePublicPluginPresentation(await ports.request('/api/public/plugins/' + pluginId, {
        ...marketRequestOptions(), baseUrl: original.original.serverRoot, token: null, redirect: 'error',
        timeoutMs: 8000, cache: 'no-store', redactErrorDetails: true, logLabel: '/api/public/plugins/:id',
      }));
      if (current.pluginId !== plugin.pluginId) throw new Error('Share target changed');
    }
    if (typeof row.shareId !== 'string' || !/^[A-Za-z0-9_-]{32}$/.test(row.shareId) || row.includeAttribution !== signed)
      throw new Error('Invalid share binding');
    const url = `${baseUrl}/s/${row.shareId}`;
    if (
      row.url !== url ||
      typeof row.imageSvg !== 'string' ||
      row.imageSvg.length > 1024 * 1024 ||
      !row.imageSvg.startsWith('<svg ')
    )
      throw new Error('Invalid share material');
    let attribution: ShareContent['attribution'];
    if (signed && row.attribution && typeof row.attribution === 'object') {
      const name = (row.attribution as Record<string, unknown>).displayName;
      if (typeof name === 'string' && name.trim() && name.length <= 256)
        attribution = { displayName: name.trim() };
    }
    if (!isCurrent(true)) throw new Error('Share owner changed');
    ports.allowClipboard(url);
    return {
      title: plugin.name,
      url,
      imageSvg: row.imageSvg,
      ...(attribution ? { attribution } : {}),
    };
  } catch (error) {
    if (original) (original.reply ?? original.check)();
    if (isIpcError(error)) throw error;
    if (error instanceof ports.serverError && error.statusCode === 404) {
      throwIpcError('SHARE_UNAVAILABLE', 'Public plugin is unavailable');
    }
    throwIpcError('SHARE_READ_FAILED', 'Could not prepare sharing material');
  }
}

const TTL_MS = 30 * 60_000;
class LocalShareContentChangedError extends Error {}

interface LocalShareAccess {
  owner: string;
  realm: string;
  shareBaseUrl: string;
  assertCurrent(): void;
  request(service: 'plugin' | 'share', route: string, method?: string, body?: unknown): Promise<unknown>;
}
export interface LocalMarketSharePorts {
  access(check?: () => void): LocalShareAccess;
  list(): InstalledGhost[];
  tempRoot(): string;
  inspect: GhostManager['inspect'];
  region(): 'cn' | 'global';
  objectUrls(): PluginObjectUrlOptions | undefined;
  allowClipboard(url: string): void;
  put(handle: FileHandle, upload: ReturnType<typeof parseLocalPluginShareUpload>, bytes: number, check: () => void): Promise<void>;
}

function packageInput(ghost: InstalledGhost, check: () => void) {
  let reads: ReturnType<typeof marketPackageReads> | undefined;
  return { listInstalled: () => [ghost], get reads() { return reads ??= marketPackageReads(ghost.dir, check); } };
}

export function createLocalMarketSharing(ports: LocalMarketSharePorts) {
  function localInstallation(instanceId: string) {
    const ghost = findInstalledGhostByInstanceId(ports.list(), instanceId);
    if (!ghost) throwIpcError('NOT_FOUND', 'Local plugin not found');
    if (ghost.builtin || ghost.namespaceState !== 'confirmed' ||
        (ghost.namespace !== null && ghost.namespace !== LOCAL_PLUGIN_NAMESPACE) || ghost.approval.state !== 'approved' || ghost.publishingSource?.kind !== 'local')
      throwIpcError('PERMISSION_DENIED', 'Only a verified local plugin can use local sharing');
    return ghost;
  }

  interface Bundle { directory: string; directoryId: fs.BigIntStats; fileId: fs.BigIntStats; filePath: string; sha256: string; sizeBytes: number; ghostId: string; version: string }
  function clickedInstallation(instanceId: string, expected: LocalPluginShareBinding) {
    const ghost = localInstallation(instanceId);
    if (ghostInstallApprovalToken(ghost.approval) !== expected.approvalToken || ghost.manifest.version !== expected.version)
      throw new LocalShareContentChangedError();
    return ghost;
  }
  function sameIdentity(a: fs.BigIntStats, b: fs.BigIntStats) {
    return a.dev === b.dev && a.ino === b.ino;
  }
  function removeOwnedPackage(directory: string, directoryId: fs.BigIntStats, filePath: string, fileId?: fs.BigIntStats) {
    const currentDirectory = () => fs.lstatSync(directory, { bigint: true, throwIfNoEntry: false });
    try {
      const parent = currentDirectory();
      if (!parent?.isDirectory() || !sameIdentity(parent, directoryId)) return;
      const file = fs.lstatSync(filePath, { bigint: true, throwIfNoEntry: false });
      if (file) {
        if (!fileId || !file.isFile() || file.nlink !== 1n || !sameIdentity(file, fileId)) return;
        fs.unlinkSync(filePath);
      }
      const current = currentDirectory();
      if (current?.isDirectory() && sameIdentity(current, directoryId)) fs.rmdirSync(directory);
    } catch { return; }
  }
  async function freezePackage(instanceId: string, expected: LocalPluginShareBinding, contentSha256: string, assertCurrent: () => void): Promise<Bundle> {
    assertCurrent();
    const ghost = clickedInstallation(instanceId, expected);
    const approval = ghostInstallApprovalToken(ghost.approval);
    const snapshot = await snapshotInstalledGhostPackage(instanceId, packageInput(ghost, assertCurrent));
    assertCurrent();
    if (snapshot.status !== 'prepared') throwIpcError('PRECONDITION_FAILED', 'Local plugin could not be packaged');
    if (snapshot.shareContentSha256 !== contentSha256) throw new LocalShareContentChangedError();
    const directory = fs.mkdtempSync(path.join(ports.tempRoot(), 'cindy-local-share-'));
    const directoryId = fs.lstatSync(directory, { bigint: true });
    const filePath = path.join(directory, 'plugin.cindy');
    let fileId: fs.BigIntStats | undefined;
    try {
      assertCurrent();
      const writer = await fs.promises.open(filePath, 'wx', 0o600);
      try {
        fileId = fs.fstatSync(writer.fd, { bigint: true });
        assertCurrent();
        await writer.writeFile(snapshot.bytes);
        fileId = await writer.stat({ bigint: true });
      } finally { await writer.close(); }
      assertCurrent();
      const inspected = await ports.inspect(filePath, 'stored-release');
      assertCurrent();
      const current = localInstallation(instanceId);
      const sha256 = createHash('sha256').update(snapshot.bytes).digest('hex');
      if (current.dir !== ghost.dir || ghostInstallApprovalToken(current.approval) !== approval)
        throw new LocalShareContentChangedError();
      if ('rejection' in inspected ||
          inspected.packageSha256 !== sha256 || inspected.canonicalManifest.id !== ghost.manifest.id ||
          inspected.canonicalManifest.version !== ghost.manifest.version)
        throwIpcError('PRECONDITION_FAILED', 'Local plugin changed while packaging');
      return { directory, directoryId, fileId, filePath, sha256, sizeBytes: snapshot.bytes.length, ghostId: ghost.manifest.id, version: ghost.manifest.version };
    } catch (error) {
      removeOwnedPackage(directory, directoryId, filePath, fileId);
      throw error;
    }
  }

  interface Operation {
    caller: number; id: string; instanceId: string; access: LocalShareAccess;
    expected: LocalPluginShareBinding;
    invalidated?: boolean;
    content?: { sha256: string; ghostId: string };
    checked?: boolean; checking?: Promise<LocalPluginShareSnapshot | undefined>;
    bundle?: Bundle; preparing?: Promise<Bundle>; uploading?: Promise<LocalPluginShareSnapshot>;
    snapshot?: LocalPluginShareSnapshot; timer: ReturnType<typeof setTimeout>;
  }
  const operations = new Map<string, Operation>();
  const keyFor = (caller: number, id: string) => JSON.stringify([caller, marketOperation()?.original.document ?? null, id]);

  function cleanup(operation: Operation) {
    const bundle = operation.bundle;
    operation.bundle = undefined;
    operation.preparing = undefined;
    if (bundle) removeOwnedPackage(bundle.directory, bundle.directoryId, bundle.filePath, bundle.fileId);
  }
  async function releaseLocalPluginShare(caller: number, id: string): Promise<void> {
    const key = keyFor(caller, id);
    return release(key);
  }
  async function release(key: string) {
    const operation = operations.get(key);
    if (!operation) return;
    operations.delete(key); clearTimeout(operation.timer);
    await operation.checking?.catch(() => undefined);
    await operation.uploading?.catch(() => undefined);
    await operation.preparing?.catch(() => undefined);
    cleanup(operation);
  }
  async function releaseLocalPluginSharesForCaller(caller: number): Promise<void> {
    await Promise.all([...operations].filter(([, op]) => op.caller === caller).map(([key]) => release(key)));
  }

  function bindOperationSnapshot(snapshot: LocalPluginShareSnapshot, operation: Operation, id?: string) {
    if (snapshot.contentSha256 !== operation.content?.sha256 || snapshot.ghostId !== operation.content?.ghostId ||
        snapshot.version !== operation.expected.version || (id && snapshot.snapshotId !== id))
      throwIpcError('PRECONDITION_FAILED', 'Local share does not match the checked content');
    if (operation.snapshot && (snapshot.sha256 !== operation.snapshot.sha256 || snapshot.sizeBytes !== operation.snapshot.sizeBytes))
      throwIpcError('PRECONDITION_FAILED', 'Local share does not match the selected package');
    return snapshot;
  }

  async function checkContent(operation: Operation): Promise<LocalPluginShareSnapshot | undefined> {
    operation.access.assertCurrent();
    const ghost = clickedInstallation(operation.instanceId, operation.expected);
    const content = await inspectInstalledGhostPackageContent(operation.instanceId, packageInput(ghost, operation.access.assertCurrent));
    operation.access.assertCurrent();
    if (content.status !== 'prepared' || clickedInstallation(operation.instanceId, operation.expected).dir !== ghost.dir)
      throwIpcError('PRECONDITION_FAILED', 'Local plugin changed while checking');
    if (operation.content && operation.content.sha256 !== content.contentSha256) throw new LocalShareContentChangedError();
    operation.content = { sha256: content.contentSha256, ghostId: ghost.manifest.id };
    const checked = parseLocalPluginShareCheck(await operation.access.request('plugin', '/api/local-plugin-shares/check', 'POST', {
      operationId: operation.id, contentSha256: content.contentSha256,
    }));
    if (checked.contentSha256 !== content.contentSha256)
      throwIpcError('PRECONDITION_FAILED', 'Local share content identity changed');
    return checked.status === 'ready' ? bindOperationSnapshot(checked.snapshot, operation) : undefined;
  }

  async function upload(operation: Operation): Promise<LocalPluginShareSnapshot> {
    if (!operation.preparing) operation.preparing = freezePackage(operation.instanceId, operation.expected, operation.content!.sha256, operation.access.assertCurrent)
      .then(bundle => { operation.bundle = bundle; return bundle; });
    const bundle = await operation.preparing;
    operation.access.assertCurrent();
    const request = operation.access.request;
    const options = ports.objectUrls();
    const prepared = parseLocalPluginShareUpload(await request('plugin', '/api/local-plugin-shares/uploads', 'POST', {
      operationId: operation.id, sha256: bundle.sha256, sizeBytes: bundle.sizeBytes, contentSha256: operation.content!.sha256,
    }), options);
    if (prepared.status === 'ready') return bindOperationSnapshot(prepared.snapshot!, operation);
    if (prepared.status === 'uploading') {
      if (!prepared.putUrl || !prepared.headers || new Date(prepared.expiresAt).getTime() <= Date.now())
        throwIpcError('PRECONDITION_FAILED', 'Local share upload expired');
      const pathId = fs.lstatSync(bundle.filePath, { bigint: true });
      if (!pathId.isFile() || !sameIdentity(pathId, bundle.fileId)) throw new LocalShareContentChangedError();
      const handle = await fs.promises.open(bundle.filePath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
      try {
        operation.access.assertCurrent();
        const verify = () => {
          operation.access.assertCurrent();
          const stat = fs.fstatSync(handle.fd, { bigint: true });
          if (!stat.isFile() || stat.nlink !== 1n || stat.size !== BigInt(bundle.sizeBytes) ||
              !sameIdentity(stat, bundle.fileId) || stat.ctimeNs !== bundle.fileId.ctimeNs) throw new LocalShareContentChangedError();
        };
        verify();
        const hash = createHash('sha256');
        const block = Buffer.allocUnsafe(Math.min(bundle.sizeBytes, 65536));
        for (let offset = 0; offset < bundle.sizeBytes;) {
          const { bytesRead } = await handle.read(block, 0, Math.min(block.length, bundle.sizeBytes - offset), offset);
          verify();
          if (!bytesRead) throw new LocalShareContentChangedError();
          hash.update(block.subarray(0, bytesRead));
          offset += bytesRead;
        }
        if (hash.digest('hex') !== bundle.sha256) throw new LocalShareContentChangedError();
        await ports.put(handle, prepared, bundle.sizeBytes, verify);
      } finally { await handle.close(); }
    } else if (prepared.status !== 'validating') throwIpcError('PRECONDITION_FAILED', 'Local share upload is unavailable');
    operation.access.assertCurrent();
    let progress = parseLocalPluginShareUpload(await request('plugin', `/api/local-plugin-shares/uploads/${prepared.snapshotId}/commit`, 'POST'));
    for (let attempt = 0; progress.status === 'validating' && attempt < 30; attempt++) {
      await delay(1000);
      operation.access.assertCurrent();
      progress = parseLocalPluginShareUpload(await request('plugin', `/api/local-plugin-shares/uploads/${prepared.snapshotId}`));
    }
    if (progress.status !== 'ready' || progress.snapshotId !== prepared.snapshotId)
      throwIpcError('PRECONDITION_FAILED', 'Local share has not completed');
    return bindOperationSnapshot(progress.snapshot!, operation, prepared.snapshotId);
  }

  async function prepareLocalPluginShare(caller: number, instanceId: string, id: string, options: ShareOptions, expected: LocalPluginShareBinding, uploadConfirmed: boolean): Promise<SharePreparation> {
    if (!Number.isSafeInteger(caller) || caller <= 0 || typeof instanceId !== 'string' || instanceId.length > 256 ||
        typeof id !== 'string' || !/^[A-Za-z0-9_-]{16,128}$/.test(id) || !options || typeof options !== 'object' ||
        Array.isArray(options) || typeof options.includeAttribution !== 'boolean' || Object.keys(options).some(key => key !== 'includeAttribution') ||
        !expected || typeof expected !== 'object' || Array.isArray(expected) || typeof expected.version !== 'string' ||
        expected.version.length === 0 || expected.version.length > 128 || !isGhostInstallApprovalToken(expected.approvalToken) ||
        Object.keys(expected).some(key => !['version', 'approvalToken'].includes(key)) || typeof uploadConfirmed !== 'boolean')
      throwIpcError('INVALID_PARAMS', 'Invalid local share request');
    const key = keyFor(caller, id);
    let operation = operations.get(key);
    const original = marketOperation();
    const checkSelection = () => {
      if (operations.get(key) !== operation) throwIpcError('PRECONDITION_FAILED', 'Local share expired');
      clickedInstallation(instanceId, expected);
    };
    const admission = original?.reply ? () => marketOperation()!.check() : original?.check;
    const access = ports.access(() => { admission?.(); checkSelection(); });
    const checkResult = () => {
      if (!original?.reply) return operation!.access.assertCurrent();
      original.reply();
      checkSelection();
    };
    if (!access.shareBaseUrl) throwIpcError('SHARE_NOT_CONFIGURED', 'Local plugin sharing is not configured');
    if (operation && (operation.access.owner !== access.owner || operation.instanceId !== instanceId))
      throwIpcError('OWNER_CHANGED', 'Local share belongs to another owner or instance');
    if (!operation) {
      if (uploadConfirmed)
        throwIpcError('PRECONDITION_FAILED', 'Local share confirmation expired; reopen sharing to check it again');
      if ([...operations.values()].filter(value => value.caller === caller).length >= 8)
        throwIpcError('PRECONDITION_FAILED', 'Too many local share operations');
      const timer = setTimeout(() => { if (operations.get(key) === operation) void release(key); }, TTL_MS);
      timer.unref();
      operation = { caller, id, instanceId, access, expected: { ...expected }, timer };
      operations.set(key, operation);
    }
    try {
      if (operation.invalidated || operation.expected.version !== expected.version || operation.expected.approvalToken !== expected.approvalToken)
        throw new LocalShareContentChangedError();
      if (!operation.checked) {
        operation.checking ??= checkContent(operation);
        try {
          const snapshot = await operation.checking;
          operation.access.assertCurrent();
          operation.snapshot = snapshot;
          operation.checked = true;
        } catch (error) { operation.checking = undefined; throw error; }
      }
      if (!operation.snapshot && !uploadConfirmed) return { confirmationRequired: true };
      if (!operation.snapshot) {
        const uploading = operation.uploading ??= upload(operation);
        try { const snapshot = await uploading; operation.access.assertCurrent(); operation.snapshot = snapshot; }
        catch (error) {
          if (operation.uploading === uploading) {
            operation.uploading = undefined;
            if (!operation.bundle) operation.preparing = undefined;
          }
          throw error;
        }
        cleanup(operation);
      }
      operation.access.assertCurrent();
      const region = ports.region();
      const raw = await operation.access.request('share', '/api/shares', 'POST', {
        kind: 'local-plugin', reference: operation.snapshot.snapshotId, includeAttribution: options.includeAttribution,
        authRealm: operation.access.realm, region, lang: region === 'cn' ? 'zh-CN' : 'en',
      });
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('Invalid share material');
      const row = raw as Record<string, unknown>;
      const snapshot = parseLocalPluginShareSnapshot(row.snapshot);
      bindOperationSnapshot(snapshot, operation, operation.snapshot.snapshotId);
      if (row.schemaVersion !== 1 || row.kind !== 'local-plugin' || row.includeAttribution !== options.includeAttribution ||
          typeof row.shareId !== 'string' || !/^[A-Za-z0-9_-]{32}$/.test(row.shareId) ||
          row.url !== `${operation.access.shareBaseUrl}/s/${row.shareId}` || typeof row.imageSvg !== 'string' ||
          !row.imageSvg.startsWith('<svg ') || row.imageSvg.length > 1024 * 1024)
        throw new Error('Invalid local share binding');
      checkResult();
      ports.allowClipboard(row.url as string);
      const attribution = row.attribution && typeof row.attribution === 'object' ? (row.attribution as Record<string, unknown>).displayName : null;
      return { title: snapshot.name, url: row.url as string, imageSvg: row.imageSvg,
        ...(options.includeAttribution && typeof attribution === 'string' && attribution.trim() && attribution.length <= 256
          ? { attribution: { displayName: attribution.trim() } } : {}) };
    } catch (error) {
      if (error instanceof LocalShareContentChangedError) {
        operation.invalidated = true;
        throwIpcError('PRECONDITION_FAILED', 'Local plugin content changed; reopen sharing to check it again');
      }
      checkResult();
      if (isIpcError(error) && error.code === 'ACCOUNT_REAUTH_REQUIRED') throw error;
      throwIpcError('SHARE_READ_FAILED', 'Could not prepare this local plugin share');
    }
  }

  async function readLocalPluginShare(snapshotId: string): Promise<LocalPluginShareSnapshot> {
    if (!isLocalPluginSnapshotId(snapshotId)) throwIpcError('INVALID_PARAMS', 'Invalid local share ID');
    const access = ports.access(marketOperation()?.check);
    access.assertCurrent();
    const snapshot = parseLocalPluginShareSnapshot(await access.request('plugin', `/api/local-plugin-shares/${snapshotId}`));
    const reply = marketOperation()?.reply;
    if (reply) reply();
    else access.assertCurrent();
    if (snapshot.snapshotId !== snapshotId) throwIpcError('PRECONDITION_FAILED', 'Local share identity changed');
    return snapshot;
  }
  return { prepareLocalPluginShare, releaseLocalPluginShare, releaseLocalPluginSharesForCaller, readLocalPluginShare,
    close: () => Promise.all([...operations.keys()].map(release)) };
}

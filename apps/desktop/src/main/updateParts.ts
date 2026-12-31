import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';

import { DownloadError } from './downloader/index';
import { createLogger } from './logger';
import type { PlatformAsset } from './manifestService';
import { checksumPin, loadRealFs, readReleaseFile, verifyHostRelease } from './releaseHandoverCore.js';
import { defaultVerifyThreads } from './releaseVerifyPool.js';
import {
  composeUpdate, findChangedFiles, isUpdatePart, parseUpdatePartsIndex, totalBytes, type UpdatePart,
} from './updatePartsCore';

const log = createLogger('updateParts');
const run = promisify(execFile);
const TOOL_LIMITS = { timeout: 10 * 60_000, maxBuffer: 16 * 1024 * 1024 };
const INDEX_LIMIT = 4 * 1024 * 1024;
const EDGES_FILE = 'update-edges.bin';
const DOWNLOADS = 'downloads';
const MAX_FAILURES = 3;
const RETRY_LATER = ['NETWORK', 'HTTP_5XX', 'TIMEOUT', 'DISK', 'ABORTED'];

const failures = new Map<string, number>();
const realFs = () => loadRealFs('original-fs') ?? fs;

export interface UpdateParts extends UpdatePart {
  directory: string;
  packageName: string;
}

async function verifySignature(app: string, installedApp: string): Promise<void> {
  const { stderr } = await run('/usr/bin/codesign', ['-dv', installedApp], TOOL_LIMITS);
  const team = /^TeamIdentifier=([A-Z0-9]{10})$/m.exec(stderr)?.[1];
  const signer = team ? ['-R', `=anchor apple generic and certificate leaf[subject.OU] = "${team}"`] : [];
  await run('/usr/bin/codesign', ['--verify', '--deep', '--strict', ...signer, app], TOOL_LIMITS);
}

async function verifyManagedHost(app: string, version: string): Promise<void> {
  const io = realFs();
  const root = path.join(io.realpathSync.native(app), 'Contents', 'Resources', 'cindy-host');
  if (!io.existsSync(root)) return;
  const release = JSON.parse(readReleaseFile(io, path.join(root, 'release.json')).toString('utf8')) as {
    commit: string; modules: string; region: string;
  };
  await verifyHostRelease(io, root, {
    platform: 'darwin', arch: process.arch, version, region: release.region, embedded: true,
  }, { sha256: checksumPin(io, root), commit: release.commit, modules: release.modules }, undefined, undefined,
  defaultVerifyThreads('darwin', path.join(__dirname, 'releaseVerifyWorker.js')));
}

export function resolveUpdateParts(asset: PlatformAsset): UpdateParts | undefined {
  const { parts } = asset;
  if (typeof parts?.file !== 'string') return undefined;
  const index = { file: path.posix.basename(parts.file), sha256: parts.sha256, size: parts.size };
  if (!isUpdatePart(index) || !index.file.endsWith('-parts.json') || index.size > INDEX_LIMIT) return undefined;
  const packageName = `${index.file.slice(0, -'.json'.length)}.zip`;
  if ((failures.get(packageName) ?? 0) >= MAX_FAILURES) return undefined;
  return { ...index, directory: path.posix.dirname(parts.file), packageName };
}

export function preparedUpdateDirectory(packageFile: string): string | undefined {
  return packageFile.endsWith('-parts.zip') ? packageFile.slice(0, -'.zip'.length) : undefined;
}

export function updatePackageExists(packageFile: string): boolean {
  if (!fs.existsSync(packageFile)) return false;
  const prepared = preparedUpdateDirectory(packageFile);
  if (!prepared) return true;
  try {
    return fs.readdirSync(prepared).some((name) =>
      name.endsWith('.app') && fs.existsSync(path.join(prepared, name, 'Contents', 'Info.plist')));
  } catch {
    return false;
  }
}

function discardDirectory(directory: string): void {
  const discarded = path.join(path.dirname(directory), `.discarded-${randomUUID()}`);
  try {
    fs.renameSync(directory, discarded);
  } catch {
    return;
  }
  void realFs().promises.rm(discarded, { recursive: true, force: true }).catch(() => {});
}

export function removeUpdatePackage(packageFile: string): void {
  const prepared = preparedUpdateDirectory(packageFile);
  if (prepared) discardDirectory(prepared);
  try {
    fs.unlinkSync(packageFile);
  } catch {
    return;
  }
}

export function removeOldUpdateParts(updatesDirectory: string, keepFileName: string): void {
  const keep = preparedUpdateDirectory(keepFileName);
  for (const item of fs.readdirSync(updatesDirectory, { withFileTypes: true })) {
    if (item.isDirectory() && item.name !== keep && /^\.discarded-|-parts$/.test(item.name)) {
      discardDirectory(path.join(updatesDirectory, item.name));
    }
  }
}

export function rejectUpdateParts(packageFile: string): void {
  failures.set(path.basename(packageFile), MAX_FAILURES);
}

function retryLaterError(error: unknown): DownloadError | undefined {
  if (error instanceof DownloadError) return RETRY_LATER.includes(error.code) ? error : undefined;
  const { code, stderr } = (error ?? {}) as { code?: unknown; stderr?: unknown };
  return code === 'ENOSPC' || code === 'EDQUOT' || /No space left on device|Disc quota exceeded/.test(String(stderr))
    ? new DownloadError('DISK', 'could not write the update')
    : undefined;
}

interface StageUpdateOptions {
  parts: UpdateParts;
  fullSize: number;
  updatesDirectory: string;
  installedApp: string;
  version: string;
  download: (part: UpdatePart, targetPath: string) => Promise<unknown>;
  onTotal: (bytes: number) => void;
  onVerifying: () => void;
}

export interface StagedUpdate {
  path: string;
  sha256: string;
  size: number;
}

async function stage(options: StageUpdateOptions, packageFile: string): Promise<StagedUpdate> {
  const { parts, fullSize, installedApp, version, download, onTotal, onVerifying } = options;
  const io = realFs();
  const work = preparedUpdateDirectory(packageFile)!;
  const downloads = path.join(work, DOWNLOADS);
  const composing = path.join(work, 'composing');
  await io.promises.mkdir(downloads, { recursive: true });
  for (const name of await io.promises.readdir(work)) {
    if (name !== DOWNLOADS) await io.promises.rm(path.join(work, name), { recursive: true, force: true });
  }

  const indexFile = path.join(downloads, parts.file);
  await download(parts, indexFile);
  const index = parseUpdatePartsIndex(JSON.parse(await io.promises.readFile(indexFile, 'utf8')), { version, arch: process.arch });
  if (index.package.file !== parts.packageName) throw new Error('invalid_update_parts');
  const changed = await findChangedFiles(io, installedApp, index.files);

  const archiveOf = (part: UpdatePart) => (part === index.package ? packageFile : path.join(downloads, part.file));
  const needed: UpdatePart[] = [parts];
  const fetchParts = async (wanted: UpdatePart[]) => {
    const missing = [...new Map(wanted.map((part) => [part.file, part])).values()];
    needed.push(...missing);
    if (totalBytes(needed) >= fullSize) throw new Error('update_parts_not_smaller');
    onTotal(totalBytes(needed));
    for (const part of missing) await download(part, archiveOf(part));
  };
  await fetchParts([index.package, ...changed.map(({ part }) => part)]);

  onVerifying();
  await io.promises.mkdir(composing);
  try {
    await run('/usr/bin/ditto', ['-x', '-k', packageFile, composing], TOOL_LIMITS);
    const app = path.join(composing, index.app);
    const edges = await io.promises.readFile(path.join(composing, EDGES_FILE));
    await composeUpdate({ io, app, installedApp, files: index.files, changed, edges, fetchParts, archiveOf });
    onVerifying();
    await verifySignature(app, installedApp);
    await verifyManagedHost(app, version);
    await io.promises.rename(app, path.join(work, index.app));
  } finally {
    await io.promises.rm(composing, { recursive: true, force: true });
  }
  await io.promises.rm(downloads, { recursive: true, force: true });
  return { path: packageFile, sha256: index.package.sha256, size: totalBytes(needed) };
}

export async function stageUpdateParts(options: StageUpdateOptions): Promise<StagedUpdate | undefined> {
  const { packageName } = options.parts;
  const packageFile = path.join(options.updatesDirectory, packageName);
  try {
    return await stage(options, packageFile);
  } catch (error) {
    const retryLater = retryLaterError(error);
    if (retryLater && !['DISK', 'ABORTED'].includes(retryLater.code)) {
      failures.set(packageName, (failures.get(packageName) ?? 0) + 1);
    }
    if (retryLater) throw retryLater;
    log.warn('small update unusable, downloading the full package: %s', error instanceof Error ? error.message : 'unknown');
    rejectUpdateParts(packageFile);
    removeUpdatePackage(packageFile);
    return undefined;
  }
}

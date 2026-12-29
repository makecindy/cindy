import { selectLocalFile, selectedFileVersion, type SelectedLocalFile } from './localFileActionsCore.js';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import JSZip from 'jszip';
import { PLUGIN_MEMBER_UPLOAD_MAX_ARCHIVE_BYTES, PLUGIN_MEMBER_UPLOAD_MAX_ZIP_ENTRIES } from '@cindy/plugin-protocol';
import { buildSystemPathBlocklist, isPathAllowedAgainst } from '../filePathPolicy';
import {
  CINDY_PACKAGE_MANIFEST, CindyFileError, isCindyPackageFilePath, isCindyPackagePath,
  parseCindyPackageManifest, type CindyFileOpenResult, type CindyThemePackageManifest,
} from '../../shared/cindyFile';
import { readBoundedFileNoFollowWithStat } from '../utils/readBoundedFile';
import { isZipSymbolicLinkMode } from '../cindy-brain/ghostZipPermissions';

export const CINDY_MANIFEST_MAX_BYTES = 256 * 1024;
const SYSTEM_PATH_BLOCKLIST = buildSystemPathBlocklist();

export type InspectedCindyFile = { type: 'plugin' } | {
  type: 'theme';
  manifest: CindyThemePackageManifest;
  packageSha256: string;
  zip: JSZip;
  prefix: string;
};

export interface CindyFileOpenPorts {
  includePluginSelection?: boolean;
  claimPendingInstall(senderId: number, id: string): { filePath: string; selection: SelectedLocalFile } | null;
  readOwnerScope(): string | null;
  installTheme(inspected: Extract<InspectedCindyFile, { type: 'theme' }>, assertCurrent: () => void): Promise<string[]>;
  broadcastThemes(check: () => void): Promise<void>;
  reportFailure(): void;
}

export async function openCindyFile(
  request: unknown,
  senderId: number,
  ports: CindyFileOpenPorts,
  checkDocument: () => void,
  checkHold?: () => void,
): Promise<CindyFileOpenResult> {
  let filePath = request;
  let selected: SelectedLocalFile | null = null;
  if (request && typeof request === 'object' && 'pendingInstallId' in request
    && typeof request.pendingInstallId === 'string') {
    const claim = ports.claimPendingInstall(senderId, request.pendingInstallId);
    if (!claim) return { type: 'cancelled' };
    filePath = claim.filePath;
    selected = claim.selection;
  }
  if (typeof filePath !== 'string' || filePath.length > 4096 || filePath.includes('\0')
    || !path.isAbsolute(filePath) || !isCindyPackageFilePath(filePath)) return { type: 'invalid' };
  const selection = selected ?? selectLocalFile(filePath);
  if (!selection) return { type: 'invalid' };
  const owner = ports.readOwnerScope();
  const assertCurrent = () => {
    checkHold?.();
    checkDocument();
    if (!selection.current()) throw new CindyFileError('invalid');
    if (owner === null || ports.readOwnerScope() !== owner) throw new Error('Application session changed');
  };
  try {
    assertCurrent();
    let packageSha256: string | undefined;
    const inspected = await inspectCindyFile(filePath, selection, assertCurrent,
      ports.includePluginSelection ? digest => { packageSha256 = digest; } : undefined);
    assertCurrent();
    if (inspected.type === 'plugin') {
      if (!ports.includePluginSelection) return { type: 'plugin' };
      if (!packageSha256) throw new CindyFileError('invalid');
      return { type: 'plugin', selection: { filePath, packageSha256 } };
    }
    const names = await ports.installTheme(inspected, assertCurrent);
    const deliver = () => {
      checkDocument();
      if (owner === null || ports.readOwnerScope() !== owner) throw new Error('Theme recipient changed');
    };
    deliver();
    try { assertCurrent(); await ports.broadcastThemes(assertCurrent); }
    catch { deliver(); }
    deliver();
    return { type: 'theme', names };
  } catch (error) {
    if (error instanceof CindyFileError) return { type: error.code };
    ports.reportFailure();
    return { type: 'failed' };
  }
}

export async function readCindyZipEntry(entry: JSZip.JSZipObject, maxBytes: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;
    const stream = entry.nodeStream() as NodeJS.ReadableStream & { destroy(): void };
    stream.on('data', (chunk: Buffer) => {
      if (settled) return;
      total += chunk.length;
      if (total > maxBytes) {
        settled = true;
        stream.destroy();
        reject(new CindyFileError('invalid'));
      } else chunks.push(chunk);
    });
    stream.on('error', () => { settled = true; reject(new CindyFileError('invalid')); });
    stream.on('end', () => { if (!settled) resolve(Buffer.concat(chunks, total)); });
  });
}

function topFolderPrefix(names: string[]): string {
  let top: string | undefined;
  for (const name of names) {
    const slash = name.indexOf('/');
    if (slash <= 0) return '';
    const first = name.slice(0, slash);
    if (top !== undefined && top !== first) return '';
    top = first;
  }
  return top ? `${top}/` : '';
}

export async function inspectCindyFile(filePath: string, selection?: SelectedLocalFile, check?: () => void,
  onPluginDigest?: (digest: string) => void): Promise<InspectedCindyFile> {
  if (!isPathAllowedAgainst(filePath, SYSTEM_PATH_BLOCKLIST)) throw new CindyFileError('invalid');
  const source = await fs.realpath(filePath);
  if (!isPathAllowedAgainst(source, SYSTEM_PATH_BLOCKLIST)) throw new CindyFileError('invalid');
  check?.();
  const opened = await readBoundedFileNoFollowWithStat(source, PLUGIN_MEMBER_UPLOAD_MAX_ARCHIVE_BYTES, {
    nonBlocking: true, verifyContentStability: true,
  });
  if (!opened || (selection && selection.version !== selectedFileVersion(opened.stat))) throw new CindyFileError('invalid');
  check?.();
  const bytes = opened.bytes;
  if (!bytes) throw new CindyFileError('invalid');
  let zip: JSZip;
  try { zip = await JSZip.loadAsync(bytes); }
  catch { throw new CindyFileError('invalid'); }
  const entries = Object.values(zip.files).filter(entry => !entry.name.startsWith('__MACOSX/'));
  const prefix = topFolderPrefix(entries.map(entry => entry.name));

  if (zip.file(`${prefix}ghost.json`)) {
    onPluginDigest?.(createHash('sha256').update(bytes).digest('hex'));
    return { type: 'plugin' };
  }

  if (!entries.length || entries.length > PLUGIN_MEMBER_UPLOAD_MAX_ZIP_ENTRIES) throw new CindyFileError('invalid');
  const paths = new Set<string>();
  for (const entry of entries) {
    const original = (entry as JSZip.JSZipObject & { unsafeOriginalName?: string }).unsafeOriginalName ?? entry.name;
    const canonical = original.replace(/\/$/, '');
    if (!isCindyPackagePath(canonical) || original !== entry.name
      || isZipSymbolicLinkMode(entry.unixPermissions)) throw new CindyFileError('invalid');
    const folded = canonical.toLowerCase();
    if (paths.has(folded)) throw new CindyFileError('invalid');
    paths.add(folded);
  }
  const manifestEntry = zip.file(prefix + CINDY_PACKAGE_MANIFEST);
  if (!manifestEntry) throw new CindyFileError('unsupported');
  let raw: unknown;
  try { raw = JSON.parse((await readCindyZipEntry(manifestEntry, CINDY_MANIFEST_MAX_BYTES)).toString('utf8')); }
  catch { throw new CindyFileError('invalid'); }
  return {
    type: 'theme', manifest: parseCindyPackageManifest(raw), zip, prefix,
    packageSha256: createHash('sha256').update(bytes).digest('hex'),
  };
}

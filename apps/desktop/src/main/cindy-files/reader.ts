import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import JSZip from 'jszip';
import { PLUGIN_MEMBER_UPLOAD_MAX_ARCHIVE_BYTES, PLUGIN_MEMBER_UPLOAD_MAX_ZIP_ENTRIES } from '@cindy/plugin-protocol';
import { buildSystemPathBlocklist, isPathAllowedAgainst } from '../filePathPolicy';
import {
  CINDY_PACKAGE_MANIFEST, CindyFileError, isCindyPackagePath,
  parseCindyPackageManifest, type CindyThemePackageManifest,
} from '../../shared/cindyFile';
import { readBoundedFileFollowLinks } from '../utils/readBoundedFile';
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

export async function inspectCindyFile(filePath: string): Promise<InspectedCindyFile> {
  if (!isPathAllowedAgainst(filePath, SYSTEM_PATH_BLOCKLIST)) throw new CindyFileError('invalid');
  const source = await fs.realpath(filePath);
  if (!isPathAllowedAgainst(source, SYSTEM_PATH_BLOCKLIST)) throw new CindyFileError('invalid');
  const bytes = await readBoundedFileFollowLinks(source, PLUGIN_MEMBER_UPLOAD_MAX_ARCHIVE_BYTES);
  if (!bytes) throw new CindyFileError('invalid');
  let zip: JSZip;
  try { zip = await JSZip.loadAsync(bytes); }
  catch { throw new CindyFileError('invalid'); }
  const entries = Object.values(zip.files).filter(entry => !entry.name.startsWith('__MACOSX/'));
  const prefix = topFolderPrefix(entries.map(entry => entry.name));

  if (zip.file(`${prefix}ghost.json`)) return { type: 'plugin' };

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

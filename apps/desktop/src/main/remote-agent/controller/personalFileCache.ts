import { createHash } from 'node:crypto';
import { promisify } from 'node:util';
import { gzip } from 'node:zlib';

import type { RemoteAgentPersonalFileCacheCaps } from '@cindy/device-link';

import type { StartupPersonalCacheStats } from '../startupTiming.js';
import {
  MAX_MANAGED_SKILL_BYTES,
  MAX_MANAGED_SKILL_FILES,
  REMOTE_AGENT_INLINE_PAYLOAD_BYTES,
  REMOTE_AGENT_MAX_PERSONAL_FILES,
  REMOTE_AGENT_SYNC_FILE_BYTES,
  REMOTE_AGENT_SYNC_TOTAL_BYTES,
  isSafeProjectFilePath,
  parseOpenPersonalFileCacheReceipt,
  type RemoteAgentWireFile,
  type RemoteAgentWirePersonal,
  type RemoteAgentWirePersonalFileEntry,
} from '../wire.js';

const gzipAsync = promisify(gzip);
const CONTROLLER_CACHE_MAX_ENTRIES = 4096;
const ENTRY_OVERHEAD_BYTES = 128;

type PersonalFileCacheScope = 'files' | 'managedFiles';

interface InspectedFile {
  scope: PersonalFileCacheScope;
  key: string;
  path: string;
  data: string;
  sha256: string;
  bytes: number;
  pathJsonBytes: number;
  wireJsonBytes: number;
  accountedBytes: number;
}

export interface PersonalFileCachePrepared {
  personal: RemoteAgentWirePersonal;
  usedRefs: boolean;
  stats?: StartupPersonalCacheStats;
  commit(reply: unknown): void;
}

function entryKey(scope: PersonalFileCacheScope, filePath: string, sha256: string): string {
  return `${scope}\0${filePath}\0${sha256}`;
}

function jsonWireFileBytes(pathJsonBytes: number, dataLength: number): number {
  return 19 + pathJsonBytes + dataLength;
}

function jsonRefEntryBytes(pathJsonBytes: number, rawBytes: number): number {
  return 107 + pathJsonBytes + String(rawBytes).length;
}

function jsonInlineManifestEntryBytes(index: number): number {
  return 26 + String(index).length;
}

function jsonArrayBytes(itemBytes: readonly number[]): number {
  if (itemBytes.length === 0) return 2;
  let total = 2 + itemBytes.length - 1;
  for (const size of itemBytes) total += size;
  return total;
}

function inspectSection(
  scope: PersonalFileCacheScope,
  list: readonly RemoteAgentWireFile[],
  maxFiles: number,
  maxTotalBytes: number,
  allowPath: (filePath: string) => boolean,
): InspectedFile[] | null {
  if (list.length > maxFiles) return null;
  const seenPaths = new Set<string>();
  const out: InspectedFile[] = [];
  let totalBytes = 0;
  for (const file of list) {
    if (!isSafeProjectFilePath(file.path) || !allowPath(file.path) || seenPaths.has(file.path)) return null;
    seenPaths.add(file.path);
    const raw = Buffer.from(file.data, 'base64');
    if (raw.length > REMOTE_AGENT_SYNC_FILE_BYTES) return null;
    totalBytes += raw.length;
    if (totalBytes > maxTotalBytes) return null;
    const sha256 = createHash('sha256').update(raw).digest('hex');
    const pathJsonBytes = Buffer.byteLength(JSON.stringify(file.path), 'utf8');
    out.push({
      scope,
      key: entryKey(scope, file.path, sha256),
      path: file.path,
      data: file.data,
      sha256,
      bytes: raw.length,
      pathJsonBytes,
      wireJsonBytes: jsonWireFileBytes(pathJsonBytes, file.data.length),
      accountedBytes: raw.length + Buffer.byteLength(file.path, 'utf8') + ENTRY_OVERHEAD_BYTES,
    });
  }
  return out;
}

const PERSONAL_ALLOWED_PREFIXES = [
  '.claude/skills/',
  '.claude/agents/',
  '.claude/commands/',
  '.claude/rules/',
  '.agents/skills/',
  '.codex/skills/',
] as const;

function bundleFingerprint(
  items: readonly InspectedFile[],
  personal: RemoteAgentWirePersonal,
): string {
  const hash = createHash('sha256');
  for (const item of items) {
    hash.update(item.scope).update('\0').update(item.path).update('\0').update(item.sha256).update('\0');
  }
  if (personal.instructions !== undefined) {
    hash.update('instructions\0').update(personal.instructions).update('\0');
  }
  if (personal.managedSkills !== undefined) {
    hash.update('managedSkills\0').update(JSON.stringify(personal.managedSkills)).update('\0');
  }
  return hash.digest('hex');
}

export class ControllerPersonalFileCache {
  private bucketId: string | null = null;
  private evictionSeq = 0;
  private readonly knownEntries = new Map<string, number>();
  private lastFullBundleGzip: { key: string; bytes: number } | null = null;

  async prepare(
    personal: RemoteAgentWirePersonal,
    caps: RemoteAgentPersonalFileCacheCaps | undefined,
    options?: { fallback?: true; extraPayloadBytes?: number },
  ): Promise<PersonalFileCachePrepared> {
    if (caps?.version !== 1) {
      return { personal, usedRefs: false, commit() {} };
    }
    const managedInput = personal.managedFiles ?? [];
    if (personal.files.length === 0 && managedInput.length === 0) {
      return { personal, usedRefs: false, commit() {} };
    }
    if (managedInput.length > 0 && !personal.managedSkills) {
      return { personal, usedRefs: false, commit() {} };
    }

    const inspectedFiles = inspectSection(
      'files',
      personal.files,
      REMOTE_AGENT_MAX_PERSONAL_FILES,
      REMOTE_AGENT_SYNC_TOTAL_BYTES,
      (filePath) => PERSONAL_ALLOWED_PREFIXES.some((prefix) => filePath.startsWith(prefix)),
    );
    if (!inspectedFiles) return { personal, usedRefs: false, commit() {} };

    const managedDirs = personal.managedSkills
      ?.filter((skill) => !skill.reuse)
      .map((skill) => `${skill.dir}/`) ?? [];
    const inspectedManaged = managedInput.length > 0
      ? inspectSection(
          'managedFiles',
          managedInput,
          MAX_MANAGED_SKILL_FILES,
          MAX_MANAGED_SKILL_BYTES,
          (filePath) => managedDirs.some((dir) => filePath.startsWith(dir)),
        )
      : [];
    if (!inspectedManaged) return { personal, usedRefs: false, commit() {} };

    const allInspected = [...inspectedFiles, ...inspectedManaged];
    const uniqueAccounted = new Map<string, number>();
    let totalAccountedBytes = 0;
    for (const item of allInspected) {
      if (uniqueAccounted.has(item.key)) continue;
      uniqueAccounted.set(item.key, item.bytes);
      totalAccountedBytes += item.accountedBytes;
    }
    if (totalAccountedBytes > caps.maxBytes || uniqueAccounted.size > CONTROLLER_CACHE_MAX_ENTRIES) {
      return { personal, usedRefs: false, commit() {} };
    }

    const canUseRefs = options?.fallback !== true
      && typeof caps.bucketId === 'string'
      && caps.evictionSeq !== undefined
      && this.bucketId === caps.bucketId
      && this.evictionSeq === caps.evictionSeq;

    const encodeSection = (items: readonly InspectedFile[], sectionKey: PersonalFileCacheScope) => {
      const totalRawBytes = items.reduce((sum, item) => sum + item.bytes, 0);
      if (!canUseRefs || items.length === 0) {
        return {
          inline: [] as RemoteAgentWireFile[],
          manifest: [] as RemoteAgentWirePersonalFileEntry[],
          refs: 0,
          savedBytes: 0,
          cachedFiles: 0,
          inlineFiles: items.length,
          cachedBytes: 0,
          inlineBytes: totalRawBytes,
        };
      }
      const inline: RemoteAgentWireFile[] = [];
      const inlineWireSizes: number[] = [];
      const manifest: RemoteAgentWirePersonalFileEntry[] = [];
      const manifestEntrySizes: number[] = [];
      let refs = 0;
      let cachedFiles = 0;
      let inlineFiles = 0;
      let cachedBytes = 0;
      let inlineBytes = 0;
      for (const item of items) {
        const refBytes = jsonRefEntryBytes(item.pathJsonBytes, item.bytes);
        const manifestInlineCost = item.wireJsonBytes
          + jsonInlineManifestEntryBytes(inline.length)
          + (inline.length > 0 ? 1 : 0);
        if (this.knownEntries.get(item.key) === item.bytes && refBytes < manifestInlineCost) {
          manifest.push({ kind: 'ref', path: item.path, sha256: item.sha256, bytes: item.bytes });
          manifestEntrySizes.push(refBytes);
          refs += 1;
          cachedFiles += 1;
          cachedBytes += item.bytes;
        } else {
          const inlineIndex = inline.length;
          manifest.push({ kind: 'inline', index: inlineIndex });
          manifestEntrySizes.push(jsonInlineManifestEntryBytes(inlineIndex));
          inline.push({ path: item.path, data: item.data });
          inlineWireSizes.push(item.wireJsonBytes);
          inlineFiles += 1;
          inlineBytes += item.bytes;
        }
      }
      if (refs === 0) {
        return {
          inline: [] as RemoteAgentWireFile[],
          manifest: [] as RemoteAgentWirePersonalFileEntry[],
          refs: 0,
          savedBytes: 0,
          cachedFiles: 0,
          inlineFiles: items.length,
          cachedBytes: 0,
          inlineBytes: totalRawBytes,
        };
      }
      const plainArrayBytes = jsonArrayBytes(items.map((item) => item.wireJsonBytes));
      const plainTotalBytes = sectionKey === 'managedFiles' ? 16 + plainArrayBytes : plainArrayBytes;
      const inlineTotalBytes = sectionKey === 'managedFiles'
        ? (inline.length > 0 ? 16 + jsonArrayBytes(inlineWireSizes) : 0)
        : jsonArrayBytes(inlineWireSizes);
      const manifestFieldBytes = (sectionKey === 'files' ? 9 : 16) + jsonArrayBytes(manifestEntrySizes);
      const savedBytes = plainTotalBytes - (inlineTotalBytes + manifestFieldBytes);
      if (savedBytes <= 0) {
        return {
          inline: [] as RemoteAgentWireFile[],
          manifest: [] as RemoteAgentWirePersonalFileEntry[],
          refs: 0,
          savedBytes: 0,
          cachedFiles: 0,
          inlineFiles: items.length,
          cachedBytes: 0,
          inlineBytes: totalRawBytes,
        };
      }
      return { inline, manifest, refs, savedBytes, cachedFiles, inlineFiles, cachedBytes, inlineBytes };
    };

    const encodedFiles = encodeSection(inspectedFiles, 'files');
    const encodedManaged = encodeSection(inspectedManaged, 'managedFiles');
    const bucketIdOverheadBytes = typeof caps.bucketId === 'string'
      ? 12 + Buffer.byteLength(JSON.stringify(caps.bucketId), 'utf8')
      : 0;
    const totalSavedBytes = encodedFiles.savedBytes + encodedManaged.savedBytes;
    const fullInlinePersonal: RemoteAgentWirePersonal = {
      ...personal,
      fileCache: { version: 1 },
    };
    let usedRefs = (encodedFiles.refs > 0 || encodedManaged.refs > 0) && totalSavedBytes > bucketIdOverheadBytes;
    let useFilesRefs = usedRefs && encodedFiles.refs > 0;
    let useManagedRefs = usedRefs && encodedManaged.refs > 0;

    let nextPersonal: RemoteAgentWirePersonal = fullInlinePersonal;
    if (usedRefs) {
      const candidatePersonal: RemoteAgentWirePersonal = {
        ...personal,
        files: useFilesRefs ? encodedFiles.inline : personal.files,
        fileCache: {
          version: 1,
          bucketId: caps.bucketId!,
          ...(useFilesRefs ? { files: encodedFiles.manifest } : {}),
          ...(useManagedRefs ? { managedFiles: encodedManaged.manifest } : {}),
        },
      };
      if (useManagedRefs) {
        if (encodedManaged.inline.length > 0) candidatePersonal.managedFiles = encodedManaged.inline;
        else delete candidatePersonal.managedFiles;
      }
      const candidateJson = JSON.stringify(candidatePersonal);
      const candidateBytes = Buffer.byteLength(candidateJson, 'utf8');
      const extraPayloadBytes = Math.max(0, options?.extraPayloadBytes ?? 0);
      if (candidateBytes + extraPayloadBytes > REMOTE_AGENT_INLINE_PAYLOAD_BYTES) {
        const bundleKey = bundleFingerprint(allInspected, personal);
        const [candidateGz, fullGzBytes] = await Promise.all([
          gzipAsync(Buffer.from(candidateJson, 'utf8')),
          this.lastFullBundleGzip?.key === bundleKey
            ? Promise.resolve(this.lastFullBundleGzip.bytes)
            : gzipAsync(Buffer.from(JSON.stringify(fullInlinePersonal), 'utf8')).then((buf) => {
                this.lastFullBundleGzip = { key: bundleKey, bytes: buf.length };
                return buf.length;
              }),
        ]);
        if (candidateGz.length >= fullGzBytes) {
          usedRefs = false;
          useFilesRefs = false;
          useManagedRefs = false;
        } else {
          nextPersonal = candidatePersonal;
        }
      } else {
        nextPersonal = candidatePersonal;
      }
    }

    const totalRawBytes = allInspected.reduce((sum, item) => sum + item.bytes, 0);
    const cachedFiles = (useFilesRefs ? encodedFiles.cachedFiles : 0) + (useManagedRefs ? encodedManaged.cachedFiles : 0);
    const cachedBytes = (useFilesRefs ? encodedFiles.cachedBytes : 0) + (useManagedRefs ? encodedManaged.cachedBytes : 0);
    const inlineFilesCount = allInspected.length - cachedFiles;
    const inlineBytes = totalRawBytes - cachedBytes;

    const stats: StartupPersonalCacheStats = {
      mode: usedRefs ? 'incremental' : 'full',
      cachedFiles,
      inlineFiles: inlineFilesCount,
      cachedBytes,
      inlineBytes,
      ...(options?.fallback ? { fallback: true } : {}),
    };

    const commit = (reply: unknown) => {
      const receipt = parseOpenPersonalFileCacheReceipt(reply);
      if (!receipt) {
        this.invalidate(caps.bucketId);
        if (usedRefs) {
          throw new Error('[REMOTE_AGENT_PERSONAL_CACHE_MISS] The execution computer did not acknowledge cached personal files.');
        }
        return;
      }
      if (!receipt.complete || !receipt.bucketId) {
        if (receipt.bucketId && receipt.bucketId === this.bucketId) {
          this.knownEntries.clear();
          this.evictionSeq = receipt.evictionSeq;
        } else if (!receipt.bucketId && usedRefs) {
          this.invalidate(caps.bucketId);
        }
        return;
      }
      if (this.bucketId === receipt.bucketId) {
        if (receipt.evictionSeq < this.evictionSeq) return;
        if (receipt.evictionSeq > this.evictionSeq) {
          this.knownEntries.clear();
          this.evictionSeq = receipt.evictionSeq;
        }
      } else {
        this.bucketId = receipt.bucketId;
        this.evictionSeq = receipt.evictionSeq;
        this.knownEntries.clear();
      }
      for (const [key, bytes] of uniqueAccounted) {
        this.knownEntries.delete(key);
        this.knownEntries.set(key, bytes);
        while (this.knownEntries.size > CONTROLLER_CACHE_MAX_ENTRIES) {
          const oldest = this.knownEntries.keys().next().value;
          if (oldest === undefined) break;
          this.knownEntries.delete(oldest);
        }
      }
    };

    return { personal: nextPersonal, usedRefs, stats, commit };
  }

  invalidate(bucketId?: string): void {
    if (!bucketId || this.bucketId === bucketId) {
      this.bucketId = null;
      this.evictionSeq = 0;
      this.knownEntries.clear();
    }
  }
}

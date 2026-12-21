import { createHash } from 'node:crypto';

import type { RemoteAgentPersonalFileCacheCaps } from '@cindy/device-link';

import type { StartupPersonalCacheStats } from '../startupTiming.js';
import {
  MAX_MANAGED_SKILL_BYTES,
  MAX_MANAGED_SKILL_FILES,
  REMOTE_AGENT_MAX_PERSONAL_FILES,
  REMOTE_AGENT_SYNC_FILE_BYTES,
  REMOTE_AGENT_SYNC_TOTAL_BYTES,
  isSafeProjectFilePath,
  parseOpenPersonalFileCacheReceipt,
  type RemoteAgentWireFile,
  type RemoteAgentWirePersonal,
  type RemoteAgentWirePersonalFileEntry,
} from '../wire.js';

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
    out.push({
      scope,
      key: entryKey(scope, file.path, sha256),
      path: file.path,
      data: file.data,
      sha256,
      bytes: raw.length,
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

export class ControllerPersonalFileCache {
  private bucketId: string | null = null;
  private evictionSeq = 0;
  private readonly knownEntries = new Map<string, number>();

  prepare(
    personal: RemoteAgentWirePersonal,
    caps: RemoteAgentPersonalFileCacheCaps | undefined,
    options?: { fallback?: true },
  ): PersonalFileCachePrepared {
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

    let cachedFiles = 0;
    let inlineFilesCount = 0;
    let cachedBytes = 0;
    let inlineBytes = 0;

    const encodeSection = (items: readonly InspectedFile[]) => {
      const inline: RemoteAgentWireFile[] = [];
      const manifest: RemoteAgentWirePersonalFileEntry[] = [];
      let refs = 0;
      for (const item of items) {
        if (canUseRefs && this.knownEntries.get(item.key) === item.bytes) {
          manifest.push({ kind: 'ref', path: item.path, sha256: item.sha256, bytes: item.bytes });
          refs += 1;
          cachedFiles += 1;
          cachedBytes += item.bytes;
        } else {
          manifest.push({ kind: 'inline', index: inline.length });
          inline.push({ path: item.path, data: item.data });
          inlineFilesCount += 1;
          inlineBytes += item.bytes;
        }
      }
      return { inline, manifest, refs };
    };

    const encodedFiles = encodeSection(inspectedFiles);
    const encodedManaged = encodeSection(inspectedManaged);
    const usedRefs = encodedFiles.refs > 0 || encodedManaged.refs > 0;

    const nextPersonal: RemoteAgentWirePersonal = {
      ...personal,
      files: encodedFiles.refs > 0 ? encodedFiles.inline : personal.files,
      fileCache: usedRefs
        ? {
            version: 1,
            bucketId: caps.bucketId!,
            ...(encodedFiles.refs > 0 ? { files: encodedFiles.manifest } : {}),
            ...(encodedManaged.refs > 0 ? { managedFiles: encodedManaged.manifest } : {}),
          }
        : { version: 1 },
    };
    if (encodedManaged.refs > 0) {
      if (encodedManaged.inline.length > 0) nextPersonal.managedFiles = encodedManaged.inline;
      else delete nextPersonal.managedFiles;
    }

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
      if (!receipt) return;
      if (!receipt.complete || !receipt.bucketId) {
        if (receipt.bucketId && receipt.bucketId === this.bucketId) {
          this.knownEntries.clear();
          this.evictionSeq = receipt.evictionSeq;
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

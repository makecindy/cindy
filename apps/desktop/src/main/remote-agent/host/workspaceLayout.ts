import { createHash } from 'node:crypto';
import fsp from 'node:fs/promises';
import path from 'node:path';

import { LEGACY_WORKSPACE_SEGMENTS, NAMED_WORKSPACE_LEVELS, type WorkspaceSegments } from '../workspaceNames';
import { writeAtomicJsonFile } from './atomicJsonFile.js';

const SEGMENT_PATTERN = /^[a-z][a-z0-9]$/;

function parseSegments(raw: string): WorkspaceSegments | null {
  const value = (JSON.parse(raw) as { segments?: unknown } | null)?.segments;
  if (!Array.isArray(value) || value.length !== NAMED_WORKSPACE_LEVELS) return null;
  return value.every((segment) => typeof segment === 'string' && SEGMENT_PATTERN.test(segment)) ? value as string[] : null;
}

function isNativeId(id: string | undefined): id is string {
  return !!id && id !== '<pending>' && id !== '<failed>';
}

export interface WorkspaceLayoutStore {
  read(scopeDir: string, nativeId: string): Promise<WorkspaceSegments>;
  record(scopeDir: string, nativeIds: ReadonlyArray<string | undefined>, segments: WorkspaceSegments): Promise<void>;
  expand(scopeDir: string, nativeId: string): Promise<void>;
  forget(scopeDir: string): string;
  flush(): Promise<void>;
}

export function createWorkspaceLayoutStore(
  root: string,
  warn: (message: string, details: Record<string, unknown>) => void,
): WorkspaceLayoutStore {
  const known = new Map<string, Map<string, WorkspaceSegments>>();
  const saved = new Set<string>();
  const writes = new Map<string, Promise<void>>();
  const fileFor = (scopeDir: string, nativeId: string) =>
    path.join(root, scopeDir, `${createHash('sha256').update(nativeId).digest('hex').slice(0, 32)}.json`);

  return {
    async read(scopeDir, nativeId) {
      const cached = known.get(scopeDir)?.get(nativeId);
      if (cached) return cached;
      try {
        const segments = parseSegments(await fsp.readFile(fileFor(scopeDir, nativeId), 'utf8'));
        if (segments) return segments;
        warn('remote agent workspace layout is invalid; using the original layout', {});
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
          warn('remote agent workspace layout could not be read; using the original layout', { error: String(error) });
        }
      }
      return LEGACY_WORKSPACE_SEGMENTS;
    },
    async record(scopeDir, nativeIds, segments) {
      if (segments === LEGACY_WORKSPACE_SEGMENTS) return;
      const scope = known.get(scopeDir) ?? new Map<string, WorkspaceSegments>();
      known.set(scopeDir, scope);
      const files = [...new Set(nativeIds.filter(isNativeId))].map((id) => {
        scope.set(id, segments);
        return fileFor(scopeDir, id);
      }).filter((file) => !saved.has(file));
      await Promise.all(files.map((file) => {
        saved.add(file);
        const write = writeAtomicJsonFile(file, JSON.stringify({ segments })).catch((error) => {
          saved.delete(file);
          warn('remote agent workspace layout could not be saved', { error: String(error) });
        }).finally(() => { writes.delete(file); });
        writes.set(file, write);
        return write;
      }));
    },
    async expand(scopeDir, nativeId) {
      const file = fileFor(scopeDir, nativeId);
      await writes.get(file);
      saved.delete(file);
      try {
        await fsp.rm(file, { force: true });
        known.get(scopeDir)?.delete(nativeId);
      } catch (error) {
        // A stale disk entry must not redirect subsequent forks to the old transcript.
        const scope = known.get(scopeDir) ?? new Map<string, WorkspaceSegments>();
        known.set(scopeDir, scope);
        scope.set(nativeId, LEGACY_WORKSPACE_SEGMENTS);
        warn('remote agent workspace layout could not be removed', { code: (error as NodeJS.ErrnoException).code });
      }
    },
    forget(scopeDir) {
      known.delete(scopeDir);
      const dir = path.join(root, scopeDir);
      for (const file of saved) if (path.dirname(file) === dir) saved.delete(file);
      return dir;
    },
    async flush() {
      await Promise.all(writes.values());
      // Retry removals blocked by a temporary file lock before the host exits.
      for (const [scopeDir, scope] of known) {
        for (const [nativeId, segments] of scope) {
          if (segments === LEGACY_WORKSPACE_SEGMENTS) await this.expand(scopeDir, nativeId);
        }
      }
    },
  };
}

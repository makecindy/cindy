import { promises as fs } from 'node:fs';
import path from 'node:path';
import matter from 'gray-matter';

import { memoryScopeDirName, resolveMemoryScopeKey, SUBSCOPE_MERGE_RECEIPT } from '@cindy/maker-core';

import { ownerScopedUserDataPath } from '../appSessionState';
import { isDialogueWorkdir } from '../dialogue-workspace-settings';
import { createLogger } from '../logger';
import { readMemorySettings } from '../maker-host/memory-settings-store';
import { readBoundedFileNoFollow } from '../utils/readBoundedFile';
import { redactSensitive } from './redaction';

const log = createLogger('learn-host:profile');

export const PROFILE_PER_SHARD_CHAR_CAP = 1200;
export const PROFILE_TOTAL_CHAR_BUDGET = 6000;
export const PROFILE_MAX_SHARDS = 12;

export interface ProfileShard {
  type: string;
  title: string;
  body: string;
  sourceLabel: string;
}

export interface ProfileBundle {
  block: string;
  used: boolean;
}

function redactProfileLabel(value: string): string {
  return redactSensitive(value).text.trim();
}

async function readShard(filePath: string, type: string, sourceLabel: string): Promise<ProfileShard | null> {
  try {
    const bytes = await readBoundedFileNoFollow(filePath, 1024 * 1024, { nonBlocking: true, containWithin: path.resolve(path.dirname(filePath)) });
    if (!bytes) return null;
    const parsed = matter(bytes.toString('utf8'));
    const title =
      String((parsed.data as Record<string, unknown>).title ?? '').trim() ||
      path.basename(filePath, '.md').replace(/^[a-z]+_/, '');
    const clipped =
      parsed.content.trim().length > PROFILE_PER_SHARD_CHAR_CAP
        ? `${parsed.content.trim().slice(0, PROFILE_PER_SHARD_CHAR_CAP)}\n[...truncated]`
        : parsed.content.trim();
    const { text } = redactSensitive(clipped);
    if (!text) return null;
    return {
      type,
      title: redactProfileLabel(title),
      body: text,
      sourceLabel: redactProfileLabel(sourceLabel),
    };
  } catch {
    return null;
  }
}

async function listShardFiles(dir: string, prefixes: string[]): Promise<Array<{ file: string; mtime: number }>> {
  let entries: string[];
  try {
    entries = await fs.readdir(dir);
  } catch {
    return [];
  }
  const out: Array<{ file: string; mtime: number }> = [];
  for (const name of entries) {
    if (!name.endsWith('.md') || name === 'MEMORY.md') continue;
    if (!prefixes.some((p) => name.startsWith(`${p}_`))) continue;
    const full = path.join(dir, name);
    try {
      const stat = await fs.lstat(full);
      if (!stat.isFile()) continue;
      out.push({ file: full, mtime: stat.mtimeMs });
    } catch {
    }
  }
  return out.sort((a, b) => b.mtime - a.mtime);
}

export function formatProfileBlock(shards: ProfileShard[]): string {
  if (shards.length === 0) return '';
  const sections: string[] = [];
  let used = 0;
  for (const s of shards) {
    const title = redactProfileLabel(s.title);
    const sourceLabel = redactProfileLabel(s.sourceLabel);
    const origin = sourceLabel ? `, project: ${sourceLabel}` : '';
    const section = `--- ${title} (${s.type}${origin}) ---\n${s.body}`;
    if (used + section.length > PROFILE_TOTAL_CHAR_BUDGET) break;
    sections.push(section);
    used += section.length;
  }
  return sections.join('\n\n');
}

export async function collectUserProfile(originWorkdir: string | null): Promise<ProfileBundle> {
  return collectLearnProfile(originWorkdir, () => readMemorySettings().maker ? ownerScopedUserDataPath() : null);
}

export async function collectLearnProfile(
  originWorkdir: string | null,
  ownerDirectory: () => string | null,
): Promise<ProfileBundle> {
  try {
    const configuredRoot = ownerDirectory();
    if (!configuredRoot) return { block: '', used: false };
    const root = await fs.realpath(configuredRoot);
    const userFiles = await listShardFiles(path.join(root, 'user-memory'), ['user', 'feedback']);

    const scopedFiles: Array<{ file: string; mtime: number }> = [];
    let scopedLabel = '';
    if (originWorkdir && !isDialogueWorkdir(originWorkdir)) {
      const key = await resolveMemoryScopeKey(originWorkdir);
      scopedLabel = path.basename(originWorkdir);
      const scopeDirs = new Set([memoryScopeDirName(key), memoryScopeDirName(originWorkdir)]);
      for (const dir of scopeDirs) {
        const scopedDir = path.join(root, 'maker-memory', dir);
        const isActive = await fs.lstat(path.join(scopedDir, SUBSCOPE_MERGE_RECEIPT)).then(
          () => false, (error: NodeJS.ErrnoException) => error.code === 'ENOENT',
        );
        if (isActive) scopedFiles.push(...(await listShardFiles(scopedDir, ['user', 'feedback', 'project'])));
      }
    }

    const shards: ProfileShard[] = [];
    for (const { file } of userFiles) {
      if (shards.length >= PROFILE_MAX_SHARDS) break;
      const type = path.basename(file).startsWith('feedback_') ? 'feedback' : 'user';
      const shard = await readShard(file, type, '');
      if (shard) shards.push(shard);
    }
    for (const { file } of scopedFiles) {
      if (shards.length >= PROFILE_MAX_SHARDS) break;
      const [type] = path.basename(file).split('_');
      const shard = await readShard(file, type, scopedLabel);
      if (shard) shards.push(shard);
    }

    const block = formatProfileBlock(shards);
    return { block, used: block.length > 0 };
  } catch (err) {
    log.warn('collectUserProfile failed (continuing without profile):', err);
    return { block: '', used: false };
  }
}

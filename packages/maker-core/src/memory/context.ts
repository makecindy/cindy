import { promises as fs } from 'node:fs';
import * as path from 'node:path';

import { USER_INDEX_HEADING, type MakerMemoryManager } from './manager.js';
import { coreCommentState, coreLinesOutsideFences, isSafeMemoryMarkdownFilename } from './storage.js';
import { MAKER_MEMORY_RULES } from './system-prompt.js';
import { CORE_MEMORY_INDEX_MAX_BYTES } from './types.js';

const LEGACY_EMPTY_INDEX_MARKER = '_(empty — no memories saved yet for this workdir)_';

function topicPointer(line: string): string | undefined {
  const item = /^[-*+] +(?:`([^`]+)`|\[[^\]]+\]\(([^()]+)\)|(\S+))$/.exec(line);
  if (!item) return;
  const target = item[1] ?? item[2] ?? item[3];
  const parts = target.split('/');
  if (!parts.every(part => /^[\p{L}\p{N}_-][\p{L}\p{N}\p{M}_.-]*$/u.test(part) && !part.includes('..'))) return;
  if (!isSafeMemoryMarkdownFilename(parts[parts.length - 1])) return;
  return item[2] ? `- \`${target}\`` : line;
}

function reserveLeadingPreference(line: string, available: number) {
  const marker = /^(?:(?:[-*+]|\d{1,9}[.)])[ \t]+(?:\[[ xX]\][ \t]+)?)?[*_~]*/.exec(line)?.[0] ?? '';
  const text = line.slice(marker.length);
  if (/^!?\[[^\]]*\]\(/.test(text) || coreCommentState(line) !== 'none') return;
  const filename = /^\S+\.md(?=[`*_~?#]|\s|$)/i.exec(text)?.[0];
  let markerBytes = marker.length;
  if (filename) {
    const separator = /^[ \t]+(?=\S)/.exec(text.slice(filename.length));
    if (!separator) return;
    markerBytes += Buffer.byteLength(filename) + separator[0].length;
  }
  return { line, markerBytes, reservedBytes: Math.ceil(available / 2) };
}

function fitCoreIndex(raw: string, indexPath: string, maxBytes: number): string {
  const notice = [
    `\n\n_(truncated to ${maxBytes} bytes — read ${indexPath} for the full entry)_`,
    '\n\n_(truncated — see MEMORY.md)_',
    '…',
  ].find(text => Buffer.byteLength(text) <= maxBytes);
  if (!notice) return '';

  let remaining = maxBytes - Buffer.byteLength(notice);
  let prefixEnd = 0;
  let overflow = false;
  let preference: ReturnType<typeof reserveLeadingPreference>;
  const pointers: string[] = [];
  for (const match of coreLinesOutsideFences(raw, { skipMetadata: true })) {
    const line = match[0];
    if (!overflow) {
      const end = match.index + line.length;
      const bytes = Buffer.byteLength(raw.slice(prefixEnd, end));
      if (bytes <= remaining) {
        prefixEnd = end;
        remaining -= bytes;
        continue;
      }
      overflow = true;
      if (match.index === 0) {
        preference = reserveLeadingPreference(line, remaining);
        remaining -= preference?.reservedBytes ?? 0;
      }
    }
    const pointer = topicPointer(line);
    if (!pointer) continue;
    const bytes = 1 + Buffer.byteLength(pointer);
    if (bytes > remaining) continue;
    pointers.push(pointer);
    remaining -= bytes;
  }

  let prefix = raw.slice(0, prefixEnd);
  if (preference) {
    const buffer = Buffer.alloc(preference.reservedBytes + remaining);
    const written = buffer.write(preference.line);
    if (written > preference.markerBytes) prefix = buffer.toString('utf8', 0, written);
  }
  return [prefix.trimEnd() + notice, ...pointers].join('\n');
}

export async function readProjectCoreMemorySnapshot(
  projectDirectory: string,
  maxBytes = CORE_MEMORY_INDEX_MAX_BYTES,
): Promise<{ index: string; sourceBytes: number }> {
  const indexPath = path.join(projectDirectory, 'MEMORY.md');
  const empty = { index: '', sourceBytes: 0 };
  try {
    const stat = await fs.lstat(indexPath);
    if (!stat.isFile() || stat.isSymbolicLink()) return empty;
    const raw = (await fs.readFile(indexPath, 'utf8')).trim();
    if (!raw || raw.includes(LEGACY_EMPTY_INDEX_MARKER)) return empty;
    const sourceBytes = Buffer.byteLength(raw);
    return { index: sourceBytes <= maxBytes ? raw : fitCoreIndex(raw, indexPath, maxBytes), sourceBytes };
  } catch {
    return empty;
  }
}

export async function readProjectCoreMemoryIndex(
  projectDirectory: string,
  maxBytes = CORE_MEMORY_INDEX_MAX_BYTES,
): Promise<string> {
  return (await readProjectCoreMemorySnapshot(projectDirectory, maxBytes)).index;
}

const ACCOUNT_MEMORY_IN_PROJECT_FOLDER_RULES = [
  '',
  '',
  'Separately, the user has an account-level memory (scope `user`): what holds for them in every project — preferences, working habits, facts about their accounts and devices. Its index is under the `# Memory Index — user` heading later in this prompt, a snapshot taken when this conversation started. It is not in the project folder: read and write it through the `cindy_memory` MCP server (`call_tool` with `memory_read` / `memory_search` / `memory_write`), always passing `scope: "user"`. Save there only what holds in every project, and check the index for an existing entry first; everything about this project stays in the project memory files.',
].join('\n');

export async function loadMemoryContext(input: {
  manager?: MakerMemoryManager;
  scopeKey: string;
  hosted?: boolean;
  snapshot?: string;
  projectDirectory?: string;
  projectOnly?: boolean;
}): Promise<{ rules: string; index: string; projectDirectory?: string }> {
  const projectDirectory = input.projectDirectory
    ?? (input.hosted ? undefined : input.manager?.getProjectMemoryDirectory?.(input.scopeKey));
  if (projectDirectory) {
    const core = input.hosted ? '' : await readProjectCoreMemoryIndex(projectDirectory);
    const account = input.projectOnly
      ? ''
      : input.snapshot !== undefined
        ? (input.snapshot.startsWith(USER_INDEX_HEADING) ? input.snapshot : '')
        : (input.hosted ? '' : await input.manager?.getPromptIndex?.(input.scopeKey).catch(() => '') ?? '');
    const index = input.hosted ? (input.snapshot ?? '') : [account.trimEnd(), core].filter(Boolean).join('\n\n');
    return {
      rules:
        `Durable memory lives in ${JSON.stringify(projectDirectory)} as plain Markdown files (use native file tools). ` +
        `Keep MEMORY.md concise (under ~2 KB) for always-loaded key preferences, hard corrections, and brief topic pointers; ` +
        `put detailed notes in separate .md files beside it. Save only durable cross-session facts or rules (no logs or transient progress), ` +
        `and check existing files to update before creating new ones.` +
        `\n\nFor personalized advice or recurring issues, consult project notes only if missing context could change the answer. ` +
        `Follow pointers or search by topic only within this folder. Read excerpts from at most two relevant notes, stopping once you have enough. ` +
        `The index alone cannot rule out past preferences. Honor the current request and use only the current speaker's own preferences. ` +
        `Don't infer lasting preferences from a single choice or an assistant's suggestion.` +
        (account ? ACCOUNT_MEMORY_IN_PROJECT_FOLDER_RULES : ''),
      index,
      projectDirectory,
    };
  }
  return {
    rules: input.scopeKey.startsWith('bot:') ? '' : MAKER_MEMORY_RULES,
    index: input.snapshot ?? (input.hosted ? '' : await input.manager?.getPromptIndex(
      input.scopeKey,
      input.projectOnly ? { projectOnly: true } : undefined,
    ) ?? ''),
  };
}

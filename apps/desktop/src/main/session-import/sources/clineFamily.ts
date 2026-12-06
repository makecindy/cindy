/**
 * Cline / Roo Code / Kilo Code 家族适配器（换引擎续做）。
 *
 * 三者共用同一套 VS Code 扩展存储结构：
 * - `<Editor>/User/globalStorage/<extensionId>/tasks/<taskId>/api_conversation_history.json`
 * - 同级 `task_metadata.json` / `ui_messages.json` 与上级 `state/taskHistory.json` 补齐标题与 cwd；
 * - Cline 另扫描独立 CLI 目录 `~/.cline/data/tasks/<taskId>/`。
 */

import { promises as fsp } from 'node:fs';
import path from 'node:path';

import type { ImportSourceId, NormalizedMessage, ReadContext, ScanContext, SourceAdapter, SourceListResult, SourceSession } from '../types.js';
import {
  anthropicBlocks,
  dirExists,
  editorGlobalStorageDirs,
  fileExists,
  firstNonEmpty,
  isRecord,
  makeTitle,
  str,
  toMs,
} from './common.js';

interface ClineLocator {
  historyFile: string;
}

interface ClineVariant {
  id: Extract<ImportSourceId, 'cline' | 'roocode' | 'kilocode'>;
  label: string;
  extensionIds: readonly string[];
  extraTaskRoots?: (homeDir: string) => string[];
}

const EDITOR_PRODUCTS = ['Code', 'Code - Insiders', 'Cursor', 'Windsurf', 'VSCodium'] as const;

interface HistoryMeta {
  title: string;
  cwd: string | null;
  ts: number;
}

async function readTaskHistoryIndex(extDir: string): Promise<Map<string, HistoryMeta>> {
  const out = new Map<string, HistoryMeta>();
  const raw = await fsp.readFile(path.join(extDir, 'state', 'taskHistory.json'), 'utf8').catch(() => '');
  if (!raw) return out;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return out;
    for (const item of parsed) {
      if (!isRecord(item)) continue;
      const id = str(item.id).trim();
      if (!id) continue;
      out.set(id, {
        title: firstNonEmpty(item.task, item.title),
        cwd: firstNonEmpty(item.cwdOnTaskInitialization, item.workspace, item.cwd) || null,
        ts: toMs(item.ts ?? item.updatedAt),
      });
    }
  } catch { /* ignore */ }
  return out;
}

async function readTaskMetadataCwd(taskDir: string): Promise<string | null> {
  const raw = await fsp.readFile(path.join(taskDir, 'task_metadata.json'), 'utf8').catch(() => '');
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!isRecord(parsed)) return null;
    const direct = firstNonEmpty(parsed.cwd, parsed.workspace, parsed.workspacePath);
    if (direct) return direct;
    const files = Array.isArray(parsed.files_in_context) ? parsed.files_in_context : [];
    for (const f of files) {
      if (isRecord(f) && typeof f.path === 'string' && path.isAbsolute(f.path)) {
        return path.dirname(f.path);
      }
    }
  } catch { /* ignore */ }
  return null;
}

function unwrapTaskTag(text: string): string {
  const m = text.match(/<task>\s*([\s\S]*?)\s*<\/task>/i);
  return m?.[1]?.trim() || text;
}

function makeClineAdapter(variant: ClineVariant): SourceAdapter {
  async function list(ctx: ScanContext): Promise<SourceListResult> {
    const sessions: SourceSession[] = [];
    const seen = new Set<string>();
    let unreadableCount = 0;

    const extRoots: Array<{ tasksDir: string; stateRoot: string }> = [];
    for (const gs of editorGlobalStorageDirs(ctx.homeDir, EDITOR_PRODUCTS)) {
      for (const extId of variant.extensionIds) {
        const extDir = path.join(gs, extId);
        extRoots.push({ tasksDir: path.join(extDir, 'tasks'), stateRoot: extDir });
      }
    }
    for (const tasksDir of variant.extraTaskRoots?.(ctx.homeDir) ?? []) {
      extRoots.push({ tasksDir, stateRoot: path.dirname(tasksDir) });
    }

    for (const { tasksDir, stateRoot } of extRoots) {
      if (!(await dirExists(tasksDir))) continue;
      const historyIndex = await readTaskHistoryIndex(stateRoot);
      const entries = await fsp.readdir(tasksDir, { withFileTypes: true }).catch(() => []);
      for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        const taskId = entry.name;
        if (seen.has(taskId)) continue;
        const taskDir = path.join(tasksDir, taskId);
        const historyFile = path.join(taskDir, 'api_conversation_history.json');
        const stat = await fsp.stat(historyFile).catch(() => null);
        if (!stat?.isFile() || stat.size === 0 || stat.size > 64 * 1024 * 1024) continue;
        try {
          const raw = await fsp.readFile(historyFile, 'utf8');
          const arr = JSON.parse(raw) as unknown;
          if (!Array.isArray(arr) || arr.length === 0) continue;
          const idxMeta = historyIndex.get(taskId);
          let title = idxMeta?.title ? makeTitle(unwrapTaskTag(idxMeta.title), '') : '';
          if (!title) {
            for (const msg of arr) {
              if (!isRecord(msg) || msg.role !== 'user') continue;
              const normalized = anthropicBlocks('user', msg.content, 'h', 0);
              const first = normalized.find((m) => m.role === 'user' && typeof m.content === 'string' && m.content.trim());
              if (first) {
                title = makeTitle(unwrapTaskTag(first.content as string), '');
                if (title) break;
              }
            }
          }
          if (!title) continue;
          const cwd = idxMeta?.cwd || await readTaskMetadataCwd(taskDir);
          const createdAt = toMs(taskId) || idxMeta?.ts || Math.floor(stat.mtimeMs);
          seen.add(taskId);
          sessions.push({
            source: variant.id,
            sourceSessionId: taskId,
            title,
            cwd,
            createdAt: Math.min(createdAt, Math.floor(stat.mtimeMs)),
            updatedAt: Math.max(idxMeta?.ts ?? 0, Math.floor(stat.mtimeMs)),
            archived: false,
            sizeBytes: stat.size,
            locator: JSON.stringify({ historyFile } satisfies ClineLocator),
            dialogue: !cwd,
          });
        } catch {
          unreadableCount += 1;
        }
      }
    }
    return { sessions, internalCount: 0, unreadableCount };
  }

  async function* read(session: SourceSession, ctx: ReadContext): AsyncIterable<NormalizedMessage> {
    const { historyFile } = JSON.parse(session.locator) as ClineLocator;
    if (!(await fileExists(historyFile))) return;
    const raw = await fsp.readFile(historyFile, 'utf8');
    ctx.onBytes?.(Buffer.byteLength(raw));
    const arr = JSON.parse(raw) as unknown;
    if (!Array.isArray(arr)) return;
    let clock = session.createdAt;
    for (let i = 0; i < arr.length; i++) {
      if (ctx.signal?.aborted) return;
      const msg = arr[i];
      if (!isRecord(msg)) continue;
      const role = msg.role === 'user' ? 'user' : msg.role === 'assistant' ? 'assistant' : null;
      if (!role) continue;
      const ts = toMs(msg.ts ?? msg.timestamp) || clock;
      clock = Math.max(clock, ts);
      for (const normalized of anthropicBlocks(role, msg.content, String(i), clock)) {
        if (normalized.role === 'user' && typeof normalized.content === 'string') {
          const text = unwrapTaskTag(normalized.content);
          if (!text.trim() && !normalized.images?.length) continue;
          yield { ...normalized, content: text };
        } else {
          yield normalized;
        }
      }
    }
  }

  return { id: variant.id, label: variant.label, list, read };
}

export const clineAdapter = makeClineAdapter({
  id: 'cline',
  label: 'Cline',
  extensionIds: ['saoudrizwan.claude-dev'],
  extraTaskRoots: (homeDir) => [path.join(homeDir, '.cline', 'data', 'tasks')],
});

export const roocodeAdapter = makeClineAdapter({
  id: 'roocode',
  label: 'Roo Code',
  extensionIds: ['rooveterinaryinc.roo-cline'],
});

export const kilocodeAdapter = makeClineAdapter({
  id: 'kilocode',
  label: 'Kilo Code',
  extensionIds: ['kilocode.kilo-code'],
});

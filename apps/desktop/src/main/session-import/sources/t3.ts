/**
 * T3 Code 来源适配器（换引擎续做，支持底层原生会话跨源去重）。
 *
 * - 数据源：`$T3CODE_HOME/userdata/statev2.sqlite`（缺省 `~/.t3/userdata/statev2.sqlite`，
 *   兼容旧版 `state.sqlite`），通过 `withSqliteSnapshot` 只读快照打开，不与运行中的 T3 抢锁；
 * - 表：`projection_projects`（精确 `workspace_root`）、`orchestration_v2_projection_threads`、
 *   `provider_session_runtime`（`resume_cursor_json`）、`orchestration_v2_projection_turn_items`；
 * - 去重：T3 自己从外部导入的 `import:<provider>:<id>` 与底层原生已落盘会话按 `underlyingNativeKey`
 *   交由扫描层跨源去重，保留原生续做能力、避免重复列出，同时补录 T3 独有记录。
 */

import path from 'node:path';

import type { NormalizedMessage, ReadContext, ScanContext, SourceAdapter, SourceListResult, SourceSession } from '../types.js';
import {
  cleanUserText,
  envDir,
  fileExists,
  firstNonEmpty,
  hasCindyInjection,
  isCindyToolName,
  isRecord,
  makeTitle,
  str,
  stringifyOutput,
  toMs,
  withSqliteSnapshot,
} from './common.js';

interface T3Locator {
  dbPath: string;
  threadId: string;
}

function t3DbPaths(homeDir: string): string[] {
  const root = envDir('T3CODE_HOME', homeDir) ?? path.join(homeDir, '.t3');
  return [
    path.join(root, 'userdata', 'statev2.sqlite'),
    path.join(root, 'userdata', 'state.sqlite'),
    path.join(root, 'statev2.sqlite'),
  ];
}

function mapProviderToSource(provider: string): 'claude' | 'codex' | 'pi' | 'opencode' | null {
  const p = provider.trim().toLowerCase();
  if (p === 'claudeagent' || p === 'claude' || p === 'claude-code') return 'claude';
  if (p === 'codex' || p === 'openai-codex') return 'codex';
  if (p === 'pi') return 'pi';
  if (p === 'opencode') return 'opencode';
  return null;
}

function extractUnderlyingNativeKey(
  threadId: string,
  providerName: string,
  activeProviderThreadId: string,
  resumeCursorJson: string,
): string | undefined {
  // 1. T3 从外部工具导入的线程：`import:claudeAgent:<uuid>`
  const impMatch = /^import:([^:]+):([^\s]+)$/.exec(threadId);
  if (impMatch) {
    const src = mapProviderToSource(impMatch[1]!);
    const id = impMatch[2]!;
    if (src && id) return `${src}:${src === 'codex' ? id.toLowerCase() : id}`;
  }
  const src = mapProviderToSource(providerName);
  if (!src) return undefined;

  // 2. provider_session_runtime.resume_cursor_json 里的真实原生编号
  if (resumeCursorJson) {
    try {
      const parsed = JSON.parse(resumeCursorJson) as unknown;
      if (isRecord(parsed)) {
        const resumeId = firstNonEmpty(parsed.resume, parsed.sessionId, parsed.nativeThreadId, parsed.conversationId);
        if (resumeId && !resumeId.startsWith('pending:') && !resumeId.startsWith('import:')) {
          return `${src}:${src === 'codex' ? resumeId.toLowerCase() : resumeId}`;
        }
      }
    } catch { /* ignore */ }
  }

  // 3. active_provider_thread_id 末尾的 `native-thread:<id>`（排除 pending:...）
  const nativeIdx = activeProviderThreadId.lastIndexOf(':native-thread:');
  if (nativeIdx >= 0) {
    const rawId = decodeURIComponent(activeProviderThreadId.slice(nativeIdx + ':native-thread:'.length));
    if (rawId && !rawId.startsWith('pending:')) {
      return `${src}:${src === 'codex' ? rawId.toLowerCase() : rawId}`;
    }
  }
  return undefined;
}

function parseJsonObj(raw: unknown): Record<string, unknown> {
  if (typeof raw !== 'string' || !raw) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    return isRecord(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

async function list(ctx: ScanContext): Promise<SourceListResult> {
  const sessions: SourceSession[] = [];
  const seen = new Set<string>();
  let unreadableCount = 0;

  for (const dbPath of t3DbPaths(ctx.homeDir)) {
    if (!(await fileExists(dbPath))) continue;
    try {
      await withSqliteSnapshot(dbPath, (db) => {
        const hasThreads = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='orchestration_v2_projection_threads'").get();
        const hasItems = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='orchestration_v2_projection_turn_items'").get();
        if (!hasThreads || !hasItems) return;

        const projects = new Map<string, string>();
        const hasProjects = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='projection_projects'").get();
        if (hasProjects) {
          for (const row of db.prepare('SELECT project_id, workspace_root FROM projection_projects').all() as Array<Record<string, unknown>>) {
            const pid = str(row.project_id);
            const root = str(row.workspace_root).trim();
            if (pid && root) projects.set(pid, root);
          }
        }

        const runtimes = new Map<string, { providerName: string; resumeCursorJson: string }>();
        const hasRuntime = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='provider_session_runtime'").get();
        if (hasRuntime) {
          for (const row of db.prepare('SELECT thread_id, provider_name, resume_cursor_json FROM provider_session_runtime').all() as Array<Record<string, unknown>>) {
            const tid = str(row.thread_id);
            if (tid) {
              runtimes.set(tid, {
                providerName: str(row.provider_name),
                resumeCursorJson: str(row.resume_cursor_json),
              });
            }
          }
        }

        const rows = db.prepare(`
          SELECT
            t.thread_id,
            t.project_id,
            t.title,
            t.default_provider,
            t.active_provider_thread_id,
            t.created_at,
            t.updated_at,
            t.archived_at,
            t.deleted_at,
            COUNT(i.turn_item_id) AS item_count,
            COALESCE(SUM(LENGTH(i.payload_json)), 0) AS total_bytes
          FROM orchestration_v2_projection_threads t
          LEFT JOIN orchestration_v2_projection_turn_items i
            ON i.thread_id = t.thread_id
            AND i.type IN ('user_message', 'assistant_message')
          WHERE t.deleted_at IS NULL
          GROUP BY t.thread_id
        `).all() as Array<Record<string, unknown>>;

        const sampleStmt = db.prepare(`
          SELECT type, payload_json
          FROM orchestration_v2_projection_turn_items
          WHERE thread_id = ? AND type IN ('user_message', 'dynamic_tool')
          ORDER BY ordinal ASC, rowid ASC
          LIMIT 24
        `);

        for (const row of rows) {
          const threadId = str(row.thread_id).trim();
          if (!threadId || seen.has(threadId) || Number(row.item_count ?? 0) === 0) continue;
          const rt = runtimes.get(threadId);
          const provider = firstNonEmpty(rt?.providerName, row.default_provider);
          const underlyingNativeKey = extractUnderlyingNativeKey(
            threadId,
            provider,
            str(row.active_provider_thread_id),
            rt?.resumeCursorJson ?? '',
          );

          let firstUser = '';
          let ranByCindy = false;
          for (const item of sampleStmt.all(threadId) as Array<Record<string, unknown>>) {
            const payload = parseJsonObj(item.payload_json);
            if (item.type === 'user_message') {
              const rawText = str(payload.text);
              if (!ranByCindy && hasCindyInjection(rawText)) ranByCindy = true;
              if (!firstUser && rawText.trim()) firstUser = makeTitle(rawText, '');
            } else if (item.type === 'dynamic_tool' && !ranByCindy && isCindyToolName(str(payload.toolName))) {
              ranByCindy = true;
            }
          }

          const title = makeTitle(str(row.title), '') || firstUser || 'T3 Code';
          const cwd = projects.get(str(row.project_id)) ?? null;
          const updatedAt = toMs(row.updated_at) || toMs(row.created_at) || Date.now();
          const createdAt = toMs(row.created_at) || updatedAt;
          const safeId = threadId.replace(/\s+/g, '_');
          seen.add(threadId);
          sessions.push({
            source: 't3',
            sourceSessionId: safeId,
            title,
            cwd,
            createdAt: Math.min(createdAt, updatedAt),
            updatedAt,
            archived: row.archived_at !== null && row.archived_at !== undefined && str(row.archived_at) !== '',
            sizeBytes: Math.max(1024, Number(row.total_bytes ?? 0)),
            locator: JSON.stringify({ dbPath, threadId } satisfies T3Locator),
            dialogue: !cwd,
            ...(ranByCindy ? { ranByCindy: true } : {}),
            ...(underlyingNativeKey ? { underlyingNativeKey } : {}),
          });
        }
      });
    } catch {
      unreadableCount += 1;
    }
  }

  return { sessions, internalCount: 0, unreadableCount };
}

async function* read(session: SourceSession, ctx: ReadContext): AsyncIterable<NormalizedMessage> {
  const { dbPath, threadId } = JSON.parse(session.locator) as T3Locator;
  const rows = await withSqliteSnapshot(dbPath, (db) => {
    return db.prepare(`
      SELECT turn_item_id, type, updated_at, payload_json
      FROM orchestration_v2_projection_turn_items
      WHERE thread_id = ?
      ORDER BY ordinal ASC, rowid ASC
    `).all(threadId) as Array<Record<string, unknown>>;
  });
  if (!rows) return;
  let bytes = 0;
  let seq = 0;
  for (const row of rows) {
    if (ctx.signal?.aborted) return;
    const raw = str(row.payload_json);
    bytes += raw.length;
    ctx.onBytes?.(bytes);
    const payload = parseJsonObj(raw);
    const type = str(row.type);
    const id = firstNonEmpty(row.turn_item_id, payload.id) || `t3-${seq++}`;
    const createdAt = toMs(payload.startedAt ?? payload.completedAt ?? payload.updatedAt ?? row.updated_at);

    if (type === 'user_message') {
      const text = cleanUserText(str(payload.text)).trim();
      if (text) yield { key: `${id}-u`, role: 'user', content: text, createdAt };
    } else if (type === 'assistant_message') {
      const text = str(payload.text).trim();
      if (text) yield { key: `${id}-a`, role: 'assistant', content: text, createdAt };
    } else if (type === 'reasoning') {
      const text = str(payload.text).trim();
      if (text) yield { key: `${id}-th`, role: 'thinking', content: { text, durationMs: 0, isRedacted: false }, createdAt };
    } else if (type === 'command_execution') {
      const toolUseId = id;
      yield {
        key: `${id}-tu`,
        role: 'tool_use',
        content: { toolUseId, toolName: 'Bash', input: payload.input ?? { title: str(payload.title) } },
        toolUseId,
        createdAt,
      };
      const outText = stringifyOutput(payload.output);
      if (outText) yield { key: `${id}-tr`, role: 'tool_result', content: outText, toolUseId, createdAt };
    } else if (type === 'file_change') {
      const toolUseId = id;
      yield {
        key: `${id}-tu`,
        role: 'tool_use',
        content: { toolUseId, toolName: 'Edit', input: { file_path: str(payload.fileName) || str(payload.title) } },
        toolUseId,
        createdAt,
      };
      const diff = str(payload.diffStr);
      if (diff) yield { key: `${id}-tr`, role: 'tool_result', content: diff, toolUseId, createdAt };
    } else if (type === 'dynamic_tool') {
      const toolUseId = id;
      yield {
        key: `${id}-tu`,
        role: 'tool_use',
        content: { toolUseId, toolName: firstNonEmpty(payload.toolName, payload.title) || 'tool', input: payload.input ?? null },
        toolUseId,
        createdAt,
      };
      const outText = stringifyOutput(payload.output);
      if (outText) yield { key: `${id}-tr`, role: 'tool_result', content: outText, toolUseId, createdAt };
    }
  }
}

export const t3Adapter: SourceAdapter = { id: 't3', label: 'T3 Code', list, read };

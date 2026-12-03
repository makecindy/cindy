/**
 * Orca（Stably AI 桌面端）来源适配器（换引擎续做，支持底层原生会话跨源去重）。
 *
 * - 通过 Orca worktree 跑的 Claude / Codex / OpenCode / Pi CLI 会话已直接落盘在原生目录；
 *   本适配器补充读取 Orca 桌面端内部 SQLite（`agent-session-journal.db`、`agent-session-domain.db`、
 *   `ai-vault/session-search.sqlite`），只读快照访问，不与运行中的 Orca 抢锁；
 * - 提取底层 provider/session ID 填入 `underlyingNativeKey`，由扫描层自动跨源去重，只补录 Orca 独有会话或借用其干净标题。
 */

import path from 'node:path';

import type Database from 'better-sqlite3';

import type { NormalizedMessage, ReadContext, ScanContext, SourceAdapter, SourceListResult, SourceSession } from '../types.js';
import {
  cleanUserText,
  dirExists,
  envDir,
  fileExists,
  firstNonEmpty,
  hasCindyInjection,
  isRecord,
  makeTitle,
  parseMaybeJson,
  str,
  stringifyOutput,
  toMs,
  withSqliteSnapshot,
} from './common.js';

interface OrcaLocator {
  dbPath: string;
  sessionTable: string;
  messageTable: string;
  sessionIdCol: string;
  msgSessionFk: string;
  sessionId: string;
}

function orcaDataDirs(homeDir: string): string[] {
  const dirs = new Set<string>();
  const env = envDir('ORCA_DATA_DIR', homeDir);
  if (env) dirs.add(env);
  if (process.platform === 'darwin') {
    dirs.add(path.join(homeDir, 'Library', 'Application Support', 'orca'));
    dirs.add(path.join(homeDir, 'Library', 'Application Support', 'Orca'));
  } else if (process.platform === 'win32') {
    const appData = envDir('APPDATA', homeDir) ?? path.join(homeDir, 'AppData', 'Roaming');
    dirs.add(path.join(appData, 'orca'));
    dirs.add(path.join(appData, 'Orca'));
  } else {
    const cfg = envDir('XDG_CONFIG_HOME', homeDir) ?? path.join(homeDir, '.config');
    dirs.add(path.join(cfg, 'orca'));
  }
  return [...dirs];
}

const DB_REL_PATHS = [
  'agent-session-journal.db',
  'agent-session-domain.db',
  path.join('ai-vault', 'session-search.sqlite'),
];

function mapUnderlyingKey(provider: string, nativeId: string): string | undefined {
  const id = nativeId.trim();
  if (!id) return undefined;
  const p = provider.trim().toLowerCase();
  if (p.includes('claude')) return `claude:${id}`;
  if (p.includes('codex')) return `codex:${id.toLowerCase()}`;
  if (p === 'pi') return `pi:${id}`;
  if (p.includes('opencode')) return `opencode:${id}`;
  return undefined;
}

interface DiscoveredTables {
  sessionTable: string;
  sessionCols: Set<string>;
  sessionIdCol: string;
  messageTable: string;
  messageCols: Set<string>;
  msgSessionFk: string;
}

function tableColumns(db: Database.Database, name: string): Set<string> {
  return new Set((db.prepare(`PRAGMA table_info("${name.replace(/"/g, '""')}")`).all() as Array<{ name: string }>).map((c) => c.name));
}

function discoverOrcaSchema(db: Database.Database): DiscoveredTables | null {
  const tables = (db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as Array<{ name: string }>).map((r) => r.name);
  const sessionCandidates = ['sessions', 'agent_sessions', 'chat_sessions', 'threads'];
  const messageCandidates = ['messages', 'session_messages', 'agent_messages', 'events', 'journal_entries', 'turn_items'];
  const sessionTable = sessionCandidates.find((t) => tables.includes(t));
  const messageTable = messageCandidates.find((t) => tables.includes(t));
  if (!sessionTable || !messageTable) return null;
  const sessionCols = tableColumns(db, sessionTable);
  const messageCols = tableColumns(db, messageTable);
  const sessionIdCol = ['id', 'session_id', 'thread_id'].find((c) => sessionCols.has(c));
  const msgSessionFk = ['session_id', 'thread_id', 'agent_session_id'].find((c) => messageCols.has(c));
  if (!sessionIdCol || !msgSessionFk) return null;
  return { sessionTable, sessionCols, sessionIdCol, messageTable, messageCols, msgSessionFk };
}

function pickCol(cols: Set<string>, names: string[]): string | null {
  return names.find((n) => cols.has(n)) ?? null;
}

function parseOrcaRow(row: Record<string, unknown>, seq: number): NormalizedMessage[] {
  const roleRaw = firstNonEmpty(row.role, row.sender, row.type, row.kind).toLowerCase();
  const createdAt = toMs(row.created_at ?? row.timestamp ?? row.updated_at);
  const id = firstNonEmpty(row.id, row.event_id, row.message_id) || `orca-${seq}`;
  const rawPayload = row.content ?? row.payload ?? row.payload_json ?? row.body ?? row.text;
  const parsed = parseMaybeJson(rawPayload);

  if (roleRaw === 'tool_use' || roleRaw === 'tool_call') {
    const obj = isRecord(parsed) ? parsed : {};
    const toolUseId = firstNonEmpty(obj.id, obj.toolUseId, obj.tool_call_id, row.tool_use_id) || id;
    return [{
      key: `${id}-tu`,
      role: 'tool_use',
      content: { toolUseId, toolName: firstNonEmpty(obj.name, obj.toolName, row.tool_name) || 'tool', input: obj.input ?? obj.arguments ?? null },
      toolUseId,
      createdAt,
    }];
  }
  if (roleRaw === 'tool_result' || roleRaw === 'tool_output') {
    const obj = isRecord(parsed) ? parsed : {};
    const toolUseId = firstNonEmpty(obj.tool_use_id, obj.toolUseId, row.tool_use_id);
    const text = stringifyOutput(obj.output ?? obj.content ?? parsed);
    return toolUseId && text ? [{ key: `${id}-tr`, role: 'tool_result', content: text, toolUseId, createdAt }] : [];
  }
  if (roleRaw === 'thinking' || roleRaw === 'reasoning') {
    const text = stringifyOutput(parsed).trim();
    return text ? [{ key: `${id}-th`, role: 'thinking', content: { text, durationMs: 0, isRedacted: false }, createdAt }] : [];
  }
  const role = roleRaw.includes('user') || roleRaw === 'human'
    ? 'user'
    : roleRaw.includes('assistant') || roleRaw.includes('model') || roleRaw === 'agent'
      ? 'assistant'
      : null;
  if (!role) return [];
  const rawText = isRecord(parsed)
    ? firstNonEmpty(parsed.text, parsed.content, parsed.message) || stringifyOutput(parsed)
    : stringifyOutput(parsed);
  const text = role === 'user' ? cleanUserText(rawText).trim() : rawText.trim();
  return text ? [{ key: `${id}-${role[0]}`, role, content: text, createdAt }] : [];
}

async function list(ctx: ScanContext): Promise<SourceListResult> {
  const byId = new Map<string, SourceSession>();
  let unreadableCount = 0;

  for (const dir of orcaDataDirs(ctx.homeDir)) {
    if (!(await dirExists(dir))) continue;
    for (const rel of DB_REL_PATHS) {
      const dbPath = path.join(dir, rel);
      if (!(await fileExists(dbPath))) continue;
      try {
        await withSqliteSnapshot(dbPath, (db) => {
          const schema = discoverOrcaSchema(db);
          if (!schema) return;
          const { sessionTable, sessionCols, sessionIdCol, messageTable, msgSessionFk } = schema;
          const rows = db.prepare(`SELECT * FROM "${sessionTable}"`).all() as Array<Record<string, unknown>>;
          const msgCountStmt = db.prepare(`SELECT COUNT(*) AS cnt FROM "${messageTable}" WHERE "${msgSessionFk}" = ?`);
          const firstMsgStmt = db.prepare(`SELECT * FROM "${messageTable}" WHERE "${msgSessionFk}" = ? ORDER BY rowid ASC LIMIT 12`);

          const titleCol = pickCol(sessionCols, ['title', 'name', 'summary']);
          const cwdCol = pickCol(sessionCols, ['working_dir', 'worktree_path', 'cwd', 'workspace_path', 'repo_path']);
          const providerCol = pickCol(sessionCols, ['provider', 'agent', 'agent_kind', 'harness', 'cli']);
          const nativeIdCol = pickCol(sessionCols, ['native_session_id', 'provider_session_id', 'cli_session_id', 'external_session_id', 'sdk_session_id']);
          const createdCol = pickCol(sessionCols, ['created_at', 'started_at']);
          const updatedCol = pickCol(sessionCols, ['updated_at', 'last_activity_at', 'modified_at']);
          const archivedCol = pickCol(sessionCols, ['archived', 'archived_at', 'is_archived']);

          for (const row of rows) {
            const rawId = str(row[sessionIdCol]).trim();
            if (!rawId) continue;
            const cnt = Number((msgCountStmt.get(rawId) as { cnt?: number } | undefined)?.cnt ?? 0);
            if (cnt === 0) continue;

            const safeId = rawId.replace(/\s+/g, '_');
            const sampleRows = firstMsgStmt.all(rawId) as Array<Record<string, unknown>>;
            let firstUser = '';
            let ranByCindy = false;
            let estimatedBytes = 0;
            sampleRows.forEach((m, idx) => {
              const rawText = stringifyOutput(m.content ?? m.payload ?? m.payload_json ?? m.body ?? m.text);
              estimatedBytes += rawText.length;
              if (!ranByCindy && hasCindyInjection(rawText)) ranByCindy = true;
              if (!firstUser) {
                const parsed = parseOrcaRow(m, idx);
                const u = parsed.find((x) => x.role === 'user' && typeof x.content === 'string');
                if (u) firstUser = makeTitle(u.content as string, '');
              }
            });

            const title = makeTitle(titleCol ? str(row[titleCol]) : '', '') || firstUser || 'Orca';
            const cwd = (cwdCol ? str(row[cwdCol]).trim() : '') || null;
            const updatedAt = toMs(updatedCol ? row[updatedCol] : 0) || toMs(createdCol ? row[createdCol] : 0) || Date.now();
            const createdAt = toMs(createdCol ? row[createdCol] : 0) || updatedAt;
            const underlyingNativeKey = providerCol && nativeIdCol
              ? mapUnderlyingKey(str(row[providerCol]), str(row[nativeIdCol]))
              : undefined;
            const prev = byId.get(safeId);
            if (prev && prev.updatedAt >= updatedAt) continue;

            byId.set(safeId, {
              source: 'orca',
              sourceSessionId: safeId,
              title,
              cwd,
              createdAt: Math.min(createdAt, updatedAt),
              updatedAt,
              archived: archivedCol ? Boolean(row[archivedCol]) : false,
              sizeBytes: Math.max(1024, Math.floor((estimatedBytes / Math.max(1, sampleRows.length)) * cnt)),
              locator: JSON.stringify({ dbPath, sessionTable, messageTable, sessionIdCol, msgSessionFk, sessionId: rawId } satisfies OrcaLocator),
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
  }

  return { sessions: [...byId.values()], internalCount: 0, unreadableCount };
}

async function* read(session: SourceSession, ctx: ReadContext): AsyncIterable<NormalizedMessage> {
  const loc = JSON.parse(session.locator) as OrcaLocator;
  const rows = await withSqliteSnapshot(loc.dbPath, (db) => {
    return db.prepare(`SELECT * FROM "${loc.messageTable}" WHERE "${loc.msgSessionFk}" = ? ORDER BY rowid ASC`).all(loc.sessionId) as Array<Record<string, unknown>>;
  });
  if (!rows) return;
  let bytes = 0;
  for (let i = 0; i < rows.length; i++) {
    if (ctx.signal?.aborted) return;
    const row = rows[i]!;
    bytes += stringifyOutput(row.content ?? row.payload ?? row.payload_json ?? row.body ?? row.text).length;
    ctx.onBytes?.(bytes);
    for (const msg of parseOrcaRow(row, i)) yield msg;
  }
}

export const orcaAdapter: SourceAdapter = { id: 'orca', label: 'Orca', list, read };

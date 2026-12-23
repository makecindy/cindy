import type { EmbeddingService } from '../embedding-host';
import type { createLogger } from '../logger';
import type { DbClient } from '../localDb/client/DbClient';
import type { Message, MessageRole } from '../../renderer/lib/ccAgent.types';
import { isSyntheticTriggerText } from '../../shared/interruptedTurn.js';

const SOURCE = 'chat';

export const CHAT_EMBED_MODEL_ID = 'voyage/voyage-4';
export const CHAT_VEC_TABLE = 'chat_messages_vec_v1';
export const CHAT_EMBED_DIM = 1024;

const MODEL_ID = CHAT_EMBED_MODEL_ID;
const VEC_TABLE = CHAT_VEC_TABLE;
const DIM = CHAT_EMBED_DIM;
const CUTOFF_KEY = 'chat_embedding_started_at';

const EMBED_ROLES: ReadonlySet<MessageRole> = new Set([
  'user',
  'assistant',
  'ask_user',
  'plan_review',
] as const);

const MAX_TEXT_BYTES = 30 * 1024;

export interface ChatHistoryEmbedderDeps {
  service: EmbeddingService;
  getDbClient: () => DbClient;
  log: ReturnType<typeof createLogger>;
}

let _deps: ChatHistoryEmbedderDeps | null = null;
let _enabled = false;
let _cutoffMs: number | null = null;
let _cutoffLoaded = false;

export function setupChatHistoryEmbedder(deps: ChatHistoryEmbedderDeps): void {
  _deps = deps;

  deps.service.registerVecTable({
    vecTable: VEC_TABLE,
    source: SOURCE,
    modelId: MODEL_ID,
    dim: DIM,
    notes: 'chat 消息默认 embedding 表 (1024d voyage-4)',
  });

  deps.service.registerProvider({
    source: SOURCE,
    isPaused: () => !_enabled,
    getTextsForJobs: async (jobs) => {
      if (jobs.length === 0) return [];
      const placeholders = jobs.map(() => '?').join(',');
      const rows = await deps.getDbClient().query<{
        id: string;
        role: string;
        content: string;
        rewind_at: number | null;
      }>(
        `SELECT id, role, content, rewind_at
           FROM messages
          WHERE id IN (${placeholders})`,
        jobs.map((j) => j.sourceId),
      );
      const byId = new Map(rows.map((r) => [r.id, r]));
      return jobs.map((j) => {
        const r = byId.get(j.sourceId);
        if (!r || r.rewind_at !== null) return { rowid: j.rowid, text: null };
        const text = extractEmbedText(r.role as MessageRole, r.content);
        return { rowid: j.rowid, text };
      });
    },
  });

  deps.log.info(
    JSON.stringify({
      event: 'chatHistoryEmbedder.setup',
      source: SOURCE,
      vecTable: VEC_TABLE,
      modelId: MODEL_ID,
    }),
  );
}

export function setChatEmbeddingEnabled(enabled: boolean): void {
  if (!_deps) {
    _enabled = enabled;
    return;
  }
  const wasEnabled = _enabled;
  _enabled = enabled;
  if (enabled && !wasEnabled) {
    void ensureCutoff();
  }
  _deps.log.info(
    JSON.stringify({
      event: 'chatHistoryEmbedder.setEnabled',
      enabled,
      cutoffMs: _cutoffMs,
    }),
  );
}

export function isChatEmbeddingEnabled(): boolean {
  return _enabled;
}

export async function onMessageCreated(msg: Message): Promise<void> {
  if (!_enabled || !_deps) return;
  try {
    const cutoff = await readCutoff();
    if (cutoff === null) return;
    const createdAtMs =
      typeof msg.createdAt === 'number'
        ? msg.createdAt
        : Date.parse(msg.createdAt);
    if (!Number.isFinite(createdAtMs) || createdAtMs < cutoff) return;
    if (!EMBED_ROLES.has(msg.role)) return;
    const text = extractEmbedText(msg.role, msg.content);
    if (text === null) return;
    const byteLen = Buffer.byteLength(text, 'utf-8');
    if (byteLen > MAX_TEXT_BYTES) {
      _deps.log.info(
        JSON.stringify({
          event: 'chatHistoryEmbedder.skip.tooLarge',
          messageId: msg.id,
          role: msg.role,
          bytes: byteLen,
        }),
      );
      return;
    }
    await _deps.service.enqueueJobs({
      source: SOURCE,
      items: [
        {
          sourceId: msg.id,
          modelId: MODEL_ID,
          vecTable: VEC_TABLE,
        },
      ],
    });
  } catch (err) {
    _deps.log.warn(
      JSON.stringify({
        event: 'chatHistoryEmbedder.onMessageCreated.error',
        messageId: msg.id,
        error: err instanceof Error ? err.message : String(err),
      }),
    );
  }
}

async function readCutoff(): Promise<number | null> {
  if (!_deps) return null;
  if (_cutoffLoaded) return _cutoffMs;
  try {
    const row = await _deps.getDbClient().queryOne<{ value: string | null }>(
      `SELECT value FROM embedding_meta WHERE key = ?`,
      [CUTOFF_KEY],
    );
    if (row && row.value) {
      const n = Number(row.value);
      _cutoffMs = Number.isFinite(n) ? n : null;
    } else {
      _cutoffMs = null;
    }
    _cutoffLoaded = true;
    return _cutoffMs;
  } catch (err) {
    _deps.log.warn(
      JSON.stringify({
        event: 'chatHistoryEmbedder.readCutoff.error',
        error: err instanceof Error ? err.message : String(err),
      }),
    );
    return null;
  }
}

async function ensureCutoff(): Promise<void> {
  if (!_deps) return;
  const existing = await readCutoff();
  if (existing !== null) return;
  const now = Date.now();
  try {
    await _deps.getDbClient().exec(
      `INSERT OR IGNORE INTO embedding_meta (key, value) VALUES (?, ?)`,
      [CUTOFF_KEY, String(now)],
    );
    _cutoffMs = now;
    _cutoffLoaded = true;
    _deps.log.info(
      JSON.stringify({
        event: 'chatHistoryEmbedder.cutoffInitialized',
        cutoffMs: now,
      }),
    );
  } catch (err) {
    _deps.log.warn(
      JSON.stringify({
        event: 'chatHistoryEmbedder.ensureCutoff.error',
        error: err instanceof Error ? err.message : String(err),
      }),
    );
  }
}

export function resetCacheForNewDb(): void {
  _cutoffMs = null;
  _cutoffLoaded = false;
  _enabled = false;
  _deps = null;
}

function extractEmbedText(role: MessageRole, content: unknown): string | null {
  const parsed = typeof content === 'string' ? tryParseJson(content) : content;
  switch (role) {
    case 'user': {
      const guard = (t: string): string | null =>
        isSyntheticTriggerText(t) ? null : nonEmpty(t);
      if (typeof parsed === 'string') return guard(parsed);
      if (parsed && typeof parsed === 'object' && 'text' in parsed) {
        const t = (parsed as { text: unknown }).text;
        return typeof t === 'string' ? guard(t) : null;
      }
      return null;
    }
    case 'assistant': {
      if (typeof parsed === 'string') return nonEmpty(parsed);
      if (Array.isArray(parsed)) {
        const parts: string[] = [];
        for (const block of parsed) {
          if (
            block &&
            typeof block === 'object' &&
            (block as { type?: unknown }).type === 'text' &&
            typeof (block as { text?: unknown }).text === 'string'
          ) {
            parts.push((block as { text: string }).text);
          }
        }
        return parts.length > 0 ? nonEmpty(parts.join('\n\n')) : null;
      }
      if (
        parsed &&
        typeof parsed === 'object' &&
        (parsed as { type?: unknown }).type === 'text' &&
        typeof (parsed as { text?: unknown }).text === 'string'
      ) {
        return nonEmpty((parsed as { text: string }).text);
      }
      return null;
    }
    case 'ask_user': {
      if (!parsed || typeof parsed !== 'object') return null;
      const qs = (parsed as { questions?: unknown }).questions;
      if (!Array.isArray(qs)) return null;
      const parts: string[] = [];
      for (const q of qs) {
        if (q && typeof q === 'object' && typeof (q as { question?: unknown }).question === 'string') {
          parts.push((q as { question: string }).question);
        }
      }
      return parts.length > 0 ? nonEmpty(parts.join('\n')) : null;
    }
    case 'plan_review': {
      if (!parsed || typeof parsed !== 'object') return null;
      const plan = (parsed as { plan?: unknown }).plan;
      return typeof plan === 'string' ? nonEmpty(plan) : null;
    }
    default:
      return null;
  }
}

function nonEmpty(s: string): string | null {
  const trimmed = s.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function tryParseJson(s: string): unknown {
  try {
    return JSON.parse(s);
  } catch {
    return s;
  }
}

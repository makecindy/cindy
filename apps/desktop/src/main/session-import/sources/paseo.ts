/**
 * Paseo 来源适配器（换引擎续做，支持底层原生会话跨源去重）。
 *
 * - 数据目录：`$PASEO_HOME`（缺省 `~/.paseo`），读取 `agents/**\/*.json` 与 `projects/workspaces.json`；
 * - Paseo 守护进程调用原生 Claude Code / Codex / OpenCode / Pi 落盘，本适配器把底层原生编号填入
 *   `underlyingNativeKey`，由扫描层自动去重（避免重复列出，并借用 Paseo 的自定义标题）；若原生文件已删除
 *   而 Paseo 仍保留完整消息记录，则直接从 Paseo 记录导入。
 */

import { promises as fsp } from 'node:fs';
import path from 'node:path';

import type { NormalizedMessage, ReadContext, ScanContext, SourceAdapter, SourceListResult, SourceSession } from '../types.js';
import {
  anthropicBlocks,
  dirExists,
  envDir,
  fileExists,
  firstNonEmpty,
  hasCindyInjection,
  isRecord,
  makeTitle,
  str,
  toMs,
  walkFiles,
} from './common.js';

interface PaseoLocator {
  file: string;
}

function paseoHomeDir(homeDir: string): string {
  return envDir('PASEO_HOME', homeDir) ?? path.join(homeDir, '.paseo');
}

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

function messagesArrayOf(doc: Record<string, unknown>): unknown[] {
  if (Array.isArray(doc.messages)) return doc.messages;
  if (Array.isArray(doc.history)) return doc.history;
  if (Array.isArray(doc.turns)) return doc.turns;
  return [];
}

async function list(ctx: ScanContext): Promise<SourceListResult> {
  const home = paseoHomeDir(ctx.homeDir);
  const agentsDir = path.join(home, 'agents');
  if (!(await dirExists(agentsDir))) return { sessions: [], internalCount: 0, unreadableCount: 0 };

  const files = await walkFiles(agentsDir, (name) => name.endsWith('.json'), { maxDepth: 4 });
  const sessions: SourceSession[] = [];
  const seen = new Set<string>();
  let unreadableCount = 0;

  for (const f of files) {
    if (f.size === 0 || f.size > 32 * 1024 * 1024) continue;
    try {
      const raw = await fsp.readFile(f.file, 'utf8');
      const doc = JSON.parse(raw) as unknown;
      if (!isRecord(doc)) continue;

      const id = firstNonEmpty(doc.id, doc.agentId, path.basename(f.file, '.json')).replace(/\s+/g, '_');
      if (!id || seen.has(id)) continue;

      const provider = firstNonEmpty(doc.provider, doc.agent, doc.harness, doc.runtime);
      const nativeId = firstNonEmpty(
        doc.nativeSessionId,
        doc.providerSessionId,
        doc.sessionId,
        doc.threadId,
        isRecord(doc.session) ? firstNonEmpty(doc.session.id, doc.session.sessionId) : '',
      );
      const underlyingNativeKey = mapUnderlyingKey(provider, nativeId);
      const msgs = messagesArrayOf(doc);

      // 只有元数据（无内嵌消息）的记录，仅当能关联到底层原生键时作为标题/去重元数据参与合并。
      if (msgs.length === 0 && !underlyingNativeKey) continue;

      let firstUser = '';
      let ranByCindy = false;
      for (const m of msgs) {
        if (!isRecord(m)) continue;
        if (m.role !== 'user') continue;
        const norm = anthropicBlocks('user', m.content ?? m.text, 'h', 0);
        const text = norm.find((x) => x.role === 'user' && typeof x.content === 'string')?.content as string | undefined;
        if (text) {
          if (hasCindyInjection(text)) ranByCindy = true;
          if (!firstUser) firstUser = makeTitle(text, '');
          if (firstUser && ranByCindy) break;
        }
      }

      const title = makeTitle(firstNonEmpty(doc.title, doc.name, doc.label), '') || firstUser || 'Paseo';
      const cwd = firstNonEmpty(doc.cwd, doc.workingDir, doc.worktreePath, doc.workspacePath) || null;
      const createdAt = toMs(doc.createdAt ?? doc.created_at) || Math.floor(f.mtimeMs);
      const updatedAt = Math.max(toMs(doc.updatedAt ?? doc.updated_at), Math.floor(f.mtimeMs));
      seen.add(id);

      // 仅元数据无内嵌消息的条目只在底层原生记录存在时才去重/借标题，不能作为独立可导入项。
      if (msgs.length === 0 && underlyingNativeKey) {
        sessions.push({
          source: 'paseo',
          sourceSessionId: id,
          title,
          cwd,
          createdAt: Math.min(createdAt, updatedAt),
          updatedAt,
          archived: doc.archived === true,
          sizeBytes: f.size,
          locator: JSON.stringify({ file: f.file } satisfies PaseoLocator),
          dialogue: !cwd,
          underlyingNativeKey,
          unsupportedVersion: 'metadata-only',
        });
        continue;
      }

      sessions.push({
        source: 'paseo',
        sourceSessionId: id,
        title,
        cwd,
        createdAt: Math.min(createdAt, updatedAt),
        updatedAt,
        archived: doc.archived === true,
        sizeBytes: f.size,
        locator: JSON.stringify({ file: f.file } satisfies PaseoLocator),
        dialogue: !cwd,
        ...(ranByCindy ? { ranByCindy: true } : {}),
        ...(underlyingNativeKey ? { underlyingNativeKey } : {}),
      });
    } catch {
      unreadableCount += 1;
    }
  }

  return { sessions, internalCount: 0, unreadableCount };
}

async function* read(session: SourceSession, ctx: ReadContext): AsyncIterable<NormalizedMessage> {
  const { file } = JSON.parse(session.locator) as PaseoLocator;
  if (!(await fileExists(file))) return;
  const raw = await fsp.readFile(file, 'utf8');
  ctx.onBytes?.(Buffer.byteLength(raw));
  const doc = JSON.parse(raw) as unknown;
  if (!isRecord(doc)) return;
  const msgs = messagesArrayOf(doc);
  let clock = session.createdAt;
  for (let i = 0; i < msgs.length; i++) {
    if (ctx.signal?.aborted) return;
    const msg = msgs[i];
    if (!isRecord(msg)) continue;
    const role = msg.role === 'user' ? 'user' : msg.role === 'assistant' ? 'assistant' : null;
    if (!role) continue;
    const ts = toMs(msg.timestamp ?? msg.createdAt ?? msg.created_at) || clock;
    clock = Math.max(clock, ts);
    for (const m of anthropicBlocks(role, msg.content ?? msg.text, String(i), clock)) yield m;
  }
}

export const paseoAdapter: SourceAdapter = { id: 'paseo', label: 'Paseo', list, read };

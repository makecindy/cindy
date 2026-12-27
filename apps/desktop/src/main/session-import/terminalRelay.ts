import { createHash } from 'node:crypto';
import { lstat } from 'node:fs/promises';

import { RemoteResourceRegistryError } from '../device-link/remoteResourceRegistry.js';
import { scanTerminalSources, terminalOrigin } from './scan.js';
import { captureImportRequest, importPath } from './sessionImportOwnership.js';
import { adapterFor } from './sources/index.js';
import type { SourceSession } from './types.js';

interface Copy {
  source: string;
  origin: string;
  sessionId: string;
  fingerprint: string | null;
}

type Entry = Awaited<ReturnType<typeof scanTerminalSources>>[number];
export interface TerminalCopy {
  revision: string;
  recordId: string;
}

const digest = (...values: unknown[]) => createHash('sha256').update(JSON.stringify(values)).digest('hex');
const groupId = (entry: Entry) => digest(entry.group.groupKey).slice(0, 24);
const token = (entry: Entry) => digest(groupId(entry), entry.key).slice(0, 32);

function unavailable(): never {
  throw new RemoteResourceRegistryError('NOT_FOUND', 'Refresh terminal sessions');
}

export async function terminalRevision(source: SourceSession) {
  const { file } = JSON.parse(source.locator) as { file: string };
  const stat = await lstat(importPath(file), { bigint: true });
  if (!stat.isFile()) unavailable();
  return digest(source.source, source.sourceSessionId, source.cwd, file,
    String(stat.dev), String(stat.ino), String(stat.size), String(stat.mtimeNs), String(stat.ctimeNs));
}

async function catalog(force: boolean) {
  const request = captureImportRequest();
  const rows = await request.dbClient.query<Copy>(`
    SELECT i.source, i.source_session_id AS origin, i.session_id AS sessionId, i.source_fingerprint AS fingerprint
    FROM session_imports i JOIN sessions s ON s.id = i.session_id
    WHERE i.source IN ('codex', 'claude') AND s.status != 'deleted' AND s.hidden_at IS NULL
      AND i.status IN ('ready', 'action')
    ORDER BY i.imported_at DESC
  `);
  request.preSend();
  const copies = new Map<string, Copy[]>();
  for (const row of rows) {
    const key = `${row.source}:${terminalOrigin(row.origin)}`;
    const list = copies.get(key) ?? [];
    list.push(row);
    copies.set(key, list);
  }
  const entries = await scanTerminalSources(force, new Set(copies.keys()));
  request.preSend();
  return { entries, copies, request };
}

function matchingCopy(source: SourceSession, copies: Copy[], revision: string) {
  return copies.find(copy => copy.fingerprint === revision ||
    copy.fingerprint === `${source.sizeBytes}:${source.updatedAt}`);
}

export async function terminalResource(id: string) {
  if (!/^terminal:(projects|list:[a-f0-9]{24}|preview:[a-f0-9]{32})$/.test(id)) unavailable();
  const { entries, copies, request } = await catalog(!id.startsWith('terminal:preview:'));
  if (id === 'terminal:projects') {
    const projects = new Map<string, string>();
    for (const entry of entries) projects.set(groupId(entry), entry.group.groupName);
    const names = new Set<string>();
    const duplicates = new Set<string>();
    for (const name of projects.values()) {
      if (names.has(name)) duplicates.add(name);
      names.add(name);
    }
    return { kind: 'projects', projects: [...projects].slice(0, 1000).map(([id, name]) => ({
      id, name: duplicates.has(name) ? `${name} · ${id.slice(0, 6)}` : name,
    })) };
  }
  if (id.startsWith('terminal:list:')) {
    const selected = entries.filter(entry => groupId(entry) === id.slice('terminal:list:'.length));
    const sessions = selected.slice(0, 100).map(entry => ({
      id: token(entry), title: entry.source.title, source: entry.source.source, updatedAt: entry.source.updatedAt,
    }));
    return { kind: 'terminal', name: selected[0]?.group.groupName ?? '', sessions, total: selected.length };
  }
  const entry = entries.find(e => id === `terminal:preview:${token(e)}`);
  if (!entry) unavailable();
  const { source, key } = entry;
  const adapter = adapterFor(source.source);
  if (!adapter) unavailable();
  const revision = await terminalRevision(source);
  const messages: { role: string; text: string }[] = [];
  const signal = AbortSignal.timeout(30_000);
  for await (const msg of adapter.read(source, { cindySessionId: '', signal })) {
    request.preSend();
    if ((msg.role !== 'user' && msg.role !== 'assistant') || typeof msg.content !== 'string' || !msg.content.trim()) continue;
    const text = msg.content.length > 1500 ? msg.content.slice(0, 1500) + '…' : msg.content;
    messages.push({ role: msg.role, text });
    if (messages.length > 8) messages.shift();
  }
  if (signal.aborted || revision !== await terminalRevision(source)) unavailable();
  request.preSend();
  const previous = copies.get(key) ?? [];
  const current = matchingCopy(source, previous, revision);
  return {
    kind: 'preview', id: token(entry), revision, messages,
    sessionId: (current ?? previous[0])?.sessionId ?? null,
    changed: previous.length > 0 && !current,
  };
}

export async function resolveTerminalCopy(id: string, revision: string) {
  const { entries, copies, request } = await catalog(true);
  const entry = entries.find(e => token(e) === id);
  if (!entry || revision !== await terminalRevision(entry.source)) unavailable();
  request.preSend();
  const previous = copies.get(entry.key) ?? [];
  if (matchingCopy(entry.source, previous, revision)) unavailable();
  const origin = entry.source.sourceSessionId;
  const recordId = previous.length ? `${origin}:relay:${revision}` : origin;
  return { key: entry.key, copy: { revision, recordId } };
}

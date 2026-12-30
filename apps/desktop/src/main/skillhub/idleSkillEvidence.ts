import { createReadStream } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { splitJsonlLines } from '@cindy/maker-core/jsonl-lines';
import type { DbClient } from '../localDb/client/DbClient.js';
import { collectJsonlFiles } from './usageIndexer.js';

const DAY_MS = 86_400_000;
const MESSAGE_HISTORY_DAYS = 90;
const MESSAGE_RESCAN_OVERLAP_MS = DAY_MS;
const CODEX_CALL_TYPES = new Set(['function_call', 'custom_tool_call', 'local_shell_call']);

export type SkillLastUse = Map<string, number>;

interface TranscriptFile { file: string; mtimeMs: number; sizeBytes: number }
interface EvidenceState {
  messagesThrough: number | null;
  messageUses: SkillLastUse;
  transcripts: Map<string, TranscriptFile & { uses: SkillLastUse }>;
  pending: Promise<SkillLastUse> | null;
}

export interface SkillEvidenceInput {
  client: DbClient;
  nowMs: number;
  windowStartMs: number;
  piSessionRoots: readonly string[];
  check: () => void;
}

const states = new WeakMap<DbClient, EvidenceState>();

export function skillNameKey(value: string): string {
  return value.trim().normalize('NFC').toLowerCase();
}

function record(uses: SkillLastUse, name: string, seenAt: number): void {
  const key = skillNameKey(name);
  if (key && seenAt > (uses.get(key) ?? 0)) uses.set(key, seenAt);
}

function merge(into: SkillLastUse, from: SkillLastUse): void {
  for (const [name, seenAt] of from) record(into, name, seenAt);
}

const SKILL_MD_DELIMITER = /[/\\"'`\n\r<>|;]/;

export function skillNamesInToolCall(text: string): string[] {
  const names: string[] = [];
  let prevEnd = 0;
  for (const match of text.matchAll(/(?<![/\\])[/\\]+SKILL\.md/gi)) {
    let start = match.index;
    while (start > prevEnd && !SKILL_MD_DELIMITER.test(text[start - 1]!)) start -= 1;
    if (start < match.index) {
      names.push(text.slice(start, match.index));
      prevEnd = match.index + match[0].length;
    }
  }
  for (const match of text.matchAll(/[/\\]skills[/\\]+([^/\\"'`\s]+)(?:[/\\]+([^/\\"'`\s]+))?/gi)) {
    names.push(match[1]);
    if (match[2]) names.push(match[2]);
  }
  if (text.includes('"Skill"')) {
    for (const match of text.matchAll(/"skill"\s*:\s*"([^"]+)"/g)) names.push(match[1], unqualified(match[1]));
  }
  return names;
}

export function skillNamesInUserText(text: string): string[] {
  const names = skillNamesInToolCall(text);
  const plain = text.replace(/\\[nrt]/g, ' ');
  for (const match of plain.matchAll(/(?<![A-Za-z0-9_./~\\-])[/$](?:skill:)?([^\s"'`\\/$,，。;；()（）]+)/g)) {
    names.push(match[1], unqualified(match[1]));
  }
  for (const match of plain.matchAll(/<skill\s+name=\\?"([^"\\]+)/gi)) names.push(match[1]);
  return names;
}

function unqualified(name: string): string {
  return name.slice(name.lastIndexOf(':') + 1);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function skillNamesInTranscriptEntry(entry: Record<string, unknown>): string[] {
  const { payload, message } = entry;
  if (isRecord(payload)) {
    return entry.type === 'response_item' && CODEX_CALL_TYPES.has(String(payload.type))
      ? skillNamesInToolCall(JSON.stringify(payload)) : [];
  }
  if (entry.type !== 'message' || !isRecord(message)) return [];
  if (message.role === 'user') return skillNamesInUserText(JSON.stringify(message.content ?? ''));
  if (message.role !== 'assistant' || !Array.isArray(message.content)) return [];
  return skillNamesInToolCall(JSON.stringify(message.content.filter(block => isRecord(block) && block.type === 'toolCall')));
}

async function readTranscriptUses({ file, mtimeMs }: TranscriptFile, check: () => void): Promise<SkillLastUse> {
  const uses: SkillLastUse = new Map();
  const stream = createReadStream(file, { encoding: 'utf-8' });
  try {
    for await (const { line } of splitJsonlLines(stream)) {
      if (!/skill/i.test(line)) continue;
      check();
      let entry: unknown;
      try { entry = JSON.parse(line); } catch { continue; }
      if (!isRecord(entry)) continue;
      const seenAt = Date.parse(String(entry.timestamp)) || mtimeMs;
      for (const name of skillNamesInTranscriptEntry(entry)) record(uses, name, seenAt);
    }
  } finally {
    stream.destroy();
  }
  return uses;
}

async function listPiTranscripts(roots: readonly string[], sinceMs: number): Promise<TranscriptFile[]> {
  const files: TranscriptFile[] = [];
  for (const root of roots) {
    const found = await collectJsonlFiles(root);
    if (found.hadIncompleteDiscovery) throw new Error('Pi session discovery is incomplete');
    for (const file of found.files) {
      const stat = await fs.stat(file);
      if (stat.mtimeMs >= sinceMs) files.push({ file, mtimeMs: Math.round(stat.mtimeMs), sizeBytes: stat.size });
    }
  }
  return files;
}

async function scanTranscripts(state: EvidenceState, input: SkillEvidenceInput): Promise<void> {
  const codex = await input.client.query<TranscriptFile>(`
    SELECT s.raw_file_path AS file, s.mtime_ms AS mtimeMs, s.size_bytes AS sizeBytes
    FROM skill_usage_sources s
    WHERE s.agent_kind = 'codex' AND s.mtime_ms >= ?
      AND NOT EXISTS (SELECT 1 FROM sessions WHERE sessions.sdk_session_id = s.sdk_session_id)
  `, [input.windowStartMs]);
  const files = [...codex, ...await listPiTranscripts(input.piSessionRoots, input.windowStartMs)];
  const next: EvidenceState['transcripts'] = new Map();
  for (const source of files) {
    input.check();
    const cached = state.transcripts.get(source.file);
    next.set(source.file, cached?.mtimeMs === source.mtimeMs && cached.sizeBytes === source.sizeBytes
      ? cached : { ...source, uses: await readTranscriptUses(source, input.check) });
  }
  state.transcripts = next;
}

async function scanMessages(state: EvidenceState, input: SkillEvidenceInput): Promise<void> {
  let from = state.messagesThrough === null
    ? input.nowMs - MESSAGE_HISTORY_DAYS * DAY_MS : state.messagesThrough - MESSAGE_RESCAN_OVERLAP_MS;
  while (from <= input.nowMs) {
    input.check();
    const to = from + DAY_MS;
    const rows = await input.client.query<{ role: string; content: string; createdAt: number }>(`
      SELECT role, content, created_at AS createdAt
      FROM messages
      WHERE created_at >= ? AND created_at < ? AND (
        (role = 'tool_use' AND (content LIKE '%SKILL.md%' OR content LIKE '%/skills/%'
          OR content LIKE '%\\skills\\%' OR content LIKE '%"Skill"%'))
        OR (role = 'user' AND (content LIKE '%/%' OR content LIKE '%$%' OR content LIKE '%<skill%')))
    `, [from, to]);
    for (const { role, content, createdAt } of rows) {
      const names = role === 'user' ? skillNamesInUserText(content) : skillNamesInToolCall(content);
      for (const name of names) record(state.messageUses, name, createdAt);
    }
    from = to;
  }
  state.messagesThrough = input.nowMs;
}

async function readRecordedUses(client: DbClient): Promise<SkillLastUse> {
  const uses: SkillLastUse = new Map();
  const rows = await client.query<{ name: string; source: string | null; seenAt: number }>(`
    SELECT skill_name AS name, skill_path AS source, MAX(seen_at) AS seenAt
    FROM skill_usage_exposures
    GROUP BY skill_name, skill_path
  `);
  for (const { name, source, seenAt } of rows) {
    record(uses, name, seenAt);
    record(uses, unqualified(name), seenAt);
    if (source) record(uses, path.win32.basename(source), seenAt);
  }
  return uses;
}

export function readSkillLastUse(input: SkillEvidenceInput): Promise<SkillLastUse> {
  const state = states.get(input.client)
    ?? { messagesThrough: null, messageUses: new Map(), transcripts: new Map(), pending: null };
  states.set(input.client, state);
  state.pending ??= (async () => {
    await scanMessages(state, input);
    await scanTranscripts(state, input);
    const uses = await readRecordedUses(input.client);
    merge(uses, state.messageUses);
    for (const transcript of state.transcripts.values()) merge(uses, transcript.uses);
    return uses;
  })().finally(() => { state.pending = null; });
  return state.pending;
}

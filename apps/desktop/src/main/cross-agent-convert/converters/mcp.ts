import fs from 'node:fs/promises';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { parse as parseToml, stringify as stringifyToml } from 'smol-toml';

import { parseCodexConfigToml } from '../../maker-host/codex-config-toml.js';
import type { MigrationItem, MigrationStepStatus } from '../types.js';

export interface ConvertOutcome {
  status: MigrationStepStatus;
  detail?: string;
}

interface McpServer {
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  [key: string]: unknown;
}

type McpServerMap = Record<string, McpServer>;

const utf8Decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

async function readJsonIfExists(p: string): Promise<unknown | null> {
  try {
    const raw = await fs.readFile(p, 'utf8');
    return JSON.parse(raw);
  } catch (err) {
    const e = err as NodeJS.ErrnoException;
    if (e && e.code === 'ENOENT') return null;
    throw err;
  }
}

async function readTomlIfExists(p: string): Promise<Record<string, unknown> | null> {
  try {
    const raw = await fs.readFile(p, 'utf8');
    const parsed = parseToml(raw);
    return parsed as Record<string, unknown>;
  } catch (err) {
    const e = err as NodeJS.ErrnoException;
    if (e && e.code === 'ENOENT') return null;
    throw err;
  }
}

async function readStrictUtf8TomlIfExists(p: string): Promise<{ raw: string; parsed: Record<string, unknown> } | null> {
  let bytes: Buffer;
  try {
    bytes = await fs.readFile(p);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return null;
    throw err;
  }
  let raw: string;
  try {
    raw = utf8Decoder.decode(bytes);
  } catch {
    throw new Error('文件不是有效的 UTF-8 编码，已取消写入');
  }
  return { raw, parsed: parseCodexConfigToml(raw) as Record<string, unknown> };
}

const TOML_BARE_KEY = /^[A-Za-z0-9_-]+$/;

function formatTomlString(value: string): string {
  const text = (value as string & { toWellFormed?: () => string }).toWellFormed?.() ?? value;
  return JSON.stringify(text).replaceAll('\x7f', '\\u007f');
}

function formatTomlInlineKey(key: string): string {
  return TOML_BARE_KEY.test(key) ? key : formatTomlString(key);
}

function formatTomlInlineValue(value: unknown): string {
  if (typeof value === 'string') return formatTomlString(value);
  if (typeof value === 'number') {
    if (Number.isNaN(value)) return 'nan';
    if (value === Infinity) return 'inf';
    if (value === -Infinity) return '-inf';
    if (Number.isInteger(value) && !Number.isSafeInteger(value)) return value.toFixed(1);
    return String(value);
  }
  if (typeof value === 'boolean') return String(value);
  if (Array.isArray(value)) {
    const items = value.map((item) => {
      if (item === null || item === undefined) throw new TypeError('cannot serialize null array item');
      return formatTomlInlineValue(item);
    });
    return items.length === 0 ? '[]' : `[ ${items.join(', ')} ]`;
  }
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    const entries = Object.keys(record)
      .filter((key) => record[key] !== null && record[key] !== undefined)
      .map((key) => `${formatTomlInlineKey(key)} = ${formatTomlInlineValue(record[key])}`);
    return entries.length === 0 ? '{}' : `{ ${entries.join(', ')} }`;
  }
  throw new TypeError(`cannot serialize TOML value of type ${typeof value}`);
}

function skipTomlString(text: string, start: number): number {
  const quote = text[start];
  const triple = text.startsWith(quote.repeat(3), start);
  let i = start + (triple ? 3 : 1);
  while (i < text.length) {
    const c = text[i];
    if (quote === '"' && c === '\\') {
      i += 2;
      continue;
    }
    if (!triple) {
      if (c === quote) return i;
      i += 1;
      continue;
    }
    if (c === quote) {
      let run = 1;
      while (text[i + run] === quote) run += 1;
      if (run >= 3) return i + run - 1;
      i += run;
      continue;
    }
    i += 1;
  }
  return -1;
}

function findInlineTableClose(text: string, open: number): number {
  let depth = 0;
  for (let i = open; i < text.length; ) {
    const c = text[i];
    if (c === '"' || c === "'") {
      const end = skipTomlString(text, i);
      if (end < 0) return -1;
      i = end + 1;
      continue;
    }
    if (c === '#') {
      while (i < text.length && text[i] !== '\n' && text[i] !== '\r') i += 1;
      continue;
    }
    if (c === '{') {
      depth += 1;
    } else if (c === '}') {
      depth -= 1;
      if (depth === 0) return i;
    }
    i += 1;
  }
  return -1;
}

function insertIntoInlineMcpServers(
  raw: string,
  parsed: Record<string, unknown>,
  addedServers: McpServerMap,
): string[] {
  const hasBom = raw.startsWith('\uFEFF');
  const body = hasBom ? raw.slice(1) : raw;
  const entries = Object.entries(addedServers)
    .map(([name, server]) => `${formatTomlInlineKey(name)} = ${formatTomlInlineValue(server)}`)
    .join(', ');
  const hasExisting = Object.keys(extractMcpServersFromToml(parsed)).length > 0;
  const inlineMcpServers = /(?:^|\n)[ \t]*(?:mcp_servers|"mcp_servers"|'mcp_servers')[ \t]*=[ \t]*\{/g;
  const candidates: string[] = [];
  for (const match of body.matchAll(inlineMcpServers)) {
    const open = (match.index ?? 0) + match[0].length - 1;
    const close = findInlineTableClose(body, open);
    if (close < 0) continue;
    let insertAt = close;
    while (insertAt > open + 1 && (body[insertAt - 1] === ' ' || body[insertAt - 1] === '\t')) insertAt -= 1;
    const additions = hasExisting ? [`, ${entries}`, ` ${entries}`] : [` ${entries}`];
    for (const addition of additions) {
      candidates.push(`${hasBom ? '\uFEFF' : ''}${body.slice(0, insertAt)}${addition}${body.slice(insertAt)}`);
    }
  }
  return candidates;
}

function mergeMcpServersIntoToml(raw: string, parsed: Record<string, unknown>, addedServers: McpServerMap): string {
  const eol = raw.includes('\r\n') ? '\r\n' : '\n';
  const block = stringifyToml({ mcp_servers: addedServers }).replace(/\r?\n/g, eol);
  const sep = !raw || raw === '\uFEFF' || raw.endsWith('\n\n') || raw.endsWith('\r\n\r\n')
    ? ''
    : raw.endsWith('\n') ? eol : eol + eol;
  const appended = raw + sep + block;
  const merged: Record<string, unknown> = Object.assign(Object.create(null), parsed, {
    mcp_servers: Object.assign(
      Object.create(null),
      extractMcpServersFromToml(parsed),
      parseCodexConfigToml(block).mcp_servers,
    ),
  });
  let reparsed: unknown;
  try {
    reparsed = parseCodexConfigToml(appended);
  } catch {
    reparsed = null;
  }
  if (isDeepStrictEqual(reparsed, merged)) return appended;
  for (const candidate of insertIntoInlineMcpServers(raw, parsed, addedServers)) {
    let candidateParsed: unknown;
    try {
      candidateParsed = parseCodexConfigToml(candidate);
    } catch {
      continue;
    }
    if (isDeepStrictEqual(candidateParsed, merged)) return candidate;
  }
  return stringifyToml(merged);
}

function extractMcpServersFromJson(json: unknown): McpServerMap {
  if (!json || typeof json !== 'object') return {};
  const obj = json as Record<string, unknown>;
  const ms = obj.mcpServers;
  if (ms && typeof ms === 'object' && !Array.isArray(ms)) return ms as McpServerMap;
  return {};
}

function extractMcpServersFromToml(toml: Record<string, unknown> | null): McpServerMap {
  if (!toml) return {};
  const ms = toml.mcp_servers;
  if (ms && typeof ms === 'object' && !Array.isArray(ms)) return ms as McpServerMap;
  return {};
}

function isDisabled(server: McpServer): boolean {
  return server.disabled === true;
}

async function importJsonIntoToml(item: MigrationItem, assertBeforeWrite?: () => void): Promise<ConvertOutcome> {
  const sourceJson = await readJsonIfExists(item.source);
  if (!sourceJson) return { status: 'skipped', detail: '源 .mcp.json 不存在' };
  const sourceServers = extractMcpServersFromJson(sourceJson);
  const sourceKeys = Object.keys(sourceServers);
  if (sourceKeys.length === 0) return { status: 'skipped', detail: '源无 mcpServers' };

  let existingToml: { raw: string; parsed: Record<string, unknown> } | null;
  try {
    existingToml = await readStrictUtf8TomlIfExists(item.target);
  } catch (err) {
    return { status: 'failed', detail: `目标 TOML 解析失败: ${err instanceof Error ? err.message : String(err)}` };
  }
  const target = existingToml?.parsed ?? {};
  const existing = extractMcpServersFromToml(target);
  const addedServers: McpServerMap = Object.create(null);

  let added = 0;
  let skippedDisabled = 0;
  for (const [name, server] of Object.entries(sourceServers)) {
    if (isDisabled(server)) {
      skippedDisabled += 1;
      continue;
    }
    if (Object.hasOwn(existing, name)) continue;
    addedServers[name] = server;
    added += 1;
  }

  if (added === 0) {
    return {
      status: 'skipped',
      detail: skippedDisabled > 0 ? `已存在或 disabled (${skippedDisabled})` : '已存在',
    };
  }

  const nextToml = mergeMcpServersIntoToml(existingToml?.raw ?? '', target, addedServers);

  assertBeforeWrite?.();
  await fs.mkdir(path.dirname(item.target), { recursive: true });
  assertBeforeWrite?.();
  await fs.writeFile(item.target, nextToml, 'utf8');
  return { status: 'success', detail: `新增 ${added} 个 server` };
}

async function importTomlIntoJson(item: MigrationItem, assertBeforeWrite?: () => void): Promise<ConvertOutcome> {
  let sourceToml: Record<string, unknown> | null;
  try {
    sourceToml = await readTomlIfExists(item.source);
  } catch (err) {
    return { status: 'failed', detail: `源 TOML 解析失败: ${err instanceof Error ? err.message : String(err)}` };
  }
  const sourceServers = extractMcpServersFromToml(sourceToml);
  if (Object.keys(sourceServers).length === 0) return { status: 'skipped', detail: '源无 [mcp_servers]' };

  let targetJson: Record<string, unknown>;
  const existing = await readJsonIfExists(item.target);
  if (existing && typeof existing === 'object' && !Array.isArray(existing)) {
    targetJson = existing as Record<string, unknown>;
  } else {
    targetJson = {};
  }
  const existingServers = extractMcpServersFromJson(targetJson);
  const mergedServers: McpServerMap = { ...existingServers };

  let added = 0;
  for (const [name, server] of Object.entries(sourceServers)) {
    if (name in mergedServers) continue;
    mergedServers[name] = server;
    added += 1;
  }

  if (added === 0) return { status: 'skipped', detail: '已存在' };

  targetJson.mcpServers = mergedServers;
  assertBeforeWrite?.();
  await fs.mkdir(path.dirname(item.target), { recursive: true });
  assertBeforeWrite?.();
  await fs.writeFile(item.target, JSON.stringify(targetJson, null, 2), 'utf8');
  return { status: 'success', detail: `新增 ${added} 个 server` };
}

export async function convertMcp(item: MigrationItem, assertBeforeWrite?: () => void): Promise<ConvertOutcome> {
  if (item.direction === 'to-codex') return importJsonIntoToml(item, assertBeforeWrite);
  return importTomlIntoJson(item, assertBeforeWrite);
}

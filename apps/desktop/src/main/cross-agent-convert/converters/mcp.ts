import fs from 'node:fs/promises';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { parse as parseToml, stringify as stringifyToml } from 'smol-toml';

import { parseCodexConfigToml } from '../../maker-host/codex-config-toml.js';
import type { MigrationItem, MigrationStepStatus } from '../types.js';

export interface ConvertOutcome {
  status: MigrationStepStatus;
  detail?: string;
  manualHeaders?: string[];
}

interface McpServer {
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  [key: string]: unknown;
}

type McpServerMap = Record<string, McpServer>;

const utf8Decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const EXACT_ENV_VAR_RE = /^\$\{([A-Za-z_][A-Za-z0-9_]*)\}$/;
const BEARER_ENV_VAR_RE = /^Bearer\s+\$\{([A-Za-z_][A-Za-z0-9_]*)\}$/i;
const UNEXPANDED_ENV_SYNTAX_RE = /\$\{[^}]+\}/;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function readStringMap(value: unknown): Record<string, string> {
  if (!isPlainRecord(value)) return {};
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(value)) {
    if (typeof v === 'string') out[k] = v;
  }
  return out;
}

function deleteHeaderCaseInsensitive(headers: Record<string, string>, name: string): void {
  const lower = name.toLowerCase();
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === lower) {
      delete headers[key];
    }
  }
}

function setHeaderCaseInsensitive(headers: Record<string, string>, name: string, value: string): void {
  deleteHeaderCaseInsensitive(headers, name);
  headers[name] = value;
}

function hasAuthHeader(headers: Record<string, string>): boolean {
  return Object.keys(headers).some((k) => k.toLowerCase() === 'authorization');
}

function isRemoteMcpServer(server: McpServer): boolean {
  return (
    typeof server.url === 'string' &&
    server.url.trim().length > 0 &&
    !(typeof server.command === 'string' && server.command.trim().length > 0)
  );
}

function convertClaudeServerToCodex(server: McpServer): { server: McpServer; manualHeaders: string[] } {
  if (!isRemoteMcpServer(server)) return { server, manualHeaders: [] };
  const out: McpServer = { ...server };
  if (out.type === 'http' || out.type === 'streamable-http') {
    delete out.type;
  }
  const manualHeaderByLower = new Map<string, string>();
  if (isPlainRecord(out.headers)) {
    const httpHeaders = readStringMap(out.http_headers);
    const envHttpHeaders = readStringMap(out.env_http_headers);
    let bearerTokenEnvVar =
      typeof out.bearer_token_env_var === 'string' && out.bearer_token_env_var.trim()
        ? out.bearer_token_env_var.trim()
        : undefined;

    for (const [headerName, rawValue] of Object.entries(out.headers)) {
      if (typeof rawValue !== 'string') continue;
      const lower = headerName.toLowerCase();
      const isAuth = lower === 'authorization';
      if (isAuth) {
        const bearerMatch = BEARER_ENV_VAR_RE.exec(rawValue.trim());
        if (bearerMatch) {
          deleteHeaderCaseInsensitive(httpHeaders, headerName);
          deleteHeaderCaseInsensitive(envHttpHeaders, headerName);
          manualHeaderByLower.delete(lower);
          bearerTokenEnvVar = bearerMatch[1];
          continue;
        }
      }
      const envMatch = EXACT_ENV_VAR_RE.exec(rawValue.trim());
      if (envMatch) {
        deleteHeaderCaseInsensitive(httpHeaders, headerName);
        manualHeaderByLower.delete(lower);
        if (isAuth) bearerTokenEnvVar = undefined;
        setHeaderCaseInsensitive(envHttpHeaders, headerName, envMatch[1]);
        continue;
      }
      deleteHeaderCaseInsensitive(envHttpHeaders, headerName);
      if (isAuth) bearerTokenEnvVar = undefined;
      setHeaderCaseInsensitive(httpHeaders, headerName, rawValue);
      if (UNEXPANDED_ENV_SYNTAX_RE.test(rawValue)) {
        manualHeaderByLower.set(lower, headerName);
      } else {
        manualHeaderByLower.delete(lower);
      }
    }

    delete out.headers;
    if (bearerTokenEnvVar) {
      out.bearer_token_env_var = bearerTokenEnvVar;
    } else {
      delete out.bearer_token_env_var;
    }
    if (Object.keys(httpHeaders).length > 0) {
      out.http_headers = httpHeaders;
    } else {
      delete out.http_headers;
    }
    if (Object.keys(envHttpHeaders).length > 0) {
      out.env_http_headers = envHttpHeaders;
    } else {
      delete out.env_http_headers;
    }
  }
  return { server: out, manualHeaders: Array.from(manualHeaderByLower.values()) };
}

function convertCodexServerToClaude(server: McpServer): McpServer {
  if (!isRemoteMcpServer(server)) return server;
  const out: McpServer = { ...server };
  if (typeof out.type !== 'string' || !out.type.trim()) {
    out.type = 'http';
  }
  const headers: Record<string, string> = {};
  for (const [headerName, value] of Object.entries(readStringMap(out.headers))) {
    setHeaderCaseInsensitive(headers, headerName, value);
  }
  if (isPlainRecord(out.http_headers)) {
    for (const [headerName, value] of Object.entries(out.http_headers)) {
      if (typeof value === 'string') setHeaderCaseInsensitive(headers, headerName, value);
    }
    delete out.http_headers;
  }
  if (isPlainRecord(out.env_http_headers)) {
    for (const [headerName, envVar] of Object.entries(out.env_http_headers)) {
      if (typeof envVar === 'string' && envVar.trim()) {
        setHeaderCaseInsensitive(headers, headerName, `\${${envVar.trim()}}`);
      }
    }
    delete out.env_http_headers;
  }
  if (typeof out.bearer_token_env_var === 'string') {
    const envVar = out.bearer_token_env_var.trim();
    if (envVar && !hasAuthHeader(headers)) {
      headers.Authorization = `Bearer \${${envVar}}`;
    }
    delete out.bearer_token_env_var;
  }
  if (Object.keys(headers).length > 0) {
    out.headers = headers;
  }
  return out;
}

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
  return isDeepStrictEqual(reparsed, merged) ? appended : stringifyToml(merged);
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
  const manualHeaders: string[] = [];
  for (const [name, server] of Object.entries(sourceServers)) {
    if (!isPlainRecord(server)) continue;
    if (isDisabled(server)) {
      skippedDisabled += 1;
      continue;
    }
    if (Object.hasOwn(existing, name)) continue;
    const converted = convertClaudeServerToCodex(server);
    addedServers[name] = converted.server;
    for (const headerName of converted.manualHeaders) {
      manualHeaders.push(`${name}.${headerName}`);
    }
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
  const detail =
    manualHeaders.length > 0
      ? `新增 ${added} 个 server（以下请求头需要手动处理: ${manualHeaders.join(', ')}）`
      : `新增 ${added} 个 server`;
  return {
    status: 'success',
    detail,
    ...(manualHeaders.length > 0 ? { manualHeaders } : {}),
  };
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
    if (!isPlainRecord(server)) continue;
    if (Object.hasOwn(mergedServers, name)) continue;
    mergedServers[name] = convertCodexServerToClaude(server);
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

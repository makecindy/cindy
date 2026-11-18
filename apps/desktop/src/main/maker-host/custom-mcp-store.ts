import { and, asc, eq, inArray, sql } from 'drizzle-orm';

import { HARNESS_MCP_SERVER_NAMES } from './harnessMcpCatalog.js';
import { customMcpServers } from '../localDb/schema.js';
import {
  MCP_TRANSPORTS,
  type CustomMcpConfig,
  type CustomMcpInput,
  type CustomMcpReadResult,
  type McpTransport,
} from '../../shared/customMcp.js';

export { MCP_TRANSPORTS };
export type { CustomMcpConfig, CustomMcpInput, McpTransport };

export const CUSTOM_MCP_ID_RE = /^[a-z0-9_-]+$/;

const UNSAFE_OBJECT_KEYS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype']);

export function isUnsafeMcpServerId(id: string): boolean {
  return UNSAFE_OBJECT_KEYS.has(id);
}
const MAX_ID_LEN = 40;
const MAX_NAME_LEN = 60;
const HTTP_HEADER_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

function isPrintableAsciiHeaderValue(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code > 0x7e) return false;
  }
  return true;
}

export type ValidationResult =
  | { ok: true }
  | { ok: false; code: 'INVALID_PARAMS'; message: string };

function invalid(message: string): ValidationResult {
  return { ok: false, code: 'INVALID_PARAMS', message };
}

function validEnvironmentKey(key: string): boolean {
  return key.length > 0 && !/[=\0]/.test(key) && !UNSAFE_OBJECT_KEYS.has(key);
}

function validateEnvironment(env: unknown): ValidationResult {
  if (!env || typeof env !== 'object' || Array.isArray(env)) return invalid('env must be an object');
  for (const [key, value] of Object.entries(env)) {
    if (!validEnvironmentKey(key)) return invalid('env names must be nonempty and contain no equals sign or NUL');
    if (typeof value !== 'string' || value.includes('\0')) return invalid('env values must be strings without NUL');
  }
  return { ok: true };
}

export function validateCustomMcpInput(input: unknown, reservedIds: readonly string[] = []): ValidationResult {
  if (!input || typeof input !== 'object') return invalid('config must be an object');
  const c = input as Record<string, unknown>;
  if (c.transport !== 'stdio') return validateCustomMcpConfig(input, reservedIds);
  if ('env' in c) return invalid('use envChanges to update environment values');
  const changes = c.envChanges as Record<string, unknown> | undefined;
  if (!changes || typeof changes !== 'object' || Array.isArray(changes)) return invalid('envChanges required');
  const result = validateEnvironment(changes.set);
  if (!result.ok) return result;
  if (!Array.isArray(changes.remove) || changes.remove.some(key => typeof key !== 'string' || !validEnvironmentKey(key))) {
    return invalid('envChanges.remove must contain valid environment names');
  }
  if (changes.remove.some(key => Object.hasOwn(changes.set as object, key))) return invalid('environment changes cannot both set and remove a key');
  return validateCustomMcpConfig({ ...c, env: changes.set }, reservedIds);
}

export function validateCustomMcpConfig(
  config: unknown,
  reservedIds: readonly string[] = [],
): ValidationResult {
  if (!config || typeof config !== 'object') return invalid('config must be an object');
  const c = config as Record<string, unknown>;

  if (typeof c.id !== 'string' || c.id.length === 0) return invalid('id required');
  if (c.id.length > MAX_ID_LEN) return invalid(`id too long (max ${MAX_ID_LEN})`);
  if (!CUSTOM_MCP_ID_RE.test(c.id)) return invalid('id must match /^[a-z0-9_-]+$/');
  if (UNSAFE_OBJECT_KEYS.has(c.id)) {
    return invalid(`id '${c.id}' is not allowed`);
  }
  if (reservedIds.includes(c.id) || HARNESS_MCP_SERVER_NAMES.includes(c.id)) {
    return invalid(`id '${c.id}' is reserved by a builtin or engine MCP server; pick another id`);
  }

  if (typeof c.name !== 'string' || c.name.trim().length === 0) return invalid('name required');
  if (c.name.length > MAX_NAME_LEN) return invalid(`name too long (max ${MAX_NAME_LEN})`);

  if (typeof c.transport !== 'string' || !MCP_TRANSPORTS.includes(c.transport as McpTransport)) {
    return invalid(`transport must be one of ${MCP_TRANSPORTS.join('|')}`);
  }

  if (c.transport === 'stdio') {
    if (typeof c.command !== 'string' || !c.command.trim() || c.command.includes('\0')) return invalid('command must be nonempty and contain no NUL');
    if (!Array.isArray(c.args) || c.args.some(arg => typeof arg !== 'string' || arg.includes('\0'))) return invalid('args must be strings without NUL');
    if (c.cwd !== undefined && (typeof c.cwd !== 'string' || !c.cwd.trim() || c.cwd.includes('\0'))) return invalid('cwd must be nonempty and contain no NUL');
    return validateEnvironment(c.env);
  }

  if (typeof c.url !== 'string' || c.url.trim().length === 0) return invalid('url required');
  try {
    const u = new URL(c.url);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') {
      return invalid('url must be http(s)');
    }
  } catch {
    return invalid('url is not a valid URL');
  }

  if (c.headers !== undefined) {
    if (!c.headers || typeof c.headers !== 'object' || Array.isArray(c.headers)) {
      return invalid('headers must be an object');
    }
    for (const [k, v] of Object.entries(c.headers as Record<string, unknown>)) {
      if (typeof k !== 'string' || typeof v !== 'string') {
        return invalid('headers must be string→string');
      }
      const headerName = k.trim();
      if (headerName.length > 0 && !HTTP_HEADER_NAME_RE.test(headerName)) {
        return invalid('header names must be valid HTTP tokens');
      }
      if (!isPrintableAsciiHeaderValue(v)) {
        return invalid('header values must contain printable ASCII characters');
      }
    }
  }
  return { ok: true };
}

function normalizeConfig(config: CustomMcpConfig): CustomMcpConfig {
  if (config.transport === 'stdio') return {
    id: config.id, name: config.name.trim(), transport: 'stdio',
    command: config.command, args: [...config.args],
    ...(config.cwd !== undefined ? { cwd: config.cwd } : {}), env: { ...config.env },
  };
  const headers: Record<string, string> = {};
  for (const [k, v] of Object.entries(config.headers ?? {})) {
    const key = k.trim();
    if (key.length > 0) headers[key] = v;
  }
  return {
    id: config.id,
    name: config.name.trim(),
    transport: config.transport,
    url: config.url.trim(),
    headers,
  };
}

function resolveInput(config: CustomMcpConfig | CustomMcpInput, existing?: CustomMcpConfig): CustomMcpConfig {
  if (config.transport !== 'stdio' || 'env' in config) return normalizeConfig(config);
  const env = { ...(existing?.transport === 'stdio' ? existing.env : {}) };
  for (const key of config.envChanges.remove) delete env[key];
  Object.assign(env, config.envChanges.set);
  return normalizeConfig({ ...config, env });
}

class UnreadableCustomMcpError extends Error {}

function parseHeaders(raw: string): Record<string, string> {
  try {
    const value: unknown = JSON.parse(raw);
    if (!value || typeof value !== 'object' || Array.isArray(value) ||
        Object.values(value).some(v => typeof v !== 'string')) throw new Error();
    return value as Record<string, string>;
  } catch {
    throw new UnreadableCustomMcpError('MCP header credentials are unreadable');
  }
}

export function createCustomMcpStore(ports: {
  getDbClient: typeof import('../localDb/client/current.js').getDbClient;
  credentials: { assertAvailable(): void; encrypt(value: string): string; decrypt(value: string): string };
  canUpgradeLegacyHeaders?: () => boolean;
  assertWritable?: () => void;
}) {
const { getDbClient, credentials, canUpgradeLegacyHeaders, assertWritable } = ports;
const ENCRYPTED_HEADERS_PREFIX = 'safe-storage:v1:';

function requireHeaderEncryption(): void {
  credentials.assertAvailable();
}

function encodeHeaders(headers: Record<string, string>): string {
  if (Object.keys(headers).length === 0) return '{}';
  requireHeaderEncryption();
  try {
    return ENCRYPTED_HEADERS_PREFIX + credentials.encrypt(JSON.stringify(headers));
  } catch {
    throw new Error('MCP header encryption failed');
  }
}

function encodeEnvironment(env: Record<string, string>): string {
  if (Object.keys(env).length === 0) return '{}';
  credentials.assertAvailable();
  try { return ENCRYPTED_HEADERS_PREFIX + credentials.encrypt(JSON.stringify(env)); }
  catch { throw new Error('MCP environment encryption failed'); }
}

function decodeEnvironment(raw: string): Record<string, string> {
  if (raw === '{}') return {};
  try {
    credentials.assertAvailable();
    if (!raw.startsWith(ENCRYPTED_HEADERS_PREFIX)) throw new Error();
    const value: unknown = JSON.parse(credentials.decrypt(raw.slice(ENCRYPTED_HEADERS_PREFIX.length)));
    if (!validateEnvironment(value).ok) throw new Error();
    return value as Record<string, string>;
  } catch { throw new UnreadableCustomMcpError('MCP environment credentials are unreadable'); }
}

async function rowToConfig(
  row: typeof customMcpServers.$inferSelect,
  db: ReturnType<typeof getDbClient>['drizzle'],
): Promise<CustomMcpConfig> {
  if (row.transport === 'stdio') {
    let args: unknown;
    try { args = JSON.parse(row.args); } catch { throw new UnreadableCustomMcpError('MCP arguments are unreadable'); }
    if (!Array.isArray(args) || args.some(arg => typeof arg !== 'string')) throw new UnreadableCustomMcpError('MCP arguments are unreadable');
    return { id: row.id, name: row.name, transport: 'stdio', command: row.command ?? '', args,
      ...(row.cwd !== null ? { cwd: row.cwd } : {}), env: decodeEnvironment(row.env) };
  }
  let headers: Record<string, string>;
  if (row.headers.startsWith(ENCRYPTED_HEADERS_PREFIX)) {
    try {
      requireHeaderEncryption();
      headers = parseHeaders(credentials.decrypt(row.headers.slice(ENCRYPTED_HEADERS_PREFIX.length)));
    } catch {
      throw new UnreadableCustomMcpError('MCP header credentials are unreadable');
    }
  } else {
    headers = parseHeaders(row.headers);
    if (Object.keys(headers).length > 0 && canUpgradeLegacyHeaders?.() !== false) {
      let encrypted: string;
      try { encrypted = encodeHeaders(headers); }
      catch { throw new UnreadableCustomMcpError('MCP header credentials are unreadable'); }
      try {
        await db.update(customMcpServers).set({ headers: encrypted }).where(and(
          eq(customMcpServers.id, row.id), eq(customMcpServers.headers, row.headers),
          eq(customMcpServers.updatedAt, row.updatedAt),
        ));
      } catch {
        throw new Error('MCP credential storage update failed');
      }
    }
  }
  return {
    id: row.id,
    name: row.name,
    transport: (MCP_TRANSPORTS.includes(row.transport as McpTransport)
      ? row.transport
      : 'http') as 'http' | 'sse',
    url: row.url,
    headers,
  };
}

async function listCustomMcpServers(): Promise<CustomMcpConfig[]> {
  return (await readCustomMcpServers()).servers;
}

async function readCustomMcpServers(ids?: readonly string[]): Promise<CustomMcpReadResult> {
  if (ids?.length === 0) return { servers: [], unreadableServers: [] };
  const db = getDbClient().drizzle;
  const rows = await db.select().from(customMcpServers)
    .where(ids ? inArray(customMcpServers.id, [...new Set(ids)]) : undefined)
    .orderBy(asc(customMcpServers.sortOrder), asc(customMcpServers.createdAt));
  const servers: CustomMcpConfig[] = [];
  const unreadableServers: CustomMcpReadResult['unreadableServers'] = [];
  for (const row of rows) {
    try { servers.push(await rowToConfig(row, db)); }
    catch (error) {
      if (!(error instanceof UnreadableCustomMcpError)) throw error;
      unreadableServers.push({ id: row.id, name: row.name,
        transport: row.transport === 'stdio' || row.transport === 'sse' ? row.transport : 'http',
        reason: 'unreadable' });
    }
  }
  return { servers, unreadableServers };
}

async function listCustomMcpNamesForSetup(ids: readonly string[]): Promise<Array<{ id: string; name: string }>> {
  if (ids.length === 0) return [];
  return await getDbClient().drizzle
    .select({ id: customMcpServers.id, name: customMcpServers.name })
    .from(customMcpServers)
    .where(inArray(customMcpServers.id, [...new Set(ids)]))
    .orderBy(asc(customMcpServers.sortOrder), asc(customMcpServers.createdAt));
}

async function listCustomMcpRuntimeGenerations(): Promise<Array<{
  id: string;
  transport: McpTransport;
  updatedAt: number;
}>> {
  const rows = await getDbClient().drizzle
    .select({
      id: customMcpServers.id,
      transport: customMcpServers.transport,
      updatedAt: customMcpServers.updatedAt,
    })
    .from(customMcpServers)
    .orderBy(asc(customMcpServers.sortOrder), asc(customMcpServers.createdAt));
  return rows.map((row) => ({
    id: row.id,
    transport: (MCP_TRANSPORTS.includes(row.transport as McpTransport)
      ? row.transport
      : 'http') as McpTransport,
    updatedAt: row.updatedAt,
  }));
}

async function getCustomMcpServer(id: string): Promise<CustomMcpConfig | null> {
  const db = getDbClient().drizzle;
  const row = await db.select().from(customMcpServers).where(eq(customMcpServers.id, id)).get();
  return row ? rowToConfig(row, db) : null;
}

async function customMcpServerExists(id: string): Promise<boolean> {
  return (await getCustomMcpServer(id)) != null;
}

async function createCustomMcpServer(
  config: CustomMcpConfig | CustomMcpInput,
  now: number = Date.now(),
): Promise<CustomMcpConfig> {
  assertWritable?.();
  const c = resolveInput(config);
  const db = getDbClient().drizzle;
  const agg = await db
    .select({ maxOrder: sql<number | null>`MAX(${customMcpServers.sortOrder})` })
    .from(customMcpServers)
    .get();
  const nextOrder = (agg?.maxOrder ?? -1) + 1;
  assertWritable?.();
  await db.insert(customMcpServers).values({
    id: c.id,
    name: c.name,
    transport: c.transport,
    ...encodeConfiguration(c),
    sortOrder: nextOrder,
    createdAt: now,
    updatedAt: now,
  });
  return c;
}

async function updateCustomMcpServer(
  id: string,
  config: CustomMcpConfig | CustomMcpInput,
  now: number = Date.now(),
): Promise<CustomMcpConfig | null> {
  assertWritable?.();
  const db = getDbClient().drizzle;
  const existing = await db
    .select()
    .from(customMcpServers)
    .where(eq(customMcpServers.id, id))
    .get();
  if (!existing) return null;
  const retainingEnvironment = config.transport === 'stdio' && 'envChanges' in config;
  const c = resolveInput({ ...config, id },
    retainingEnvironment && existing.transport === 'stdio' ? await rowToConfig(existing, db) : undefined);
  assertWritable?.();
  const updated = await db
    .update(customMcpServers)
    .set({
      name: c.name,
      transport: c.transport,
      ...encodeConfiguration(c),
      updatedAt: now,
    })
    .where(retainingEnvironment
      ? and(eq(customMcpServers.id, id), eq(customMcpServers.updatedAt, existing.updatedAt), eq(customMcpServers.env, existing.env))
      : eq(customMcpServers.id, id))
    .returning({ id: customMcpServers.id });
  if (retainingEnvironment && updated.length === 0) throw new Error('MCP configuration changed; reopen the form and try again');
  return c;
}

function encodeConfiguration(c: CustomMcpConfig) {
  return c.transport === 'stdio'
    ? { url: '', headers: '{}', command: c.command, args: JSON.stringify(c.args), cwd: c.cwd ?? null, env: encodeEnvironment(c.env) }
    : { url: c.url, headers: encodeHeaders(c.headers), command: null, args: '[]', cwd: null, env: '{}' };
}

async function deleteCustomMcpServer(id: string): Promise<void> {
  assertWritable?.();
  const db = getDbClient().drizzle;
  await db.delete(customMcpServers).where(eq(customMcpServers.id, id));
}

return { listCustomMcpServers, readCustomMcpServers, listCustomMcpNamesForSetup, listCustomMcpRuntimeGenerations, getCustomMcpServer, customMcpServerExists, createCustomMcpServer, updateCustomMcpServer, deleteCustomMcpServer };
}

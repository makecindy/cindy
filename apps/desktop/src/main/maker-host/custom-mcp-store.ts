import { and, asc, eq, inArray, sql } from 'drizzle-orm';

import { createLogger } from '../logger.js';
import { HARNESS_MCP_SERVER_NAMES } from './harnessMcpCatalog.js';
import { customMcpServers } from '../localDb/schema.js';
import {
  MCP_TRANSPORTS,
  isStdioMcpConfig,
  type CustomMcpConfig,
  type McpTransport,
} from '../../shared/customMcp.js';

export { MCP_TRANSPORTS };
export type { CustomMcpConfig, McpTransport };

const log = createLogger('custom-mcp-store');
const STDIO_READ_LOG_INTERVAL_MS = 60_000;
const stdioReadLogAt = new Map<string, number>();
const stdioWriteLogAt = new Map<string, number>();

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

export function validateCustomMcpConfig(
  config: unknown,
  reservedIds: readonly string[] = [],
): ValidationResult {
  if (!config || typeof config !== 'object') return invalid('config must be an object');
  const c = config as Record<string, unknown>;
  if (c.readError !== undefined) return invalid('MCP configuration is unreadable');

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
    if (!isStdioMcpConfig(c.stdio)) return invalid('stdio requires command, args and env');
    if (c.headersUnreadable === true) return invalid('stdio does not accept headersUnreadable');
    if (c.url !== '' || !c.headers || typeof c.headers !== 'object' ||
        Array.isArray(c.headers) || Object.keys(c.headers).length > 0) {
      return invalid('stdio does not accept a URL or HTTP headers');
    }
    return { ok: true };
  }
  if (c.stdio !== undefined) return invalid('remote MCP does not accept a local command');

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
  if (c.headersUnreadable !== undefined) {
    if (typeof c.headersUnreadable !== 'boolean') {
      return invalid('headersUnreadable must be a boolean');
    }
    if (
      c.headersUnreadable &&
      c.headers !== undefined &&
      Object.keys(c.headers as Record<string, unknown>).some((k) => k.trim().length > 0)
    ) {
      return invalid('headers must be empty when headersUnreadable is true');
    }
  }
  return { ok: true };
}

export function normalizeCustomMcpConfig(config: CustomMcpConfig): CustomMcpConfig {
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
    ...(config.transport === 'stdio' && config.stdio
      ? { stdio: { command: config.stdio.command.trim(), args: [...config.stdio.args], env: { ...config.stdio.env } } }
      : {}),
  };
}

function parseHeaders(raw: string): Record<string, string> {
  let v: unknown;
  try {
    v = JSON.parse(raw);
  } catch {
    return {};
  }
  if (!v || typeof v !== 'object' || Array.isArray(v)) return {};
  const out: Record<string, string> = {};
  for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
    if (typeof val === 'string') out[k] = val;
  }
  return out;
}

export function createCustomMcpStore(ports: {
  getDbClient: typeof import('../localDb/client/current.js').getDbClient;
  credentials: { assertAvailable(): void; encrypt(value: string): string; decrypt(value: string): string };
  canUpgradeLegacyHeaders?: () => boolean;
  assertWritable?: () => void;
}) {
const { getDbClient, credentials, canUpgradeLegacyHeaders, assertWritable } = ports;
const ENCRYPTED_HEADERS_PREFIX = 'safe-storage:v1:';
const log = createLogger('custom-mcp-store');
type UnreadableHeaderStage = 'availability' | 'decrypt' | 'legacy_upgrade';
type UnreadableHeaderCode = 'encryption_unavailable' | 'decrypt_failed' | 'legacy_upgrade_failed';
const unreadableHeaderStates = new Map<string, UnreadableHeaderCode>();

function isOwnerBoundaryError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  if (error.message === 'PLUGIN_OWNER_CHANGED' || error.message === 'MCP_APP_OWNER_CHANGED') {
    return true;
  }
  return (error as { code?: unknown }).code === 'OWNER_CHANGED';
}

function recordUnreadableHeader(
  serverId: string,
  stage: UnreadableHeaderStage,
  code: UnreadableHeaderCode,
): void {
  if (unreadableHeaderStates.get(serverId) === code) return;
  unreadableHeaderStates.set(serverId, code);
  log.warn('custom mcp header credentials unreadable; isolating server', {
    operation: 'listCustomMcpServers',
    stage,
    code,
    serverId,
  });
}

function clearUnreadableHeader(serverId: string): void {
  if (!unreadableHeaderStates.delete(serverId)) return;
  log.info('custom mcp header credentials readable again', {
    operation: 'listCustomMcpServers',
    serverId,
  });
}

function encodeStdio(config: CustomMcpConfig, operation: 'create' | 'update'): string | null {
  if (config.transport !== 'stdio') return null;
  requireHeaderEncryption();
  try {
    return ENCRYPTED_HEADERS_PREFIX + credentials.encrypt(JSON.stringify(config.stdio));
  } catch {
    logStdioWriteFailure(operation);
    throw new Error('MCP local configuration encryption failed');
  }
}

function logStdioWriteFailure(operation: 'create' | 'update'): void {
  const key = `${operation}:stdio_encrypt_failed`;
  const now = Date.now();
  const last = stdioWriteLogAt.get(key) ?? 0;
  if (now - last < STDIO_READ_LOG_INTERVAL_MS) return;
  stdioWriteLogAt.set(key, now);
  log.warn('stdio mcp configuration encrypt failed', { operation, stage: 'encode', reason: 'stdio_encrypt_failed' });
}

function decodeStdio(raw: string | null): CustomMcpConfig['stdio'] {
  requireHeaderEncryption();
  let reason = 'stdio_format_failed';
  try {
    if (!raw?.startsWith(ENCRYPTED_HEADERS_PREFIX)) throw new Error();
    reason = 'stdio_decrypt_failed';
    const plain = credentials.decrypt(raw.slice(ENCRYPTED_HEADERS_PREFIX.length));
    reason = 'stdio_parse_failed';
    const value: unknown = JSON.parse(plain);
    reason = 'stdio_validate_failed';
    if (!isStdioMcpConfig(value)) throw new Error();
    return value;
  } catch {
    const error = new Error('MCP local configuration is unreadable') as Error & { diagnosticReason?: string };
    error.diagnosticReason = reason;
    throw error;
  }
}

function logStdioReadFailure(error: unknown): void {
  const raw = error && typeof error === 'object' ? (error as { diagnosticReason?: unknown }).diagnosticReason : undefined;
  const reason = typeof raw === 'string' && /^stdio_(format|decrypt|parse|validate)_failed$/.test(raw)
    ? raw
    : 'stdio_read_failed';
  const now = Date.now();
  const last = stdioReadLogAt.get(reason) ?? 0;
  if (now - last < STDIO_READ_LOG_INTERVAL_MS) return;
  stdioReadLogAt.set(reason, now);
  log.warn('stdio mcp configuration unreadable', { operation: 'list', stage: 'decode', reason });
}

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

function decodeEncryptedHeaders(raw: string): Record<string, string> {
  const value: unknown = JSON.parse(credentials.decrypt(raw.slice(ENCRYPTED_HEADERS_PREFIX.length)));
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      Object.values(value).some((v) => typeof v !== 'string')) {
    throw new Error('MCP header credentials are unreadable');
  }
  return value as Record<string, string>;
}

function isStoredHeadersUnreadable(raw: string): boolean {
  if (raw.startsWith(ENCRYPTED_HEADERS_PREFIX)) {
    try {
      requireHeaderEncryption();
      decodeEncryptedHeaders(raw);
      return false;
    } catch (err) {
      if (isOwnerBoundaryError(err)) throw err;
      return true;
    }
  }
  const parsed = parseHeaders(raw);
  if (Object.keys(parsed).length > 0 && canUpgradeLegacyHeaders?.() !== false) {
    try {
      requireHeaderEncryption();
    } catch (err) {
      if (isOwnerBoundaryError(err)) throw err;
      return true;
    }
  }
  return false;
}

async function rowToConfig(
  row: typeof customMcpServers.$inferSelect,
  db: ReturnType<typeof getDbClient>['drizzle'],
  options?: { isolateUnreadableHeaders?: boolean },
): Promise<CustomMcpConfig> {
  const isolate = options?.isolateUnreadableHeaders === true;
  const base = {
    id: row.id,
    name: row.name,
    transport: (MCP_TRANSPORTS.includes(row.transport as McpTransport)
      ? row.transport
      : 'http') as McpTransport,
    url: row.url,
  };
  let headers: Record<string, string>;
  if (row.headers.startsWith(ENCRYPTED_HEADERS_PREFIX)) {
    try {
      requireHeaderEncryption();
    } catch (err) {
      if (isOwnerBoundaryError(err) || !isolate) throw err;
      recordUnreadableHeader(row.id, 'availability', 'encryption_unavailable');
      return { ...base, headers: {}, headersUnreadable: true };
    }
    try {
      headers = decodeEncryptedHeaders(row.headers);
    } catch (err) {
      if (isOwnerBoundaryError(err)) throw err;
      if (!isolate) throw new Error('MCP header credentials are unreadable');
      recordUnreadableHeader(row.id, 'decrypt', 'decrypt_failed');
      return { ...base, headers: {}, headersUnreadable: true };
    }
  } else {
    headers = parseHeaders(row.headers);
    if (Object.keys(headers).length > 0 && canUpgradeLegacyHeaders?.() !== false) {
      try {
        requireHeaderEncryption();
      } catch (err) {
        if (isOwnerBoundaryError(err) || !isolate) throw err;
        recordUnreadableHeader(row.id, 'availability', 'encryption_unavailable');
        return { ...base, headers: {}, headersUnreadable: true };
      }
      try {
        const encrypted = encodeHeaders(headers);
        await db.update(customMcpServers).set({ headers: encrypted }).where(and(
          eq(customMcpServers.id, row.id), eq(customMcpServers.headers, row.headers),
          eq(customMcpServers.updatedAt, row.updatedAt),
        ));
      } catch (err) {
        if (isOwnerBoundaryError(err) || !isolate) throw err;
        recordUnreadableHeader(row.id, 'legacy_upgrade', 'legacy_upgrade_failed');
        return { ...base, headers: {}, headersUnreadable: true };
      }
    }
  }
  if (isolate) clearUnreadableHeader(row.id);
  return {
    ...base,
    headers,
    ...(row.transport === 'stdio' ? { stdio: decodeStdio(row.stdio) } : {}),
  };
}

async function listCustomMcpServers(): Promise<CustomMcpConfig[]> {
  const db = getDbClient().drizzle;
  const rows = await db
    .select()
    .from(customMcpServers)
    .orderBy(asc(customMcpServers.sortOrder), asc(customMcpServers.createdAt));
  const activeIds = new Set(rows.map((row) => row.id));
  for (const id of unreadableHeaderStates.keys()) {
    if (!activeIds.has(id)) unreadableHeaderStates.delete(id);
  }
  return Promise.all(rows.map(async (row): Promise<CustomMcpConfig> => {
    try {
      return await rowToConfig(row, db, { isolateUnreadableHeaders: true });
    } catch (error) {
      if (row.transport !== 'stdio') throw error;
      logStdioReadFailure(error);
      return { id: row.id, name: row.name, transport: 'stdio', url: '', headers: {}, readError: 'stdio-unreadable' };
    }
  }));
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
  const db = getDbClient().drizzle;
  const row = await db
    .select({ id: customMcpServers.id })
    .from(customMcpServers)
    .where(eq(customMcpServers.id, id))
    .get();
  return row != null;
}

async function createCustomMcpServer(
  config: CustomMcpConfig,
  now: number = Date.now(),
  admit?: () => void,
): Promise<CustomMcpConfig> {
  assertWritable?.();
  admit?.();
  if (config.headersUnreadable) {
    throw new Error('Cannot create custom MCP server with unreadable headers');
  }
  const c = normalizeCustomMcpConfig(config);
  const db = getDbClient().drizzle;
  const agg = await db
    .select({ maxOrder: sql<number | null>`MAX(${customMcpServers.sortOrder})` })
    .from(customMcpServers)
    .get();
  const nextOrder = (agg?.maxOrder ?? -1) + 1;
  assertWritable?.();
  admit?.();
  await db.insert(customMcpServers).values({
    id: c.id,
    name: c.name,
    transport: c.transport,
    url: c.url,
    headers: encodeHeaders(c.headers),
    stdio: encodeStdio(c, 'create'),
    sortOrder: nextOrder,
    createdAt: now,
    updatedAt: now,
  });
  return c;
}

async function updateCustomMcpServer(
  id: string,
  config: CustomMcpConfig,
  now: number = Date.now(),
  beforeCommit?: () => void | Promise<void>,
): Promise<CustomMcpConfig | null> {
  assertWritable?.();
  const c = normalizeCustomMcpConfig({ ...config, id });
  const db = getDbClient().drizzle;
  const existing = await db
    .select()
    .from(customMcpServers)
    .where(eq(customMcpServers.id, id))
    .get();
  if (!existing) return null;
  const hasNewHeaders = Object.keys(c.headers).length > 0;
  const preserveUnreadable =
    c.transport !== 'stdio' &&
    !hasNewHeaders &&
    (config.headersUnreadable === true ||
      (config.headersUnreadable === undefined && isStoredHeadersUnreadable(existing.headers)));
  const nextHeadersRaw = preserveUnreadable ? existing.headers : encodeHeaders(c.headers);
  const nextStdio = encodeStdio(c, 'update');
  await beforeCommit?.();
  assertWritable?.();
  await db
    .update(customMcpServers)
    .set({
      name: c.name,
      transport: c.transport,
      url: c.url,
      headers: nextHeadersRaw,
      stdio: nextStdio,
      updatedAt: now,
    })
    .where(eq(customMcpServers.id, id));
  if (!preserveUnreadable) clearUnreadableHeader(id);
  return preserveUnreadable && existing.headers !== '{}'
    ? { ...c, headers: {}, headersUnreadable: true }
    : c;
}

async function deleteCustomMcpServer(id: string): Promise<void> {
  assertWritable?.();
  const db = getDbClient().drizzle;
  await db.delete(customMcpServers).where(eq(customMcpServers.id, id));
  unreadableHeaderStates.delete(id);
}

return { listCustomMcpServers, listCustomMcpNamesForSetup, listCustomMcpRuntimeGenerations, getCustomMcpServer, customMcpServerExists, createCustomMcpServer, updateCustomMcpServer, deleteCustomMcpServer };
}

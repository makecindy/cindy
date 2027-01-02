import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { and, asc, desc, eq, gt, gte, inArray, isNull, lt, lte, ne, or, sql } from 'drizzle-orm';
import {
  deliverableFileExtension,
  isBotDeliverableFile,
} from '@cindy/maker-shared/bot-deliverable';
import {
  parseMessageToolUse,
  readExplicitToolResultIsError,
} from '@cindy/maker-shared/message-normalize';
import { extractTurnFiles, isDeliveryTool } from '@cindy/maker-shared/payload-summary';
import {
  describeToolUse,
  sourcePathCandidatesFromDescriptor,
} from '@cindy/maker-shared/tool-use-descriptor';

import {
  generatedFilePathKey,
  isExplicitFailedToolResult,
} from '../../shared/generatedFilePaths.js';
import {
  RECENT_OUTPUTS_DEFAULT_LIMIT,
  RECENT_OUTPUTS_MAX_LIMIT,
  RECENT_OUTPUTS_MAX_QUERY_CHARS,
  type RecentOutputAnchor,
  type RecentOutputItem,
  type RecentOutputsCursor,
  type RecentOutputsPage,
  type RecentOutputsPageOptions,
} from '../../shared/recentOutputs.js';
import { optionalBoundedString, requireObject, throwIpcError } from '../utils/ipcValidate.js';
import type { DbClient } from './client/DbClient.js';
import { historyOutlineContent, withHistoryArtifacts } from './ipc/historyViewOutline.js';
import { botSessionLinks, messages, sessions } from './schema.js';
import { ordinaryTaskSourceFilter, pluginObservableSessionFilter } from './sessionVisibility.js';

const SCAN_WINDOW_ROWS = 400;
const SCAN_BUDGET_MS = 200;
const FULL_CONTENT_MAX_CHARS = 16_384;
const RESULT_CONTENT_MAX_CHARS = 262_144;
const COMMAND_TIME_SLACK_MS = 120_000;
const STAT_TIMEOUT_MS = 1_500;

const messageRowid = () => sql<number>`${messages}.rowid`;

const SAVED_FILE_TOOL_RE = /^(?:(?:mcp[:.]|mcp__)?cindy(?:__|:|\.))?ghost_call$/;
const DOCUMENT_TOOL_RE =
  /^(?:(?:mcp[:.]|mcp__)?cindy_docs(?:__|:|\.))?(?:make_docx|make_xlsx|make_pptx|render_pdf)$/;

const HTML_EXTENSIONS = new Set(['htm', 'html', 'xhtml']);
const PACKAGE_DIRECTORY_EXTENSIONS = new Set(['key', 'numbers', 'pages']);
const WEB_ASSET_EXTENSIONS = new Set([
  ...HTML_EXTENSIONS, 'avif', 'bmp', 'gif', 'glb', 'gltf', 'ico', 'jpeg', 'jpg', 'png', 'svg', 'webp',
]);
const WORK_DIRECTORY_NAMES = new Set([
  '__mocks__', '__snapshots__', '__tests__', 'coverage', 'fixtures', 'node_modules', 'test',
  'test-results', 'tests', 'vendor',
]);
const SOURCE_ASSET_DIRECTORY_NAMES = new Set([
  'app', 'build', 'components', 'dist', 'lib', 'packages', 'public', 'src', 'static', 'templates',
]);

export interface RecentOutputFileState {
  kind: 'file' | 'directory' | 'missing' | 'unknown';
  mtimeMs: number;
}

export interface ReadRecentOutputsRuntime {
  isCurrent?: () => boolean;
  readFileState?: (filePath: string) => Promise<RecentOutputFileState>;
  now?: () => number;
  yieldBatch?: () => Promise<void>;
  windowRows?: number;
  budgetMs?: number;
}

interface ToolUseRow {
  id: string;
  clientId: string;
  sessionId: string;
  content: string;
  toolUseId: string | null;
  createdAt: number;
  sessionTitle: string;
  workingDir: string | null;
}

interface CandidateFile {
  key: string;
  path: string;
  source: 'tool' | 'command';
  delivered: boolean;
}

interface CallOutcome {
  files: CandidateFile[];
  supersededKeys: string[];
}

const EMPTY_PAGE: RecentOutputsPage = { items: [], supersededKeys: [], nextCursor: null };

export function parseRecentOutputsOptions(raw: unknown): RecentOutputsPageOptions {
  if (raw === undefined || raw === null) return {};
  const input = requireObject(raw, 'options');
  const options: RecentOutputsPageOptions = {};
  if (input.limit !== undefined) {
    if (
      typeof input.limit !== 'number' || !Number.isInteger(input.limit)
      || input.limit < 1 || input.limit > RECENT_OUTPUTS_MAX_LIMIT
    ) {
      throwIpcError(
        'INVALID_PARAMS',
        `limit must be an integer between 1 and ${RECENT_OUTPUTS_MAX_LIMIT}`,
      );
    }
    options.limit = input.limit;
  }
  if (input.before !== undefined && input.before !== null) {
    const before = requireObject(input.before, 'before');
    if (typeof before.createdAt !== 'number' || !Number.isFinite(before.createdAt)) {
      throwIpcError('INVALID_PARAMS', 'before.createdAt must be a finite number');
    }
    if (typeof before.id !== 'string' || !before.id || before.id.length > 256) {
      throwIpcError('INVALID_PARAMS', 'before.id must be a message id');
    }
    options.before = { createdAt: before.createdAt, id: before.id };
  }
  const query = optionalBoundedString(input.query, 'query', RECENT_OUTPUTS_MAX_QUERY_CHARS);
  if (query) options.query = query;
  return options;
}

async function readFileStateFromDisk(filePath: string): Promise<RecentOutputFileState> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<RecentOutputFileState>((resolve) => {
    timer = setTimeout(() => resolve({ kind: 'unknown', mtimeMs: 0 }), STAT_TIMEOUT_MS);
  });
  const read = fs.stat(filePath).then(
    (stat): RecentOutputFileState => ({
      kind: stat.isDirectory() ? 'directory' : 'file',
      mtimeMs: stat.mtimeMs,
    }),
    (error: NodeJS.ErrnoException): RecentOutputFileState => ({
      kind: error.code === 'ENOENT' || error.code === 'ENOTDIR' ? 'missing' : 'unknown',
      mtimeMs: 0,
    }),
  );
  try {
    return await Promise.race([read, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

function defaultYieldBatch(): Promise<void> {
  return new Promise((resolve) => {
    setImmediate(resolve);
  });
}

function decodeJson(value: string | null): unknown {
  if (value === null) return null;
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
}

function resolveOutputPath(raw: string, workingDir: string | null): string | null {
  if (!raw || raw.includes('\0') || /^[\\/]{2}/.test(raw)) return null;
  if (/^~[\\/]/.test(raw)) return path.join(os.homedir(), raw.slice(2));
  if (path.isAbsolute(raw)) return path.normalize(raw);
  if (!workingDir || !path.isAbsolute(workingDir) || /^[\\/]{2}/.test(workingDir)) return null;
  return path.resolve(workingDir, raw);
}

function isInside(root: string, filePath: string): boolean {
  const relative = path.relative(root, filePath);
  return relative !== '' && !relative.startsWith('..') && !path.isAbsolute(relative);
}

function isResultFile(filePath: string, workingDir: string | null): boolean {
  if (!isBotDeliverableFile({ path: filePath }, workingDir ?? undefined)) return false;
  const inWorkingDir = Boolean(workingDir) && isInside(workingDir!, filePath);
  if (!inWorkingDir && isInside(os.tmpdir(), filePath)) return false;
  const directory = path.dirname(inWorkingDir ? path.relative(workingDir!, filePath) : filePath);
  const segments = directory.split(/[\\/]/).filter((part) => part && part !== '.');
  if (segments.some((part) => part.startsWith('.') || WORK_DIRECTORY_NAMES.has(part.toLowerCase()))) {
    return false;
  }
  return !(
    inWorkingDir
    && WEB_ASSET_EXTENSIONS.has(deliverableFileExtension({ path: filePath }))
    && segments.some((part) => SOURCE_ASSET_DIRECTORY_NAMES.has(part.toLowerCase()))
  );
}

function matchesQuery(filePath: string, terms: readonly string[]): boolean {
  if (!terms.length) return true;
  const name = path.basename(filePath).normalize('NFC').toLowerCase();
  return terms.every((term) => name.includes(term));
}

async function readCallResult(
  db: DbClient['drizzle'],
  row: ToolUseRow,
  toolUseId: string,
): Promise<{ failed: boolean; text: string } | null> {
  const [result] = await db
    .select({
      content: sql<string | null>`CASE WHEN length(${messages.content}) <= ${RESULT_CONTENT_MAX_CHARS}
        THEN ${messages.content} END`,
      agentMeta: messages.agentMeta,
    })
    .from(messages)
    .where(and(
      eq(messages.sessionId, row.sessionId),
      gte(messages.createdAt, row.createdAt),
      eq(messages.role, 'tool_result'),
      eq(messages.toolUseId, toolUseId),
      isNull(messages.rewindAt),
    ))
    .orderBy(asc(messages.createdAt))
    .limit(1);
  if (!result) return null;
  const decoded = decodeJson(result.content);
  const text = typeof decoded === 'string' ? decoded : decoded == null ? '' : JSON.stringify(decoded);
  const explicit = readExplicitToolResultIsError(decodeJson(result.agentMeta));
  return { failed: explicit ?? isExplicitFailedToolResult(text), text };
}

async function readCallOutcome(
  db: DbClient['drizzle'],
  row: ToolUseRow,
  terms: readonly string[],
): Promise<CallOutcome | null> {
  const source = {
    id: row.id,
    clientId: row.clientId,
    role: 'tool_use',
    content: decodeJson(row.content),
    toolUseId: row.toolUseId,
    createdAt: new Date(row.createdAt).toISOString(),
  };
  const tool = parseMessageToolUse(source);
  if (!tool.toolUseId) return null;
  const toolName = tool.mcpToolName ?? tool.toolName;
  const hasReceipt = isDeliveryTool(toolName) || SAVED_FILE_TOOL_RE.test(toolName)
    || DOCUMENT_TOOL_RE.test(toolName);

  const files = new Map<string, CandidateFile>();
  const superseded = new Set<string>();
  for (const artifact of withHistoryArtifacts(source).historyArtifacts ?? []) {
    if (artifact.exclude === 'command') continue;
    const resolved = resolveOutputPath(artifact.path, row.workingDir);
    if (!resolved) continue;
    const key = generatedFilePathKey(resolved);
    if (artifact.exclude === 'all') {
      if (isResultFile(resolved, row.workingDir)) superseded.add(key);
    } else if (isResultFile(resolved, row.workingDir) && matchesQuery(resolved, terms)) {
      files.set(key, { key, path: resolved, source: artifact.source, delivered: false });
    }
  }
  if (!files.size && !superseded.size && !hasReceipt) return null;

  const result = await readCallResult(db, row, tool.toolUseId);
  if (!result || result.failed) return null;
  for (const file of hasReceipt ? extractTurnFiles(toolName, result.text) : []) {
    const resolved = resolveOutputPath(file.path, row.workingDir);
    if (!resolved || !matchesQuery(resolved, terms)) continue;
    const delivered = file.delivery === 'explicit';
    if (!delivered && !isResultFile(resolved, row.workingDir)) continue;
    const key = generatedFilePathKey(resolved);
    files.set(key, { key, path: resolved, source: 'tool', delivered });
  }
  for (const raw of sourcePathCandidatesFromDescriptor(describeToolUse(tool.toolName, tool.input))) {
    if (!HTML_EXTENSIONS.has(deliverableFileExtension({ path: raw }))) continue;
    const resolved = resolveOutputPath(raw, row.workingDir);
    if (resolved) superseded.add(generatedFilePathKey(resolved));
  }
  return { files: [...files.values()], supersededKeys: [...superseded] };
}

async function readAnchor(
  db: DbClient['drizzle'],
  row: ToolUseRow,
): Promise<RecentOutputAnchor | null> {
  const [anchor] = await db
    .select({ messageId: messages.id, messageClientId: messages.clientId })
    .from(messages)
    .where(and(
      eq(messages.sessionId, row.sessionId),
      lte(messages.createdAt, row.createdAt),
      eq(messages.role, 'user'),
      sql`${messages.role} IN ('user', 'assistant')`,
      isNull(messages.rewindAt),
    ))
    .orderBy(desc(messages.createdAt))
    .limit(1);
  return anchor ?? null;
}

function isListable(file: CandidateFile, state: RecentOutputFileState, createdAt: number): boolean {
  if (state.kind === 'directory') {
    return PACKAGE_DIRECTORY_EXTENSIONS.has(deliverableFileExtension({ path: file.path }));
  }
  if (file.source === 'tool') return true;
  return state.kind === 'file' && state.mtimeMs >= createdAt - COMMAND_TIME_SLACK_MS;
}

export async function readRecentOutputs(
  dbClient: DbClient,
  options: RecentOutputsPageOptions = {},
  runtime: ReadRecentOutputsRuntime = {},
): Promise<RecentOutputsPage> {
  const db = dbClient.drizzle;
  const limit = options.limit ?? RECENT_OUTPUTS_DEFAULT_LIMIT;
  const terms = (options.query ?? '').normalize('NFC').toLowerCase().split(/\s+/).filter(Boolean);
  const isCurrent = runtime.isCurrent ?? (() => true);
  const readFileState = runtime.readFileState ?? readFileStateFromDisk;
  const now = runtime.now ?? Date.now;
  const yieldBatch = runtime.yieldBatch ?? defaultYieldBatch;
  const windowRows = runtime.windowRows ?? SCAN_WINDOW_ROWS;
  const deadline = now() + (runtime.budgetMs ?? SCAN_BUDGET_MS);

  const items: RecentOutputItem[] = [];
  const seenKeys = new Set<string>();
  const supersededKeys = new Set<string>();
  let cursor: RecentOutputsCursor | null = options.before ?? null;

  while (isCurrent()) {
    const window = await db
      .select({ rowid: messageRowid(), id: messages.id, createdAt: messages.createdAt })
      .from(messages)
      .where(cursor
        ? or(
            lt(messages.createdAt, cursor.createdAt),
            and(eq(messages.createdAt, cursor.createdAt), lt(messages.id, cursor.id)),
          )
        : undefined)
      .orderBy(desc(messages.createdAt), desc(messages.id))
      .limit(windowRows);
    if (!window.length) return { items, supersededKeys: [...supersededKeys], nextCursor: null };

    const rows: ToolUseRow[] = await db
      .select({
        id: messages.id,
        clientId: messages.clientId,
        sessionId: messages.sessionId,
        content: sql<string>`CASE WHEN length(${messages.content}) <= ${FULL_CONTENT_MAX_CHARS}
          THEN ${messages.content} ELSE ${historyOutlineContent()} END`,
        toolUseId: messages.toolUseId,
        createdAt: messages.createdAt,
        sessionTitle: sessions.title,
        workingDir: sessions.workingDir,
      })
      .from(messages)
      .innerJoin(sessions, eq(sessions.id, messages.sessionId))
      .leftJoin(botSessionLinks, eq(botSessionLinks.sessionId, sessions.id))
      .where(and(
        inArray(messageRowid(), window.map((row) => row.rowid)),
        eq(messages.role, 'tool_use'),
        isNull(messages.rewindAt),
        or(isNull(sessions.clearedAt), gt(messages.createdAt, sessions.clearedAt)),
        pluginObservableSessionFilter(),
        ordinaryTaskSourceFilter(),
        ne(sessions.source, 'shared'),
        isNull(sessions.remoteHostId),
        isNull(sessions.agentDeviceId),
      ))
      .orderBy(desc(messages.createdAt), desc(messages.id));

    for (const row of rows) {
      if (!isCurrent()) return EMPTY_PAGE;
      const outcome = await readCallOutcome(db, row, terms);
      if (!outcome) continue;
      const pending = outcome.files.filter((file) =>
        !seenKeys.has(file.key) && (file.delivered || !supersededKeys.has(file.key)));
      const states = await Promise.all(pending.map((file) => readFileState(file.path)));
      const listed = pending.flatMap((file, index) =>
        isListable(file, states[index]!, row.createdAt)
          ? [{ file, missing: states[index]!.kind === 'missing' }]
          : []);
      const anchor = listed.length ? await readAnchor(db, row) : null;
      for (const { file, missing } of listed) {
        seenKeys.add(file.key);
        items.push({
          key: file.key,
          path: file.path,
          name: path.basename(file.path),
          createdAt: row.createdAt,
          missing,
          delivered: file.delivered,
          sessionId: row.sessionId,
          sessionTitle: row.sessionTitle,
          anchor,
        });
      }
      for (const key of outcome.supersededKeys) supersededKeys.add(key);
      if (items.length >= limit) {
        return {
          items,
          supersededKeys: [...supersededKeys],
          nextCursor: { createdAt: row.createdAt, id: row.id },
        };
      }
    }

    const last = window[window.length - 1]!;
    cursor = { createdAt: last.createdAt, id: last.id };
    if (window.length < windowRows) {
      return { items, supersededKeys: [...supersededKeys], nextCursor: null };
    }
    if (now() >= deadline) {
      return { items, supersededKeys: [...supersededKeys], nextCursor: cursor };
    }
    await yieldBatch();
  }
  return EMPTY_PAGE;
}

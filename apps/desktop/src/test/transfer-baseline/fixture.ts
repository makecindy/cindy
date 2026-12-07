/**
 * Deterministic synthetic tasks for the transfer baseline. No user data: every string
 * is generated from fixed vocabularies with a seeded PRNG, so two runs produce
 * byte-identical rows (ids, timestamps and text all have stable lengths).
 *
 * Shapes follow what Desktop actually persists (`packages/maker-shared/src/uiMock.ts`
 * `taskMessageRows`, `messagePersistBroadcaster.ts`): user `{ text, images, files }`,
 * assistant string, thinking `{ kind, text, durationMs, isRedacted }`, tool_use
 * `{ toolUseId, toolName, input }`, tool_result string capped by the real persist cap.
 */
import { deflateSync } from 'node:zlib';
import type {
  RemoteCollectionItem,
  RemoteDesktopCapabilities,
  RemoteLiveScreen,
} from '@cindy/device-link';
import type { AutomaticProjectIcon } from '@cindy/maker-shared/project-alias-sync';
import type { ControlledModelLocation } from '../../shared/controlledModelCatalog';
import type { InstalledGhost } from '../../shared/ghost';
import { pluginEngineProviderId, type PluginEngineView } from '../../shared/pluginEngines';
import { capToolResultTextForPersist } from '../../shared/toolResultPersistCap';

export const FIXTURE_EPOCH = Date.UTC(2026, 9, 1, 8, 0, 0);

export function createRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const ZH = [
  '先看一下', '当前实现', '这个模块', '的入口', '在启动时', '会读取配置', '然后', '把结果', '写回缓存', '需要注意',
  '边界情况', '如果为空', '直接返回', '否则', '继续处理', '下一步', '我会', '修改', '对应的', '测试',
  '运行之后', '全部通过', '还剩', '一个问题', '日志里', '可以看到', '请求', '超时了', '原因是', '重试次数',
  '设置得', '太小', '调整为', '更合理的值', '另外', '界面上', '列表', '刷新', '比较慢', '已经',
  '定位到', '查询', '没有走索引', '补上之后', '耗时', '明显下降', '最后', '整理一下', '改动', '如下',
];
const EN = [
  'const', 'result', 'await', 'export', 'function', 'return', 'session', 'history', 'controller', 'payload',
  'buffer', 'stream', 'index', 'update', 'config', 'cache', 'value', 'error', 'string', 'number',
  'import', 'from', 'interface', 'options', 'request', 'response', 'timeout', 'retry', 'items', 'length',
];
const PATHS = [
  'src/app/main.ts', 'src/app/config.ts', 'src/lib/cache.ts', 'src/lib/http.ts', 'src/ui/List.tsx',
  'src/ui/Detail.tsx', 'test/cache.test.ts', 'test/http.test.ts', 'docs/notes.md', 'scripts/build.mjs',
];

function pick<T>(random: () => number, items: readonly T[]): T {
  return items[Math.floor(random() * items.length)];
}

/** Chinese prose of roughly `chars` characters. */
export function zhProse(random: () => number, chars: number): string {
  let text = '';
  while (text.length < chars) {
    text += pick(random, ZH);
    const r = random();
    text += r < 0.12 ? '。' : r < 0.25 ? '，' : '';
    if (r > 0.97) text += '\n\n';
  }
  return text.slice(0, chars);
}

/** Code-like / log-like output of roughly `bytes` bytes (ASCII). */
export function codeText(random: () => number, bytes: number): string {
  const lines: string[] = [];
  let size = 0;
  let line = 1;
  while (size < bytes) {
    const words = 3 + Math.floor(random() * 8);
    let text = `${String(line).padStart(4, ' ')}  `;
    for (let i = 0; i < words; i++) text += `${pick(random, EN)}${random() < 0.3 ? `_${Math.floor(random() * 1000)}` : ''} `;
    text += random() < 0.2 ? `// ${pick(random, PATHS)}` : ';';
    lines.push(text);
    size += text.length + 1;
    line++;
  }
  return lines.join('\n').slice(0, bytes);
}

/** Fixed-length ids (cuid-sized) so byte counts never drift between runs. */
export function fixtureId(prefix: string, n: number): string {
  return `${prefix}${String(n).padStart(25 - prefix.length, '0')}`;
}

export interface FixtureMessageRow {
  id: string;
  clientId: string;
  sessionId: string;
  role: 'user' | 'assistant' | 'thinking' | 'tool_use' | 'tool_result';
  content: unknown;
  toolUseId: string | null;
  agentMeta?: Record<string, unknown>;
  createdAt: number;
}

export interface FixtureSessionRow {
  id: string;
  title: string;
  preview: string;
  messageCount: number;
  createdAt: number;
  updatedAt: number;
  /** Extra `sessions` columns (drizzle field names); realistic-row mode only. */
  columns?: Record<string, unknown>;
  tagIds?: string[];
}

export interface FixtureTag {
  id: string;
  name: string;
  nameCustomized: boolean;
  color: string;
  favoriteOrder: number | null;
  sortOrder: number;
  revision: number;
}

export interface FixtureTool {
  toolName: string;
  input: Record<string, unknown>;
  /** Raw output as the agent produced it (the live path sees this). */
  result: string;
}

export interface TurnShape {
  userChars: number;
  thinkingChars: number;
  /** Ordinary tool calls per turn. */
  tools: number;
  toolResultBytes: number;
  /** One large MCP-style result per turn (raw bytes, before the persist cap). */
  largeResultBytes: number;
  answerChars: number;
}

/** Ten turns × five commands + one ~879 KiB MCP result per turn (T3's fixed transcript shape). */
export const LONG_TURN: TurnShape = {
  userChars: 160,
  thinkingChars: 600,
  tools: 5,
  toolResultBytes: 3 * 1024,
  largeResultBytes: 879 * 1024,
  answerChars: 900,
};

export const SHORT_TURN: TurnShape = {
  userChars: 80,
  thinkingChars: 200,
  tools: 2,
  toolResultBytes: 1024,
  largeResultBytes: 0,
  answerChars: 300,
};

export function turnTools(random: () => number, shape: TurnShape): FixtureTool[] {
  const tools: FixtureTool[] = [];
  for (let i = 0; i < shape.tools; i++) {
    const file = pick(random, PATHS);
    switch (i % 4) {
      case 0: tools.push({ toolName: 'Bash', input: { command: `pnpm vitest run ${file}`, description: zhProse(random, 12) }, result: codeText(random, shape.toolResultBytes) }); break;
      case 1: tools.push({ toolName: 'Read', input: { file_path: `/workspace/demo/${file}` }, result: codeText(random, shape.toolResultBytes) }); break;
      case 2: tools.push({ toolName: 'Grep', input: { pattern: pick(random, EN), path: '/workspace/demo/src' }, result: codeText(random, shape.toolResultBytes) }); break;
      default: tools.push({ toolName: 'Edit', input: { file_path: `/workspace/demo/${file}`, old_string: codeText(random, 200), new_string: codeText(random, 240) }, result: 'The file has been updated.' }); break;
    }
  }
  if (shape.largeResultBytes > 0) {
    tools.push({ toolName: 'mcp__docs__search', input: { query: zhProse(random, 16), limit: 50 }, result: codeText(random, shape.largeResultBytes) });
  }
  return tools;
}

/** Build persisted rows for `turns` completed turns, exactly as Desktop would store them. */
export function buildSessionRows(sessionId: string, tag: string, seed: number, turns: number, shape: TurnShape, startAt: number): FixtureMessageRow[] {
  const random = createRandom(seed);
  const rows: FixtureMessageRow[] = [];
  let at = startAt;
  let n = 0;
  const id = () => fixtureId(`m${tag}_`, ++n);
  const push = (role: FixtureMessageRow['role'], content: unknown, toolUseId: string | null = null, agentMeta?: Record<string, unknown>) => {
    const rowId = id();
    rows.push({ id: rowId, clientId: rowId, sessionId, role, content, toolUseId, ...(agentMeta ? { agentMeta } : {}), createdAt: at });
    at += 1_000;
  };
  for (let turn = 0; turn < turns; turn++) {
    push('user', { text: zhProse(random, shape.userChars), images: [], files: [] });
    push('thinking', { kind: 'thinking', text: zhProse(random, shape.thinkingChars), durationMs: 1_500, isRedacted: false });
    for (const tool of turnTools(random, shape)) {
      const toolUseId = fixtureId(`toolu_${tag}_`, rows.length + 1);
      push('tool_use', { toolUseId, toolName: tool.toolName, input: tool.input }, toolUseId);
      push('tool_result', capToolResultTextForPersist(tool.result), toolUseId);
    }
    push('assistant', zhProse(random, shape.answerChars), null, { turnCompleted: true });
  }
  return rows;
}

export interface SidebarFixture {
  sessions: FixtureSessionRow[];
  messages: FixtureMessageRow[];
  tags?: FixtureTag[];
}

const MODELS: Array<[string, 'cc' | 'codex' | 'pi', string]> = [
  ['claude-sonnet-5', 'cc', 'anthropic'], ['claude-opus-5', 'cc', 'anthropic'], ['gpt-5.5', 'codex', 'openai'],
  ['gpt-5.5-codex', 'codex', 'openai'], ['kimi-k3', 'pi', 'kimi'], ['deepseek-v4', 'pi', 'deepseek'],
];
const TAG_COLORS = ['red', 'orange', 'amber', 'green', 'teal', 'blue', 'violet', 'pink'];
const PROJECT_WORDS = ['orbit', 'garden', 'ledger', 'atlas', 'harbor', 'signal', 'canvas', 'relay', 'summit', 'meadow'];

function hex(random: () => number, length: number): string {
  let text = '';
  while (text.length < length) text += Math.floor(random() * 16).toString(16);
  return text;
}

function uuid(random: () => number): string {
  return `${hex(random, 8)}-${hex(random, 4)}-4${hex(random, 3)}-${(8 + Math.floor(random() * 4)).toString(16)}${hex(random, 3)}-${hex(random, 12)}`;
}

/** Tags for realistic rows: a sidebar tag set like a heavy user's. */
export function buildFixtureTags(): FixtureTag[] {
  const random = createRandom(11);
  return TAG_COLORS.map((color, index) => ({
    id: fixtureId('tag', index + 1), name: zhProse(random, 2 + (index % 3)) + index, nameCustomized: index % 2 === 0,
    color, favoriteOrder: index < 3 ? index : null, sortOrder: index, revision: 1 + (index % 4),
  }));
}

/**
 * Every remaining `sessions` column (apps/desktop/src/main/localDb/schema.ts `sessions`) with a
 * per-row value: SDK session ids, usage and cost, paths, model / provider, plan JSON, timestamps.
 * Fields that change which tasks are listed or read ahead (status, source, hidden, activity
 * time) or what a history page holds (clear boundary) keep their default meaning. A few rows
 * are pinned: that reorders the list, while read-ahead ranks by activity time
 * (historyViewPrefetch.ts selectHistoryPrefetchSessions) and so picks the same tasks.
 */
function realisticColumns(random: () => number, index: number, createdAt: number, updatedAt: number): Record<string, unknown> {
  const drawn = MODELS[Math.floor(random() * MODELS.length)];
  // The long task stays a Claude Code task, so its history projection is the default one.
  const [model, agentKind, providerId] = index === 0 ? MODELS[0] : drawn;
  const project = `${PROJECT_WORDS[Math.floor(random() * PROJECT_WORDS.length)]}-${PROJECT_WORDS[index % PROJECT_WORDS.length]}`;
  const workingDir = `/Users/dev${1 + (index % 3)}/Code/${project}${index % 4 === 0 ? '' : `/packages/${pick(random, EN)}`}`;
  const cost = Math.round(random() * 40 * 1e6) / 1e6;
  const window = [200_000, 400_000, 1_000_000][Math.floor(random() * 3)];
  const later = index >= 6;
  const currency = random() < 0.3 ? 'CNY' : 'USD';
  return {
    workingDir,
    projectDir: workingDir.split('/packages/')[0],
    workspaceKind: index % 5 === 4 ? 'dialogue' : 'project',
    model,
    scheduledModelBaseline: index % 7 === 3 ? model : null,
    sdkSessionId: uuid(random),
    totalTokenUsage: Math.floor(random() * 5_000_000),
    totalCostUsd: cost,
    totalCostAmount: currency === 'CNY' ? Math.round(cost * 7.2 * 1e6) / 1e6 : cost,
    totalCostCurrency: currency,
    contextTokens: Math.floor(random() * window * 0.8),
    contextWindow: window,
    contextWindowRuntime: random() < 0.5 ? window : null,
    planModeEnabled: random() < 0.2,
    // Before the first message, so no history range is hidden.
    clearedAt: random() < 0.2 ? createdAt - 60_000 : null,
    pinnedAt: index % 9 === 4 ? updatedAt - 86_400_000 : null,
    notificationsMuted: random() < 0.1,
    summary: index % 3 === 0 ? zhProse(random, 60 + Math.floor(random() * 60)) : null,
    providerId: random() < 0.2 ? `custom-${hex(random, 10)}` : providerId,
    userSendAt: updatedAt - Math.floor(random() * 600_000),
    lastActivityAt: updatedAt,
    agentKind,
    orcaRole: later && index % 11 === 0 ? 'lead' : null,
    worktreePath: random() < 0.3 ? `${workingDir}/.cindy-worktrees/${pick(random, PROJECT_WORDS)}-${pick(random, PROJECT_WORDS)}` : null,
    usedProjectContext: random() < 0.6,
    codexHistoryHasProductPrompt: agentKind === 'codex' ? true : null,
    codexPlanJson: agentKind === 'codex'
      ? JSON.stringify({ explanation: zhProse(random, 30), plan: Array.from({ length: 3 + Math.floor(random() * 3) }, (_, i) => ({ step: zhProse(random, 20 + Math.floor(random() * 20)), status: i === 0 ? 'completed' : i === 1 ? 'in_progress' : 'pending' })) })
      : null,
    extraDirs: JSON.stringify(random() < 0.3 ? [`/Users/dev${1 + (index % 3)}/Code/${pick(random, PROJECT_WORDS)}-shared`] : []),
    writableDirs: JSON.stringify(random() < 0.2 ? [`/tmp/${hex(random, 8)}`] : []),
    remoteHostId: later && index % 13 === 0 ? `ssh-${hex(random, 12)}` : null,
    // Never after updatedAt: activity order (read-ahead ranking) stays the default one.
    lastTurnEndedAt: updatedAt - Math.floor(random() * 5_000),
  };
}

export const LONG_SESSION_ID = fixtureId('tblong', 1);
export const LONG_SESSION_TURNS = 10;
export const SIDEBAR_SESSIONS = 30;
/** Scenario v3 list-scale variant: the Mobile/Desktop list read limit (sessions:list [200, …]). */
export const LARGE_SIDEBAR_SESSIONS = 200;
/** Sessions after the long one carry a short history so the list prefetch has real pages to read. */
export const SHORT_SESSION_TURNS = 3;

export function buildFixture(sidebarSessions = SIDEBAR_SESSIONS, options: { realisticRows?: boolean } = {}): SidebarFixture {
  const sessions: FixtureSessionRow[] = [];
  const messages: FixtureMessageRow[] = [];
  const random = createRandom(7);
  // A separate stream, so the default rows stay byte-identical whether or not this mode is on.
  const realistic = createRandom(13);
  const tags = options.realisticRows ? buildFixtureTags() : undefined;
  for (let index = 0; index < sidebarSessions; index++) {
    const id = index === 0 ? LONG_SESSION_ID : fixtureId('tbside', index);
    const turns = index === 0 ? LONG_SESSION_TURNS : SHORT_SESSION_TURNS;
    const shape = index === 0 ? LONG_TURN : SHORT_TURN;
    // Most recent first: the long task is the newest, then older sidebar tasks.
    const updatedAt = FIXTURE_EPOCH - index * 3_600_000;
    const rows = buildSessionRows(id, String(index).padStart(3, '0'), 100 + index, turns, shape, updatedAt - turns * 200_000);
    messages.push(...rows);
    const createdAt = updatedAt - turns * 200_000;
    sessions.push({
      id,
      title: zhProse(random, 14 + (index % 7)),
      preview: zhProse(random, 60),
      messageCount: rows.length,
      createdAt,
      updatedAt,
      ...(tags ? {
        columns: realisticColumns(realistic, index, createdAt, updatedAt),
        tagIds: tags.filter(() => realistic() < 0.25).slice(0, 3).map((tag) => tag.id),
      } : {}),
    });
  }
  return { sessions, messages, ...(tags ? { tags } : {}) };
}

// ─── deterministic weak-net high-traffic channel fixtures (scenario v5) ─────

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buffer: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < buffer.length; i++) {
    crc = CRC32_TABLE[(crc ^ buffer[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Uint8Array): Buffer {
  const chunk = Buffer.allocUnsafe(12 + data.length);
  chunk.writeUInt32BE(data.length, 0);
  chunk.write(type, 4, 4, 'ascii');
  chunk.set(data, 8);
  chunk.writeUInt32BE(crc32(chunk.subarray(4, 8 + data.length)), 8 + data.length);
  return chunk;
}

/**
 * Build a deterministic, spec-compliant RGBA PNG data URL (`data:image/png;base64,...`).
 *
 * Pixel data is filled from a seeded PRNG so the DEFLATE stream carries realistic
 * image entropy (gzip on top of the JSON payload cannot collapse it to a few hundred
 * bytes, mirroring real PNG icons observed on the 2026-12-07 flight).
 */
export function buildDeterministicPngDataUrl(seed: number, width: number, height: number): string {
  let state = (seed ^ 0x9e3779b9) >>> 0;
  const nextByte = () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return (state >>> 24) & 0xff;
  };
  const stride = 1 + width * 4;
  const raw = Buffer.allocUnsafe(stride * height);
  for (let y = 0; y < height; y++) {
    const rowStart = y * stride;
    raw[rowStart] = 0; // PNG filter type 0 (None)
    for (let x = 0; x < width; x++) {
      const offset = rowStart + 1 + x * 4;
      raw[offset] = nextByte();
      raw[offset + 1] = nextByte();
      raw[offset + 2] = nextByte();
      raw[offset + 3] = 200 + (nextByte() & 0x37);
    }
  }
  const ihdr = Buffer.allocUnsafe(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0; // compression
  ihdr[11] = 0; // filter
  ihdr[12] = 0; // interlace
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const idat = deflateSync(raw, { level: 6 });
  const png = Buffer.concat([
    signature,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', idat),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
  return `data:image/png;base64,${png.toString('base64')}`;
}

export interface FixtureScheduleSidebarIndexRun {
  runId: string;
  scheduleId: string;
  scheduleName: string;
  scheduleStatus: 'active' | 'paused';
  scheduleSource: 'user' | 'project' | 'bot';
  nextFireAt?: number;
  workingDir?: string;
  projectConfigId?: string;
  sessionId?: string;
  status: 'completed' | 'failed' | 'interrupted' | 'running';
  costAttribution?: 'exact' | 'estimated';
  readAt?: number;
  firedAt: number;
  finishedAt?: number;
  canSwitchPluginEngine?: true;
  failureKind?: 'precheck' | 'rate-limit' | 'execution';
  preRunBlocked?: true;
  errorMsg?: string;
  failureRecovered?: boolean;
}

export interface FixtureScheduleInflightPolicy {
  runId: string;
  scheduleId: string;
  sessionId?: string;
  silent: boolean;
  schedulerOwned: boolean;
}

export interface FixtureScheduleSidebarIndexSnapshot {
  runs: FixtureScheduleSidebarIndexRun[];
  inflightRunIds: string[];
  inflightPolicies: FixtureScheduleInflightPolicy[];
}

/**
 * Deterministic `maker:schedule:list-sidebar-index-runs` snapshot (~230 KiB decoded JSON).
 * Matches `storage.ts` `listSidebarIndexRuns()` ordering: older unread runs first, then
 * retained unresolved failures, running runs, and latest per-session bindings last.
 */
export function buildScheduleSidebarIndexFixture(seed = 20261207): FixtureScheduleSidebarIndexSnapshot {
  const random = createRandom(seed + 101);
  const schedules = Array.from({ length: 24 }, (_, idx) => ({
    id: fixtureId('sched', idx + 1),
    name: `${PROJECT_WORDS[idx % PROJECT_WORDS.length]}-${zhProse(random, 8)}`,
    status: (idx % 6 === 5 ? 'paused' : 'active') as 'active' | 'paused',
    source: (['user', 'project', 'bot'] as const)[idx % 3],
    workingDir: `/Users/dev${1 + (idx % 3)}/Code/${PROJECT_WORDS[idx % PROJECT_WORDS.length]}-${PROJECT_WORDS[(idx + 3) % PROJECT_WORDS.length]}`,
    projectConfigId: idx % 3 === 1 ? `cfg_${hex(random, 10)}` : undefined,
    nextFireAt: FIXTURE_EPOCH + (idx + 1) * 900_000,
  }));

  const runs: FixtureScheduleSidebarIndexRun[] = [];
  let seq = 0;
  const makeRunId = () => fixtureId('srun', ++seq);

  // 1) 220 older unread terminal runs (oldest first, unread => readAt omitted).
  for (let i = 0; i < 220; i++) {
    const schedule = schedules[i % schedules.length];
    const firedAt = FIXTURE_EPOCH - (220 - i) * 600_000;
    const failed = i % 9 === 0;
    runs.push({
      runId: makeRunId(),
      scheduleId: schedule.id,
      scheduleName: schedule.name,
      scheduleStatus: schedule.status,
      scheduleSource: schedule.source,
      nextFireAt: schedule.nextFireAt,
      workingDir: schedule.workingDir,
      ...(schedule.projectConfigId ? { projectConfigId: schedule.projectConfigId } : {}),
      sessionId: fixtureId('tbside', (i % 190) + 1),
      status: failed ? 'failed' : 'completed',
      costAttribution: i % 4 === 0 ? 'estimated' : 'exact',
      firedAt,
      canSwitchPluginEngine: true,
      ...(failed
        ? {
            finishedAt: firedAt + 42_000,
            failureRecovered: false,
            failureKind: i % 18 === 0 ? 'rate-limit' : 'execution',
            errorMsg: `[SCHED_RUN_FAILED] ${codeText(random, 180)}`,
          }
        : {}),
    });
  }

  // 2) 26 retained unresolved failure / interrupted runs with diagnostic error messages.
  for (let i = 0; i < 26; i++) {
    const schedule = schedules[(i * 3) % schedules.length];
    const firedAt = FIXTURE_EPOCH - (60 - i) * 300_000;
    const precheck = i % 3 === 0;
    runs.push({
      runId: makeRunId(),
      scheduleId: schedule.id,
      scheduleName: schedule.name,
      scheduleStatus: schedule.status,
      scheduleSource: schedule.source,
      nextFireAt: schedule.nextFireAt,
      workingDir: schedule.workingDir,
      ...(schedule.projectConfigId ? { projectConfigId: schedule.projectConfigId } : {}),
      sessionId: fixtureId('tbside', 100 + i),
      status: i % 4 === 3 ? 'interrupted' : 'failed',
      costAttribution: 'exact',
      readAt: firedAt + 90_000,
      firedAt,
      finishedAt: firedAt + 35_000,
      failureRecovered: false,
      failureKind: precheck ? 'precheck' : 'execution',
      ...(precheck ? { preRunBlocked: true as const } : {}),
      errorMsg: `[PRECHECK_OR_EXEC_ERR] ${codeText(random, 240)}`,
    });
  }

  // 3) 2 running runs (paired with inflightRunIds & inflightPolicies).
  const inflightRunIds: string[] = [];
  const inflightPolicies: FixtureScheduleInflightPolicy[] = [];
  for (let i = 0; i < 2; i++) {
    const schedule = schedules[i];
    const runId = makeRunId();
    const sessionId = i === 0 ? LONG_SESSION_ID : fixtureId('tbside', 2);
    inflightRunIds.push(runId);
    inflightPolicies.push({
      runId,
      scheduleId: schedule.id,
      sessionId,
      silent: i === 1,
      schedulerOwned: true,
    });
    runs.push({
      runId,
      scheduleId: schedule.id,
      scheduleName: schedule.name,
      scheduleStatus: schedule.status,
      scheduleSource: schedule.source,
      nextFireAt: schedule.nextFireAt,
      workingDir: schedule.workingDir,
      ...(schedule.projectConfigId ? { projectConfigId: schedule.projectConfigId } : {}),
      status: 'running',
      costAttribution: 'exact',
      firedAt: FIXTURE_EPOCH - 15_000 + i * 5_000,
    });
  }

  // 4) 270 latest per-session runs at the tail (authoritative sidebar ownership).
  for (let i = 0; i < 270; i++) {
    const schedule = schedules[i % schedules.length];
    const firedAt = FIXTURE_EPOCH - (220 - i) * 120_000;
    const sessionId = i === 0 ? LONG_SESSION_ID : fixtureId('tbside', i);
    runs.push({
      runId: makeRunId(),
      scheduleId: schedule.id,
      scheduleName: schedule.name,
      scheduleStatus: schedule.status,
      scheduleSource: schedule.source,
      nextFireAt: schedule.nextFireAt,
      workingDir: schedule.workingDir,
      ...(schedule.projectConfigId ? { projectConfigId: schedule.projectConfigId } : {}),
      sessionId,
      status: 'completed',
      costAttribution: 'exact',
      readAt: firedAt + 60_000,
      firedAt,
      canSwitchPluginEngine: true,
    });
  }

  return { runs, inflightRunIds, inflightPolicies };
}

/**
 * Apply a minimal deterministic mutation (1 newly finished unread run) to measure
 * warm-changed re-transfer cost when `ifNoneMatch` misses.
 */
export function mutateScheduleSidebarIndex(
  snapshot: FixtureScheduleSidebarIndexSnapshot,
  step: number,
): FixtureScheduleSidebarIndexSnapshot {
  const anchor = snapshot.runs.at(-1);
  if (!anchor) return snapshot;
  const firedAt = FIXTURE_EPOCH + step * 60_000;
  const updatedRun: FixtureScheduleSidebarIndexRun = {
    ...anchor,
    runId: fixtureId('srunm', step),
    firedAt,
    readAt: undefined,
    status: 'completed',
  };
  return {
    runs: [...snapshot.runs.slice(0, -1), updatedRun],
    inflightRunIds: [...snapshot.inflightRunIds],
    inflightPolicies: snapshot.inflightPolicies.map((policy) => ({ ...policy })),
  };
}

export const WEAK_NET_PROJECT_KEYS = [
  'local:/Users/dev1/Code/orbit-garden',
  'local:/Users/dev2/Code/ledger-atlas',
  'local:/Users/dev3/Code/harbor-signal',
  'local:/Users/dev1/Code/canvas-relay',
] as const;

export const EMPTY_AUTOMATIC_PROJECT_ICON: AutomaticProjectIcon = {
  image: null,
  source: '',
  kind: 'none',
  candidate: false,
};

/**
 * Deterministic `sidebar-settings:get-project-auto-icon` payloads (~200 KiB PNG data URL each,
 * matching the ~203 KiB per-icon inflight transfers while staying under PROJECT_ICON_UPLOAD_LIMIT).
 */
export function buildProjectAutoIconsFixture(seed = 20261207): Record<string, AutomaticProjectIcon> {
  const kinds: ReadonlyArray<AutomaticProjectIcon['kind']> = ['local', 'website', 'github', 'local'];
  const icons: Record<string, AutomaticProjectIcon> = {};
  WEAK_NET_PROJECT_KEYS.forEach((projectKey, idx) => {
    icons[projectKey] = {
      image: buildDeterministicPngDataUrl(seed + 200 + idx * 17, 192, 192),
      source: idx === 0
        ? 'public/apple-touch-icon.png'
        : idx === 1
          ? `https://assets.example.invalid/projects/${PROJECT_WORDS[idx]}/icon.png`
          : idx === 2
            ? `https://github.com/example/${PROJECT_WORDS[idx]}.png`
            : 'assets/icon.png',
      kind: kinds[idx],
      candidate: false,
    };
  });
  return icons;
}

const COMPOSER_PLUGIN_SPECS = [
  { id: 'cindy-calendar', name: 'Calendar Pulse', command: 'calendar', tools: ['list_events', 'create_event', 'check_availability'] },
  { id: 'cindy-mail', name: 'Mail Triage', command: 'mail', tools: ['search_inbox', 'read_thread', 'draft_reply'] },
  { id: 'cindy-jira', name: 'Issue Tracker', command: 'issue', tools: ['query_issues', 'update_status', 'add_comment'] },
  { id: 'cindy-docs', name: 'Knowledge Base', command: 'docs', tools: ['search_pages', 'read_page', 'append_note'] },
  { id: 'cindy-ci', name: 'Build Pipelines', command: 'ci', tools: ['list_runs', 'read_logs', 'retry_job'] },
  { id: 'cindy-metrics', name: 'Telemetry Watch', command: 'metrics', tools: ['query_series', 'list_alerts', 'explain_spike'] },
  { id: 'cindy-design', name: 'Design Tokens', command: 'design', tools: ['inspect_frame', 'export_tokens', 'compare_diff'] },
  { id: 'cindy-release', name: 'Release Desk', command: 'release', tools: ['prepare_notes', 'check_gates', 'tag_candidate'] },
  { id: 'cindy-legacy-disabled', name: 'Archive Helper', command: 'archive', tools: ['list_snapshots'] },
] as const;

/**
 * Deterministic installed plugin catalog (`InstalledGhost[]`) for `ghosts:composer-list`.
 * The 8 enabled plugins carry ~100 KiB deterministic PNG data URLs each (~830 KiB decoded total),
 * served via production `createGhostComposerListHandlerCore` (supporting `iconRefs: 1` / `knownIcons`).
 */
export function buildComposerPluginsFixture(seed = 20261207): InstalledGhost[] {
  const random = createRandom(seed + 303);
  return COMPOSER_PLUGIN_SPECS.map((spec, idx) => {
    const enabled = idx < 8;
    const iconDataUrl = enabled ? buildDeterministicPngDataUrl(seed + 350 + idx * 19, 140, 140) : undefined;
    return {
      manifest: {
        schemaVersion: 3,
        id: spec.id,
        name: spec.name,
        version: `1.${idx}.0`,
        description: zhProse(random, 48),
        command: spec.command,
        kind: 'chip',
        entry: 'index.js',
        skill: { items: [{ dir: 'skill', name: spec.command, description: spec.name }] },
        tools: spec.tools.map((toolName) => ({
          name: toolName,
          description: `${spec.name}: ${zhProse(random, 32)}`,
          parameters: {
            type: 'object',
            properties: {
              query: { type: 'string', description: 'Filter expression' },
              limit: { type: 'number', description: 'Maximum records to return' },
            },
            required: ['query'],
          },
        })),
      },
      dir: `/virtual/brain/${spec.id}`,
      namespace: null,
      namespaceState: 'confirmed',
      instanceKey: spec.id,
      enabled,
      approval: { state: 'approved', revision: uuid(random) },
      ...(iconDataUrl ? { iconDataUrl } : {}),
    };
  });
}

/** Mutate one plugin's tool metadata without changing any plugin icon (tests `iconRefs` reuse). */
export function mutateComposerPlugins(ghosts: readonly InstalledGhost[], step: number): InstalledGhost[] {
  return ghosts.map((ghost, idx) => {
    if (idx !== 0) return ghost;
    return {
      ...ghost,
      manifest: {
        ...ghost.manifest,
        version: `1.0.${step}`,
        tools: (ghost.manifest.tools ?? []).map((tool, toolIdx) =>
          toolIdx === 0 ? { ...tool, description: `${tool.description} [rev ${step}]` } : tool,
        ),
      },
    };
  });
}

export interface FixtureRemoteResourcesBundle {
  plugins: RemoteCollectionItem[];
  teammates: RemoteCollectionItem[];
  botGroups: RemoteCollectionItem[];
}

/**
 * Deterministic multi-collection data for `maker:remote-resources:list`:
 *  - `plugins`: 8 plugin resources carrying deterministic ~93 KiB PNG avatars (~774 KiB decoded);
 *  - `teammates`: 18 teammate resources with realistic localized status, activity & snooze metadata;
 *  - `bot-groups`: 12 group resources with member references & previews.
 */
export function buildRemoteResourcesFixture(seed = 20261207): FixtureRemoteResourcesBundle {
  const random = createRandom(seed + 404);
  const plugins: RemoteCollectionItem[] = COMPOSER_PLUGIN_SPECS.slice(0, 8).map((spec, idx) => {
    const iconDataUrl = buildDeterministicPngDataUrl(seed + 450 + idx * 23, 136, 136);
    return {
      ref: { collectionId: 'plugins', kind: 'plugin', id: spec.id },
      revision: `rev-${idx + 1}-0`,
      pluginOrder: { addedAt: FIXTURE_EPOCH - (8 - idx) * 86_400_000, recentIndex: idx },
      display: {
        title: spec.name,
        subtitle: zhProse(random, 42),
        preview: idx < 3 ? zhProse(random, 68) : undefined,
        ...(idx < 3
          ? {
              timestamp: FIXTURE_EPOCH - idx * 300_000,
              badges: [{ accessibilityLabel: 'Unread', tone: 'positive' as const }],
            }
          : {}),
        avatar: { kind: 'asset', value: iconDataUrl, fallbackText: spec.name.slice(0, 1) },
        status: { label: 'enabled', tone: 'neutral' as const },
      },
      links: [],
      actions: [
        { id: 'open:panel', label: 'panel', disabled: false },
        { id: 'disable', label: 'Disable' },
      ],
    };
  });

  const teammates: RemoteCollectionItem[] = Array.from({ length: 18 }, (_, idx) => {
    const botId = fixtureId('bot', idx + 1);
    const sessionId = fixtureId('tbside', idx + 1);
    const lastReplyAt = FIXTURE_EPOCH - idx * 420_000;
    return {
      ref: { collectionId: 'teammates', kind: 'bot', id: botId },
      revision: `v1:${idx}:${lastReplyAt}`,
      display: {
        title: `${PROJECT_WORDS[idx % PROJECT_WORDS.length]} 助手 ${idx + 1}`,
        subtitle: zhProse(random, 36),
        preview: zhProse(random, 72),
        timestamp: lastReplyAt,
        lastReplyAt,
        lastReadAt: idx % 3 === 0 ? lastReplyAt - 60_000 : lastReplyAt,
        ...(idx < 2 ? { teammateActivity: { phase: 'thinking' } } : {}),
        inboxSnooze: { snoozedUntil: null, snoozedAt: null, userSendAt: new Date(lastReplyAt - 30_000).toISOString() },
        avatar: { kind: 'emoji', value: '🤖', fallbackText: '助' },
        status: {
          label: { fallback: 'Available', translations: { 'zh-CN': '可用', 'zh-TW': '可用', ja: '利用可能' } },
          tone: 'positive',
        },
        ...(idx % 3 === 0 ? { badges: [{ label: '1', accessibilityLabel: '1 unread', tone: 'positive' }] } : {}),
      },
      links: [
        { rel: 'conversation', target: { kind: 'session', sessionId } },
        { rel: 'following', target: { kind: 'session', sessionId: LONG_SESSION_ID } },
      ],
      actions: [
        { id: 'read', label: 'Mark read' },
        { id: 'management:settings', label: 'Settings' },
      ],
    };
  });

  const botGroups: RemoteCollectionItem[] = Array.from({ length: 12 }, (_, idx) => {
    const groupId = fixtureId('bgrp', idx + 1);
    const ts = FIXTURE_EPOCH - idx * 900_000;
    return {
      ref: { collectionId: 'bot-groups', kind: 'bot-group', id: groupId },
      revision: `grp-${idx}-0`,
      display: {
        title: `协同频道 ${PROJECT_WORDS[idx % PROJECT_WORDS.length]} #${idx + 1}`,
        subtitle: zhProse(random, 28),
        preview: zhProse(random, 64),
        timestamp: ts,
        lastReplyAt: ts,
        avatar: { kind: 'text', value: `G${idx + 1}`, fallbackText: 'G' },
        status: { label: 'Active', tone: 'positive' },
      },
      links: [
        { rel: 'member', target: { kind: 'resource', ref: { collectionId: 'teammates', kind: 'bot', id: fixtureId('bot', (idx % 18) + 1) } } },
        { rel: 'member', target: { kind: 'resource', ref: { collectionId: 'teammates', kind: 'bot', id: fixtureId('bot', ((idx + 1) % 18) + 1) } } },
      ],
      actions: [{ id: 'open', label: 'Open group' }],
    };
  });

  return { plugins, teammates, botGroups };
}

/** Mutate one item in `plugins` and one in `teammates` (simulating a single-item change between polls). */
export function mutateRemoteResources(
  bundle: FixtureRemoteResourcesBundle,
  step: number,
): FixtureRemoteResourcesBundle {
  const ts = FIXTURE_EPOCH + step * 60_000;
  return {
    plugins: bundle.plugins.map((item, idx) =>
      idx === 0
        ? {
            ...item,
            revision: `rev-1-${step}`,
            display: { ...item.display, timestamp: ts, preview: `Updated status at step ${step}` },
          }
        : item,
    ),
    teammates: bundle.teammates.map((item, idx) =>
      idx === 0
        ? {
            ...item,
            revision: `v1:0:${ts}`,
            display: { ...item.display, timestamp: ts, lastReplyAt: ts },
          }
        : item,
    ),
    botGroups: bundle.botGroups,
  };
}

export interface FixtureRemoteDesktopBundle {
  capabilities: RemoteDesktopCapabilities;
  screens: RemoteLiveScreen[];
}

/** Deterministic `device-link:remote-desktop:v1` (`capabilities` & `screens`) fixture. */
export function buildRemoteDesktopFixture(): FixtureRemoteDesktopBundle {
  return {
    capabilities: {
      version: 1,
      enabled: true,
      canControl: true,
      platform: 'darwin',
      displays: [
        { id: '1', name: 'Built-in Retina Display', width: 1728, height: 1117 },
        { id: '2', name: 'Studio Display', width: 2560, height: 1440 },
      ],
      permissions: { screenRecording: 'granted', accessibility: 'granted' },
      videoSettings: true,
      trickleIce: true,
      channelRequests: true,
      signalingContinuity: true,
      liveScreens: true,
    },
    screens: [
      {
        plugin: 'cindy-ios-simulator',
        pluginIdentity: 'cindy-ios-simulator',
        pluginName: 'iOS Simulator',
        id: 'sim-iphone-17-pro',
        name: 'iPhone 17 Pro',
        platform: 'ios',
        state: 'running',
        taskIds: [LONG_SESSION_ID, fixtureId('tbside', 1)],
      },
      {
        plugin: 'cindy-android-emulator',
        pluginIdentity: 'cindy-android-emulator',
        pluginName: 'Android Emulator',
        id: 'emu-pixel-10',
        name: 'Pixel 10 API 36',
        platform: 'android',
        state: 'off',
        taskIds: [],
      },
    ],
  };
}

export interface FixtureModelCatalogBundle {
  locations: ControlledModelLocation[];
  providersByLocation: Record<string, unknown>;
  pluginEnginesByLocation: Record<string, PluginEngineView[]>;
  capabilitiesByLocation: Record<string, Record<string, unknown>>;
}

/**
 * Deterministic `maker:model-catalog:read` fixture for concurrent background reads
 * (`locations` + per-source `maker:provider:list`, `maker:list-plugin-engines`, `maker:get-capabilities`).
 */
export function buildModelCatalogFixture(seed = 20261207): FixtureModelCatalogBundle {
  const random = createRandom(seed + 505);
  const locations: ControlledModelLocation[] = [
    { agentDeviceId: 'baseline-peer-studio', name: 'Mac Studio' },
    { agentDeviceId: 'baseline-peer-linux', name: 'Linux Dev Box' },
    {
      agentDeviceId: 'share:baseline-share-01',
      name: 'Team Shared Providers',
      favoriteSource: {
        shareId: 'baseline-share-01',
        memberId: 'member-baseline-01',
        providerId: 'anthropic',
        owner: { region: 'global' },
      },
    },
  ];

  const makeProviders = (locIdx: number) => ({
    providers: Array.from({ length: 8 }, (_, pIdx) => ({
      id: pIdx === 0 ? 'anthropic' : pIdx === 1 ? 'openai' : `provider-${locIdx}-${pIdx}`,
      name: `Provider ${locIdx + 1}-${pIdx + 1}`,
      logoKind: pIdx === 0 ? 'anthropic' : pIdx === 1 ? 'openai' : 'custom',
      enabled: true,
      configured: true,
      models: Array.from({ length: 6 }, (_, mIdx) => ({
        id: `model-${locIdx}-${pIdx}-${mIdx}`,
        displayName: `Model ${pIdx + 1}.${mIdx + 1} (${PROJECT_WORDS[(pIdx + mIdx) % PROJECT_WORDS.length]})`,
        description: zhProse(random, 24),
        contextWindow: [200_000, 400_000, 1_000_000][mIdx % 3],
        supportsVision: true,
        supportsFastMode: mIdx % 2 === 0,
        efforts: ['low', 'medium', 'high'],
      })),
    })),
    revision: `catalog-loc-${locIdx}-v1`,
  });

  const makePluginEngines = (locIdx: number): PluginEngineView[] =>
    [0, 1].map((eIdx) => {
      const key = `baseline-harness-${locIdx}:engine-${eIdx}`;
      return {
        key,
        providerId: pluginEngineProviderId(key),
        ghostId: `baseline-harness-${locIdx}`,
        harnessId: `engine-${eIdx}`,
        name: `Plugin Engine ${locIdx + 1}.${eIdx + 1}`,
        description: zhProse(random, 28),
        models: Array.from({ length: 4 }, (_, mIdx) => ({
          id: `acp-model-${locIdx}-${eIdx}-${mIdx}`,
          displayName: `ACP Model ${eIdx + 1}.${mIdx + 1}`,
          description: zhProse(random, 20),
          efforts: ['low', 'medium', 'high'],
        })),
        defaultModelAllowed: true,
        permissionModes: [
          { id: 'ask', displayName: 'Ask before edits' },
          { id: 'auto', displayName: 'Auto approve' },
        ],
        defaultPermissionMode: 'ask',
        availability: { state: 'available', version: '1.0.0' },
        remoteUse: { supported: true, enabled: true, shareSupported: true },
      };
    });

  const providersByLocation: Record<string, unknown> = {};
  const pluginEnginesByLocation: Record<string, PluginEngineView[]> = {};
  const capabilitiesByLocation: Record<string, Record<string, unknown>> = {};

  locations.forEach((loc, idx) => {
    providersByLocation[loc.agentDeviceId] = makeProviders(idx);
    pluginEnginesByLocation[loc.agentDeviceId] = makePluginEngines(idx);
    capabilitiesByLocation[loc.agentDeviceId] = {
      'claude-code': { installed: true, ready: true, version: '2.1.0', models: ['claude-sonnet-5', 'claude-opus-5'], supportsFastMode: true },
      codex: { installed: true, ready: true, version: '0.174.0', models: ['gpt-5.5', 'gpt-5.5-codex'], supportsFastMode: true },
      pi: { installed: true, ready: true, version: '1.8.0', models: ['kimi-k3', 'deepseek-v4'], supportsFastMode: false },
    };
  });

  return { locations, providersByLocation, pluginEnginesByLocation, capabilitiesByLocation };
}

export interface WeakNetFixtureBundle {
  scheduleIndex: FixtureScheduleSidebarIndexSnapshot;
  projectAutoIcons: Record<string, AutomaticProjectIcon>;
  composerPlugins: InstalledGhost[];
  remoteResources: FixtureRemoteResourcesBundle;
  remoteDesktop: FixtureRemoteDesktopBundle;
  modelCatalog: FixtureModelCatalogBundle;
}

/**
 * Complete deterministic non-empty fixture covering every high-traffic channel exposed
 * in the 2026-12-07 in-flight weak-network log analysis.
 */
export function buildWeakNetFixture(seed = 20261207): WeakNetFixtureBundle {
  return {
    scheduleIndex: buildScheduleSidebarIndexFixture(seed),
    projectAutoIcons: buildProjectAutoIconsFixture(seed),
    composerPlugins: buildComposerPluginsFixture(seed),
    remoteResources: buildRemoteResourcesFixture(seed),
    remoteDesktop: buildRemoteDesktopFixture(),
    modelCatalog: buildModelCatalogFixture(seed),
  };
}

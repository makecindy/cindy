import { promises as fs } from 'node:fs';
import path from 'node:path';
import type { CompanionModelRoute, ModelRoute } from '@cindy/maker-shared/model-route';

import { CORE_MEMORY_INDEX_MAX_BYTES, readProjectCoreMemoryIndex } from '@cindy/maker-core';
import { teammateProjectMemoryDir } from './botProjectMemory.js';
import {
  buildTidyRunChangeDetail,
  captureTeammatesTidySnapshot,
  controlledSnapshotErrorCode,
  createTidyRunId,
  isValidTidyRunId,
  pruneTidyRunChanges,
  readTidyRunChangeDetailView,
  undoTidyRunChanges,
  writeTidyRunChangeDetail,
  type CaptureSnapshotResult,
  type TidyChangeStatus,
  type TidyDetailReadFailure,
  type TidyRunChangeDetailView,
  type TidyRunUndoResult,
  type TidyUndoWriteFailure,
} from './memoryTidyChangesCore.js';
import { hasManualTeammateWriteOverlap } from './memoryTidyWriteActivityCore.js';

export const MEMORY_TIDY_CADENCES = ['weekly', 'biweekly', 'monthly', 'off'] as const;
export type MemoryTidyCadence = (typeof MEMORY_TIDY_CADENCES)[number];
export const DEFAULT_MEMORY_TIDY_CADENCE: MemoryTidyCadence = 'weekly';

export const GLOBAL_MEMORY_TIDY_STATE_FILE = 'global-memory-tidy-state.json';

const DAY_MS = 24 * 60 * 60 * 1000;
export const TIDY_MIN_HUMAN_MESSAGES = 30;
export const TIDY_FILE_CHANGE_MIN_AGE_MS = 14 * DAY_MS;
export const TIDY_CORE_INDEX_SOFT_BYTES = 2048;
export const TIDY_MAX_BOTS_PER_RUN = 4;
export const TIDY_ERROR_RETRY_BACKOFF_MS = 6 * 60 * 60 * 1000;
export const TIDY_HISTORY_LIMIT = 20;
const WALK_ENTRY_BUDGET = 1500;
const SKIPPED_DIRS = new Set(['node_modules', '__pycache__', 'venv', '.venv']);
const NON_RECORD_MEMORY_FILES = new Set(['README.md', 'USER.md']);

export function isMemoryTidyCadence(value: unknown): value is MemoryTidyCadence {
  return typeof value === 'string' && (MEMORY_TIDY_CADENCES as readonly string[]).includes(value);
}

export function cadenceIntervalMs(cadence: MemoryTidyCadence): number {
  switch (cadence) {
    case 'weekly': return 7 * DAY_MS;
    case 'biweekly': return 14 * DAY_MS;
    case 'monthly': return 30 * DAY_MS;
    case 'off': return Number.POSITIVE_INFINITY;
  }
}

export interface GlobalTidyBotWatermark {
  reviewedAt: number;
  filesSince: number;
}

export const TIDY_FAILURE_REASONS = ['usage-limited', 'timeout', 'not-ready', 'no-model', 'failed'] as const;
export type TidyFailureReason = (typeof TIDY_FAILURE_REASONS)[number];

export interface GlobalMemoryTidyRunRecord {
  id?: string;
  trigger: 'manual' | 'scheduled';
  startedAt: number;
  finishedAt: number;
  outcome: 'idle' | 'updated' | 'error';
  reason?: TidyFailureReason;
  changeStatus?: TidyChangeStatus;
  changedFileCount?: number;
  undoableFileCount?: number;
  undoneAt?: number;
}

export interface GlobalMemoryTidyState {
  version: 1;
  cadenceOverride?: MemoryTidyCadence;
  baselineAt: number;
  lastRunAt: number;
  lastErrorAt: number;
  lastOutcome: 'idle' | 'updated' | 'skipped' | 'error' | null;
  lastSummary: string;
  lastTouchedBots: string[];
  bots: Record<string, GlobalTidyBotWatermark>;
  globalSkillsReviewedAt: number;
  recentRuns: GlobalMemoryTidyRunRecord[];
}

export function resolveEffectiveCadence(state: Pick<GlobalMemoryTidyState, 'cadenceOverride'>): MemoryTidyCadence {
  return state.cadenceOverride ?? DEFAULT_MEMORY_TIDY_CADENCE;
}

export interface GlobalMemoryTidyStatus {
  cadence: MemoryTidyCadence;
  isCustomCadence: boolean;
  running: boolean;
  undoing?: boolean;
  lastRunAt: number | null;
  lastOutcome: GlobalMemoryTidyState['lastOutcome'];
  lastSummary: string;
  lastTouchedBots: string[];
  nextEligibleAt: number | null;
  recentRuns?: GlobalMemoryTidyRunRecord[];
}

export interface TidyTeammateInput {
  botId: string;
  displayName: string;
  workspace: string;
  memoryEnabled: boolean;
}

export interface TidyTeammateCandidate {
  botId: string;
  displayName: string;
  workspace: string;
  memoryEnabled: boolean;
  humanMessages: number;
  messagesSince: number;
  changedMemoryFiles: string[];
  changedSkillFiles: string[];
  coreIndexBytes: number;
  coreIndexPreview: string;
  urgencyScore: number;
}

export interface GlobalMemoryTidyPlan {
  shouldRun: boolean;
  reason: 'backlog' | 'manual' | 'no-backlog' | 'no-teammates';
  candidates: TidyTeammateCandidate[];
  omittedCount: number;
  globalSkillsDir: string;
  changedGlobalSkills: string[];
  allCoreOutlines: Array<{ botId: string; displayName: string; corePreview: string }>;
  installedGlobalSkills: Array<{ name: string; description: string }>;
}

export function defaultTidyState(): GlobalMemoryTidyState {
  return {
    version: 1,
    baselineAt: 0,
    lastRunAt: 0,
    lastErrorAt: 0,
    lastOutcome: null,
    lastSummary: '',
    lastTouchedBots: [],
    bots: {},
    globalSkillsReviewedAt: 0,
    recentRuns: [],
  };
}

function toFailureReason(value: unknown): TidyFailureReason {
  return TIDY_FAILURE_REASONS.find((reason) => reason === value) ?? 'failed';
}

function isDisplayableTime(value: unknown): value is number {
  return typeof value === 'number' && !Number.isNaN(new Date(value).getTime());
}

function parseNonNegativeInt(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : undefined;
}

function parseRecentRuns(value: unknown): GlobalMemoryTidyRunRecord[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((entry: unknown): GlobalMemoryTidyRunRecord[] => {
    if (!entry || typeof entry !== 'object') return [];
    const {
      id,
      trigger,
      startedAt,
      finishedAt,
      outcome,
      reason,
      changeStatus,
      changedFileCount,
      undoableFileCount,
      undoneAt,
    } = entry as Record<string, unknown>;
    if (trigger !== 'manual' && trigger !== 'scheduled') return [];
    if (outcome !== 'idle' && outcome !== 'updated' && outcome !== 'error') return [];
    if (!isDisplayableTime(startedAt)) return [];
    if (!isDisplayableTime(finishedAt)) return [];
    const validId = isValidTidyRunId(id) ? id : undefined;
    const validChangeStatus: TidyChangeStatus | undefined =
      changeStatus === 'recorded' && validId
        ? 'recorded'
        : changeStatus === 'unavailable'
          ? 'unavailable'
          : undefined;
    const validChangedCount = validChangeStatus === 'recorded' ? parseNonNegativeInt(changedFileCount) : undefined;
    const validUndoableCount = validChangeStatus === 'recorded' ? parseNonNegativeInt(undoableFileCount) : undefined;
    const validUndoneAt = isDisplayableTime(undoneAt) ? undoneAt : undefined;
    return [{
      ...(validId ? { id: validId } : {}),
      trigger,
      startedAt,
      finishedAt,
      outcome,
      ...(outcome === 'error' ? { reason: toFailureReason(reason) } : {}),
      ...(validChangeStatus ? { changeStatus: validChangeStatus } : {}),
      ...(validChangedCount !== undefined ? { changedFileCount: validChangedCount } : {}),
      ...(validUndoableCount !== undefined ? { undoableFileCount: validUndoableCount } : {}),
      ...(validUndoneAt !== undefined ? { undoneAt: validUndoneAt } : {}),
    }];
  }).slice(0, TIDY_HISTORY_LIMIT);
}

export async function readGlobalMemoryTidyState(ownerRoot: string): Promise<GlobalMemoryTidyState> {
  const file = path.join(ownerRoot, GLOBAL_MEMORY_TIDY_STATE_FILE);
  try {
    const raw = await fs.readFile(file, 'utf8');
    const parsed = JSON.parse(raw) as Partial<GlobalMemoryTidyState> & { cadence?: unknown };
    const cadenceOverride = isMemoryTidyCadence(parsed.cadenceOverride)
      ? parsed.cadenceOverride
      : (isMemoryTidyCadence(parsed.cadence) && parsed.cadence !== DEFAULT_MEMORY_TIDY_CADENCE
        ? parsed.cadence
        : undefined);
    return {
      version: 1,
      ...(cadenceOverride !== undefined ? { cadenceOverride } : {}),
      baselineAt: typeof parsed.baselineAt === 'number' && Number.isFinite(parsed.baselineAt) ? parsed.baselineAt : 0,
      lastRunAt: typeof parsed.lastRunAt === 'number' && Number.isFinite(parsed.lastRunAt) ? parsed.lastRunAt : 0,
      lastErrorAt: typeof parsed.lastErrorAt === 'number' && Number.isFinite(parsed.lastErrorAt) ? parsed.lastErrorAt : 0,
      lastOutcome:
        parsed.lastOutcome === 'idle' || parsed.lastOutcome === 'updated'
        || parsed.lastOutcome === 'skipped' || parsed.lastOutcome === 'error'
          ? parsed.lastOutcome
          : null,
      lastSummary: typeof parsed.lastSummary === 'string' ? parsed.lastSummary.slice(0, 1000) : '',
      lastTouchedBots: Array.isArray(parsed.lastTouchedBots)
        ? parsed.lastTouchedBots.filter((v): v is string => typeof v === 'string').slice(0, 32)
        : [],
      bots: parsed.bots && typeof parsed.bots === 'object' && !Array.isArray(parsed.bots)
        ? parsed.bots
        : {},
      globalSkillsReviewedAt:
        typeof parsed.globalSkillsReviewedAt === 'number' && Number.isFinite(parsed.globalSkillsReviewedAt)
          ? parsed.globalSkillsReviewedAt
          : 0,
      recentRuns: parseRecentRuns(parsed.recentRuns),
    };
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT' || error instanceof SyntaxError) {
      return defaultTidyState();
    }
    throw error;
  }
}

export async function writeGlobalMemoryTidyState(
  ownerRoot: string,
  state: GlobalMemoryTidyState,
  assertWritable?: () => void,
): Promise<void> {
  assertWritable?.();
  await fs.mkdir(ownerRoot, { recursive: true });
  const file = path.join(ownerRoot, GLOBAL_MEMORY_TIDY_STATE_FILE);
  const tmp = `${file}.${crypto.randomUUID()}.tmp`;
  const persisted: GlobalMemoryTidyState = {
    version: 1,
    ...(state.cadenceOverride !== undefined ? { cadenceOverride: state.cadenceOverride } : {}),
    baselineAt: state.baselineAt,
    lastRunAt: state.lastRunAt,
    lastErrorAt: state.lastErrorAt,
    lastOutcome: state.lastOutcome,
    lastSummary: state.lastSummary,
    lastTouchedBots: state.lastTouchedBots,
    bots: state.bots,
    globalSkillsReviewedAt: state.globalSkillsReviewedAt,
    recentRuns: state.recentRuns,
  };
  assertWritable?.();
  const handle = await fs.open(tmp, 'wx');
  try {
    try {
      assertWritable?.();
      await handle.writeFile(`${JSON.stringify(persisted, null, 2)}\n`, 'utf8');
    } finally {
      await handle.close();
    }
    assertWritable?.();
    await fs.rename(tmp, file);
  } catch (error) {
    await fs.rm(tmp, { force: true });
    throw error;
  }
}

async function collectChangedFiles(
  root: string,
  relativePrefix: string,
  baselineMs: number,
  memoryOnly: boolean,
): Promise<string[]> {
  const changed: string[] = [];
  const queue: Array<[string, string]> = [[root, relativePrefix]];
  let visited = 0;
  for (let i = 0; i < queue.length && visited < WALK_ENTRY_BUDGET; i += 1) {
    const [dir, rel] = queue[i];
    const entries = await fs.readdir(dir, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
      if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return [];
      throw error;
    });
    for (const entry of entries) {
      if (++visited > WALK_ENTRY_BUDGET) break;
      if (entry.name.startsWith('.') || SKIPPED_DIRS.has(entry.name) || entry.name.endsWith('.pyc')) continue;
      if (entry.isSymbolicLink()) continue;
      const full = path.join(dir, entry.name);
      const name = `${rel}/${entry.name}`;
      if (entry.isDirectory()) {
        if (!memoryOnly) queue.push([full, name]);
        continue;
      }
      if (!entry.isFile()) continue;
      if (memoryOnly && (!entry.name.endsWith('.md') || NON_RECORD_MEMORY_FILES.has(entry.name))) continue;
      const st = await fs.lstat(full).catch(() => null);
      if (st && st.isFile() && !st.isSymbolicLink() && st.mtimeMs > baselineMs) {
        changed.push(name);
      }
    }
  }
  return changed.sort();
}

async function listGlobalSkillsOutline(globalSkillsDir: string): Promise<Array<{ name: string; description: string }>> {
  const entries = await fs.readdir(globalSkillsDir, { withFileTypes: true }).catch(() => []);
  const out: Array<{ name: string; description: string }> = [];
  for (const entry of entries) {
    if (entry.name.startsWith('.') || !entry.isDirectory()) continue;
    const skillFile = path.join(globalSkillsDir, entry.name, 'SKILL.md');
    const raw = await fs.readFile(skillFile, 'utf8').catch(() => null);
    if (!raw) continue;
    const descMatch = /^description\s*:\s*(.+)$/m.exec(raw);
    const description = descMatch?.[1]?.trim().replace(/^["']|["']$/g, '').slice(0, 140) ?? '';
    out.push({ name: entry.name, description });
    if (out.length >= 40) break;
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

export interface EvaluateTidyPlanInput {
  teammates: readonly TidyTeammateInput[];
  state: GlobalMemoryTidyState;
  now: number;
  manual?: boolean;
  globalSkillsDir?: string;
  countHumanMessages(botId: string, sinceMs: number, untilMs: number): Promise<number>;
}

export async function evaluateGlobalMemoryTidyPlan(
  input: EvaluateTidyPlanInput,
): Promise<GlobalMemoryTidyPlan> {
  const globalSkillsDir = input.globalSkillsDir?.trim() ?? '';
  if (input.teammates.length === 0) {
    return {
      shouldRun: false,
      reason: 'no-teammates',
      candidates: [],
      omittedCount: 0,
      globalSkillsDir,
      changedGlobalSkills: [],
      allCoreOutlines: [],
      installedGlobalSkills: [],
    };
  }

  const eligible: TidyTeammateCandidate[] = [];
  const allCoreOutlines: Array<{ botId: string; displayName: string; corePreview: string }> = [];

  const fallbackBaseline = input.state.baselineAt > 0 && input.state.baselineAt < input.now
    ? input.state.baselineAt
    : Math.max(0, input.now - 14 * DAY_MS);

  for (const bot of input.teammates) {
    const wm = input.state.bots[bot.botId] ?? { reviewedAt: 0, filesSince: 0 };
    const baseline = Math.max(wm.reviewedAt, wm.filesSince);
    const messagesSince = wm.reviewedAt > 0 && wm.reviewedAt < input.now
      ? wm.reviewedAt
      : fallbackBaseline;

    const memoryDir = teammateProjectMemoryDir(bot.workspace);
    const coreIndex = bot.memoryEnabled
      ? await readProjectCoreMemoryIndex(memoryDir, CORE_MEMORY_INDEX_MAX_BYTES)
      : '';
    const coreIndexBytes = Buffer.byteLength(coreIndex, 'utf8');
    if (coreIndex) {
      allCoreOutlines.push({
        botId: bot.botId,
        displayName: bot.displayName,
        corePreview: coreIndex.slice(0, 400),
      });
    }

    const humanMessages = bot.memoryEnabled
      ? await input.countHumanMessages(bot.botId, messagesSince, input.now).catch(() => 0)
      : 0;
    const changedMemoryFiles = bot.memoryEnabled
      ? await collectChangedFiles(memoryDir, '.cindy/memory', baseline, true).catch(() => [])
      : [];
    const changedSkillFiles = await collectChangedFiles(
      path.join(bot.workspace, '.agents', 'skills'),
      '.agents/skills',
      baseline,
      false,
    ).catch(() => []);

    const ageSinceLastTidy = wm.reviewedAt > 0 ? input.now - wm.reviewedAt : Number.POSITIVE_INFINITY;
    const memoryBacklog = bot.memoryEnabled && (
      humanMessages >= TIDY_MIN_HUMAN_MESSAGES
      || (changedMemoryFiles.length > 0 && (coreIndexBytes > TIDY_CORE_INDEX_SOFT_BYTES || ageSinceLastTidy >= TIDY_FILE_CHANGE_MIN_AGE_MS))
      || coreIndexBytes > TIDY_CORE_INDEX_SOFT_BYTES
    );
    const skillBacklog = changedSkillFiles.length > 0 && ageSinceLastTidy >= TIDY_FILE_CHANGE_MIN_AGE_MS;

    if (input.manual || memoryBacklog || skillBacklog) {
      const urgencyScore =
        humanMessages * 2
        + changedMemoryFiles.length * 5
        + changedSkillFiles.length * 4
        + (coreIndexBytes > TIDY_CORE_INDEX_SOFT_BYTES ? 40 : 0);
      eligible.push({
        botId: bot.botId,
        displayName: bot.displayName,
        workspace: bot.workspace,
        memoryEnabled: bot.memoryEnabled,
        humanMessages,
        messagesSince,
        changedMemoryFiles: changedMemoryFiles.slice(0, 30),
        changedSkillFiles: changedSkillFiles.slice(0, 30),
        coreIndexBytes,
        coreIndexPreview: coreIndex.slice(0, 600),
        urgencyScore,
      });
    }
  }

  const changedGlobalSkills = globalSkillsDir
    ? await collectChangedFiles(
        globalSkillsDir,
        'global-skills',
        input.state.globalSkillsReviewedAt,
        false,
      ).catch(() => [])
    : [];
  const installedGlobalSkills = globalSkillsDir ? await listGlobalSkillsOutline(globalSkillsDir) : [];

  eligible.sort((a, b) => b.urgencyScore - a.urgencyScore || a.displayName.localeCompare(b.displayName));
  const selected = eligible.slice(0, TIDY_MAX_BOTS_PER_RUN);
  const omittedCount = Math.max(0, eligible.length - selected.length);

  if (selected.length === 0) {
    return {
      shouldRun: false,
      reason: 'no-backlog',
      candidates: [],
      omittedCount: 0,
      globalSkillsDir,
      changedGlobalSkills: [],
      allCoreOutlines,
      installedGlobalSkills,
    };
  }

  return {
    shouldRun: true,
    reason: input.manual ? 'manual' : 'backlog',
    candidates: selected,
    omittedCount,
    globalSkillsDir,
    changedGlobalSkills: changedGlobalSkills.slice(0, 20),
    allCoreOutlines,
    installedGlobalSkills,
  };
}

export function buildGlobalMemoryTidyPrompt(plan: GlobalMemoryTidyPlan): string {
  const lines: string[] = [
    '# Unified Memory & Skill Tidy (Restrained Maintenance Pass)',
    '',
    'You are performing a lightweight, restrained maintenance pass across the local teammates listed below (and global skills where relevant).',
    '',
    '## Rules (strict)',
    '- Only touch teammates listed under "Candidates" below. Never touch teammates whose memory switch is off (for them, only inspect skills if listed).',
    '- For each teammate with memory enabled:',
    '  1. Review recent conversations since its timestamp (only if new human messages > 0) and changed memory files; save only high-confidence, durable preferences, hard corrections, or active long-term decisions. Never save transcripts or one-off task logs.',
    '  2. Merge obvious duplicates and remove clearly expired temporary facts in `.cindy/memory/`.',
    '  3. Keep `.cindy/memory/MEMORY.md` concise (strictly under ~2 KB): core preferences, hard corrections/do-nots, and brief pointers to topic `.md` files. Leave detailed notes in separate `.md` files beside it.',
    '- For skills (`.agents/skills/` and global skills):',
    '  - Remove or trim only obvious duplicates of Cindy built-in capabilities or already-installed global skills.',
    '  - **Do NOT invent new skills** just because this pass ran.',
    '  - **Do NOT silently rewrite `AGENTS.md`, `USER.md`, or delete uncertain custom skills.** Instead, list cross-buddy promotions or uncertain cleanups as brief proposals in your final summary.',
    '- Keep edits surgical and minimal. If nothing meaningful needs changing, output `NO_CHANGES` and stop.',
    '- Otherwise finish with a 2–5 line summary: which teammates were updated, what was tidied, and any optional proposals for the user.',
    '',
    '## Candidates',
  ];

  for (const bot of plan.candidates) {
    lines.push(
      `### ${bot.displayName} (botId: ${bot.botId})`,
      `- workspace: ${JSON.stringify(bot.workspace)}`,
      `- memory_enabled: ${bot.memoryEnabled}`,
      ...(bot.memoryEnabled
        ? [
            `- human_messages_since_${new Date(bot.messagesSince).toISOString()}: ${bot.humanMessages}`,
            `- core_memory_bytes: ${bot.coreIndexBytes} (soft target <= ${TIDY_CORE_INDEX_SOFT_BYTES})`,
            ...(bot.changedMemoryFiles.length ? [`- changed_memory_files: ${bot.changedMemoryFiles.join(', ')}`] : []),
          ]
        : []),
      ...(bot.changedSkillFiles.length ? [`- changed_skill_files: ${bot.changedSkillFiles.join(', ')}`] : []),
      '',
    );
  }

  if (plan.omittedCount > 0) {
    lines.push(`_(${plan.omittedCount} additional teammate(s) deferred to the next pass to keep this run lightweight.)_`, '');
  }

  if (plan.allCoreOutlines.length > 0) {
    lines.push('## Global reference · local teammates MEMORY.md outlines (spot cross-buddy duplicates)');
    for (const item of plan.allCoreOutlines) {
      lines.push(`- **${item.displayName}** (${item.botId}): ${item.corePreview.replace(/\s+/g, ' ').slice(0, 220)}`);
    }
    lines.push('');
  }

  if (plan.installedGlobalSkills.length > 0 || plan.changedGlobalSkills.length > 0) {
    lines.push(`## Global personal skills (${JSON.stringify(plan.globalSkillsDir)})`);
    if (plan.changedGlobalSkills.length > 0) {
      lines.push(`- changed_since_last_pass: ${plan.changedGlobalSkills.join(', ')}`);
    }
    for (const skill of plan.installedGlobalSkills.slice(0, 25)) {
      lines.push(`- ${skill.name}${skill.description ? `: ${skill.description}` : ''}`);
    }
    lines.push('');
  }

  return lines.join('\n');
}

export interface GlobalMemoryTidyExecutionResult {
  ok: boolean;
  output: string;
  reason?: TidyFailureReason;
  sessionId?: string | null;
}

export interface GlobalMemoryTidyCoordinatorDeps {
  readOwnerRoot(): string | null;
  assertCurrent(ownerRoot: string): void;
  listLocalTeammates(): Promise<TidyTeammateInput[]>;
  countHumanMessages(botId: string, sinceMs: number, untilMs: number): Promise<number>;
  executeTidyPrompt(input: {
    prompt: string;
    workingDir: string;
    extraDirs: string[];
    writableDirs: string[];
  }): Promise<GlobalMemoryTidyExecutionResult>;
  archiveSession?(sessionId: string): Promise<void>;
  snapshotTeammate?(botId: string, workspace: string, label: string): Promise<void>;
  hasConcurrentActivity?(
    botId: string,
    workspace: string,
    startedAt: number,
    finishedAt: number,
    tidySessionId?: string | null,
  ): Promise<boolean>;
  hasRunningActivity?(
    botId: string,
    workspace: string,
    excludeSessionId?: string | null,
  ): Promise<boolean>;
  globalSkillsDir?: string;
  scheduled?<T>(run: () => Promise<T>): Promise<T>;
  tidyCindyMemory?(cadence: MemoryTidyCadence): Promise<unknown>;
  now?: () => number;
  log?: { info(msg: string, meta?: Record<string, unknown>): void; warn(msg: string, meta?: Record<string, unknown>): void };
}

const STARTUP_CHECK_DELAY_MS = 5 * 60 * 1000;
const PERIODIC_CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000;

export function createGlobalMemoryTidyCoordinator(deps: GlobalMemoryTidyCoordinatorDeps) {
  const now = deps.now ?? (() => Date.now());
  let running = false;
  let undoing = false;
  let startupTimer: ReturnType<typeof setTimeout> | null = null;
  let periodicTimer: ReturnType<typeof setInterval> | null = null;
  let stateWriteChain: Promise<unknown> = Promise.resolve();

  function mutateState<T>(ownerRoot: string, fn: (state: GlobalMemoryTidyState) => Promise<T> | T): Promise<T> {
    const next = stateWriteChain.catch(() => undefined).then(async () => {
      deps.assertCurrent(ownerRoot);
      const latest = await readGlobalMemoryTidyState(ownerRoot);
      const result = await fn(latest);
      deps.assertCurrent(ownerRoot);
      await writeGlobalMemoryTidyState(ownerRoot, latest, () => deps.assertCurrent(ownerRoot));
      return result;
    });
    stateWriteChain = next.catch(() => undefined);
    return next;
  }

  async function getStatus(): Promise<GlobalMemoryTidyStatus> {
    const ownerRoot = deps.readOwnerRoot();
    const state = ownerRoot ? await readGlobalMemoryTidyState(ownerRoot) : defaultTidyState();
    const cadence = resolveEffectiveCadence(state);
    const interval = cadenceIntervalMs(cadence);
    const cadenceNextAt = Number.isFinite(interval)
      ? (state.lastRunAt > 0 ? state.lastRunAt + interval : now())
      : null;
    const errorRetryAt = state.lastErrorAt > 0 ? state.lastErrorAt + TIDY_ERROR_RETRY_BACKOFF_MS : 0;
    const nextEligibleAt = cadenceNextAt !== null ? Math.max(cadenceNextAt, errorRetryAt) : null;
    return {
      cadence,
      isCustomCadence: state.cadenceOverride !== undefined,
      running,
      ...(undoing ? { undoing: true } : {}),
      lastRunAt: state.lastRunAt > 0 ? state.lastRunAt : null,
      lastOutcome: state.lastOutcome,
      lastSummary: state.lastSummary,
      lastTouchedBots: state.lastTouchedBots,
      nextEligibleAt,
      recentRuns: state.recentRuns,
    };
  }

  async function setCadence(cadence: MemoryTidyCadence | null): Promise<GlobalMemoryTidyStatus> {
    if (cadence !== null && !isMemoryTidyCadence(cadence)) {
      throw new Error(`Invalid tidy cadence: ${String(cadence)}`);
    }
    const ownerRoot = deps.readOwnerRoot();
    if (!ownerRoot) throw new Error('Account not ready');
    await mutateState(ownerRoot, (latest) => {
      if (cadence === null) {
        delete latest.cadenceOverride;
      } else {
        latest.cadenceOverride = cadence;
      }
    });
    return getStatus();
  }

  type RunChangeMeta = Pick<GlobalMemoryTidyRunRecord, 'id' | 'changeStatus' | 'changedFileCount' | 'undoableFileCount'>;

  async function resolveConcurrentByBot(
    candidates: readonly TidyTeammateCandidate[],
    startedAt: number,
    finishedAt: number,
    sessionId: string | null | undefined,
    preRunActiveByBot?: ReadonlyMap<string, boolean>,
    manualWriteSinceAt?: number,
    manualWriteUntilAt?: number,
  ): Promise<Map<string, boolean>> {
    const writeSince = manualWriteSinceAt ?? startedAt;
    const writeUntil = manualWriteUntilAt ?? finishedAt;
    const map = new Map<string, boolean>();
    for (const bot of candidates) {
      if (preRunActiveByBot?.get(bot.botId) !== false) {
        map.set(bot.botId, true);
        continue;
      }
      if (hasManualTeammateWriteOverlap(bot.botId, bot.workspace, writeSince, writeUntil)) {
        map.set(bot.botId, true);
        continue;
      }
      let concurrent = true;
      if (deps.hasConcurrentActivity) {
        concurrent = await deps
          .hasConcurrentActivity(bot.botId, bot.workspace, startedAt, finishedAt, sessionId)
          .catch(() => true);
      }
      map.set(bot.botId, concurrent);
    }
    return map;
  }

  async function persistRunChanges(input: {
    ownerRoot: string;
    candidates: readonly TidyTeammateCandidate[];
    startedAt: number;
    finishedAt: number;
    concurrentUntilAt: number;
    manualWriteSinceAt: number;
    manualWriteUntilAt: number;
    sessionId?: string | null;
    preSnapshot: CaptureSnapshotResult;
    postSnapshot: CaptureSnapshotResult;
    preRunActiveByBot?: ReadonlyMap<string, boolean>;
    concurrentByBot?: ReadonlyMap<string, boolean>;
  }): Promise<RunChangeMeta> {
    const assertCurrent = () => deps.assertCurrent(input.ownerRoot);
    assertCurrent();
    if (!input.preSnapshot.ok || !input.postSnapshot.ok) {
      return { changeStatus: 'unavailable' };
    }
    const concurrentByBot = input.concurrentByBot ?? await resolveConcurrentByBot(
      input.candidates,
      input.startedAt,
      input.concurrentUntilAt,
      input.sessionId,
      input.preRunActiveByBot,
      input.manualWriteSinceAt,
      input.manualWriteUntilAt,
    );
    assertCurrent();
    const runId = createTidyRunId(input.startedAt);
    const built = buildTidyRunChangeDetail({
      runId,
      startedAt: input.startedAt,
      finishedAt: input.finishedAt,
      candidates: input.candidates,
      before: input.preSnapshot.bots,
      after: input.postSnapshot.bots,
      concurrentByBot,
    });
    if (!built.detail) {
      return {};
    }
    try {
      await writeTidyRunChangeDetail(input.ownerRoot, built.detail, assertCurrent);
    } catch (error) {
      assertCurrent();
      deps.log?.warn('failed to write global memory tidy changes', { code: (error as NodeJS.ErrnoException)?.code ?? 'UNKNOWN' });
      return { changeStatus: 'unavailable' };
    }
    return {
      id: runId,
      changeStatus: 'recorded',
      changedFileCount: built.changedFileCount,
      undoableFileCount: built.undoableFileCount,
    };
  }

  async function run(opts: { manual?: boolean } = {}): Promise<{
    outcome: 'idle' | 'updated' | 'skipped' | 'error';
    summary: string;
    touchedBots: string[];
  }> {
    if (running || undoing) {
      return { outcome: 'skipped', summary: running ? 'already-running' : 'undo-in-progress', touchedBots: [] };
    }
    const ownerRoot = deps.readOwnerRoot();
    if (!ownerRoot) {
      return { outcome: 'skipped', summary: 'owner-unavailable', touchedBots: [] };
    }
    running = true;
    let executionStartedAt: number | null = null;
    let executionCandidates: readonly TidyTeammateCandidate[] = [];
    let preSnapshot: CaptureSnapshotResult = { ok: false, stage: 'unknown', code: 'NOT_CAPTURED' };
    let preSnapshotWallAt = Date.now();
    let preRunActiveByBot = new Map<string, boolean>();
    let capturedPostSnapshot: CaptureSnapshotResult | null = null;
    let capturedPostSnapshotAt: number | null = null;
    let capturedPostSnapshotWallAt: number | null = null;
    const recordRun = async (
      state: GlobalMemoryTidyState,
      startedAt: number,
      result: Pick<GlobalMemoryTidyRunRecord, 'finishedAt' | 'outcome' | 'reason'> & RunChangeMeta,
    ) => {
      state.recentRuns = [
        { trigger: opts.manual ? 'manual' as const : 'scheduled' as const, startedAt, ...result },
        ...state.recentRuns,
      ].slice(0, TIDY_HISTORY_LIMIT);
      if (result.changeStatus === 'recorded') {
        await pruneTidyRunChanges(ownerRoot, state.recentRuns, () => deps.assertCurrent(ownerRoot)).catch((pruneError) => {
          deps.assertCurrent(ownerRoot);
          deps.log?.warn('failed to prune global memory tidy changes', { code: (pruneError as NodeJS.ErrnoException)?.code ?? 'UNKNOWN' });
        });
      }
    };
    try {
      deps.assertCurrent(ownerRoot);
      const startedAt = now();
      let state = await readGlobalMemoryTidyState(ownerRoot);
      if (state.baselineAt <= 0) {
        const stableBaseline = Math.max(0, startedAt - 14 * DAY_MS);
        state = await mutateState(ownerRoot, (latest) => {
          if (latest.baselineAt <= 0) latest.baselineAt = stableBaseline;
          return { ...latest, bots: { ...latest.bots } };
        });
      }
      if (!opts.manual) {
        const interval = cadenceIntervalMs(resolveEffectiveCadence(state));
        if (!Number.isFinite(interval)) {
          return { outcome: 'skipped', summary: 'cadence-off', touchedBots: [] };
        }
        if (state.lastRunAt > 0 && startedAt - state.lastRunAt < interval) {
          return { outcome: 'skipped', summary: 'cadence-not-due', touchedBots: [] };
        }
        if (state.lastErrorAt > 0 && startedAt - state.lastErrorAt < TIDY_ERROR_RETRY_BACKOFF_MS) {
          return { outcome: 'skipped', summary: 'error-backoff', touchedBots: [] };
        }
      }

      const teammates = await deps.listLocalTeammates();
      deps.assertCurrent(ownerRoot);
      const plan = await evaluateGlobalMemoryTidyPlan({
        teammates,
        state,
        now: startedAt,
        manual: opts.manual,
        globalSkillsDir: deps.globalSkillsDir,
        countHumanMessages: deps.countHumanMessages,
      });
      deps.assertCurrent(ownerRoot);

      if (!plan.shouldRun) {
        return { outcome: 'skipped', summary: plan.reason, touchedBots: [] };
      }

      const workingDir = plan.candidates[0]?.workspace ?? teammates[0]?.workspace;
      if (!workingDir) {
        return { outcome: 'skipped', summary: 'no-workspace', touchedBots: [] };
      }
      const workspaces = [...new Set(plan.candidates.map((c) => c.workspace))];
      const extraDirs = [...new Set(plan.globalSkillsDir ? [...workspaces, plan.globalSkillsDir] : workspaces)];
      const writableDirs = [...workspaces];
      const prompt = buildGlobalMemoryTidyPrompt(plan);

      executionCandidates = plan.candidates;
      preSnapshotWallAt = Date.now();
      preRunActiveByBot = new Map<string, boolean>();
      for (const bot of plan.candidates) {
        deps.assertCurrent(ownerRoot);
        const activeBeforeStart = deps.hasRunningActivity
          ? await deps.hasRunningActivity(bot.botId, bot.workspace, null).catch(() => true)
          : true;
        preRunActiveByBot.set(bot.botId, activeBeforeStart);
      }
      deps.assertCurrent(ownerRoot);
      preSnapshot = await captureTeammatesTidySnapshot(plan.candidates, () => deps.assertCurrent(ownerRoot));
      if (!preSnapshot.ok) {
        deps.log?.warn('global memory tidy snapshot failed', {
          phase: 'pre',
          stage: preSnapshot.stage,
          code: preSnapshot.code,
        });
      }
      deps.assertCurrent(ownerRoot);

      executionStartedAt = startedAt;
      const result = await deps.executeTidyPrompt({
        prompt,
        workingDir,
        extraDirs,
        writableDirs,
      });

      deps.assertCurrent(ownerRoot);
      const finishedAt = now();
      const postSnapshot: CaptureSnapshotResult = preSnapshot.ok
        ? await captureTeammatesTidySnapshot(plan.candidates, () => deps.assertCurrent(ownerRoot))
        : preSnapshot;
      const postSnapshotAt = Math.max(finishedAt, now());
      const postSnapshotWallAt = Math.max(preSnapshotWallAt, Date.now());
      if (preSnapshot.ok && !postSnapshot.ok) {
        deps.log?.warn('global memory tidy snapshot failed', {
          phase: 'post',
          stage: postSnapshot.stage,
          code: postSnapshot.code,
        });
      }
      capturedPostSnapshot = postSnapshot;
      capturedPostSnapshotAt = postSnapshotAt;
      capturedPostSnapshotWallAt = postSnapshotWallAt;

      if (result.sessionId && deps.archiveSession) {
        await deps.archiveSession(result.sessionId).catch((error) => {
          deps.log?.warn('failed to auto-archive global tidy session', { sessionId: result.sessionId, error: String(error) });
        });
      }

      deps.assertCurrent(ownerRoot);

      if (!result.ok) {
        const errSummary = result.output.trim().slice(0, 500) || 'Tidy run failed';
        const changeMeta = await persistRunChanges({
          ownerRoot,
          candidates: plan.candidates,
          startedAt,
          finishedAt,
          concurrentUntilAt: postSnapshotAt,
          manualWriteSinceAt: preSnapshotWallAt,
          manualWriteUntilAt: postSnapshotWallAt,
          sessionId: result.sessionId,
          preSnapshot,
          postSnapshot,
          preRunActiveByBot,
        });
        await mutateState(ownerRoot, async (latest) => {
          latest.lastErrorAt = finishedAt;
          latest.lastOutcome = 'error';
          latest.lastSummary = errSummary;
          await recordRun(latest, startedAt, { finishedAt, outcome: 'error', reason: result.reason ?? 'failed', ...changeMeta });
        });
        return { outcome: 'error', summary: errSummary, touchedBots: [] };
      }

      const output = result.output.trim();
      const noChanges = !output || /^NO_CHANGES\b/i.test(output);
      const touchedBots: string[] = [];

      if (!noChanges) {
        for (const bot of plan.candidates) {
          touchedBots.push(bot.displayName);
          if (deps.snapshotTeammate) {
            await deps.snapshotTeammate(bot.botId, bot.workspace, 'Tidy teammate memory and skills').catch((error) => {
              deps.log?.warn('global tidy snapshot failed (non-fatal)', { botId: bot.botId, error: String(error) });
            });
          }
        }
      }

      const nextBotWatermarks = new Map<string, GlobalTidyBotWatermark>();
      const undoConcurrentByBot = await resolveConcurrentByBot(
        plan.candidates,
        startedAt,
        postSnapshotAt,
        result.sessionId,
        preRunActiveByBot,
        preSnapshotWallAt,
        postSnapshotWallAt,
      );
      for (const bot of plan.candidates) {
        const concurrent = deps.hasConcurrentActivity
          ? (undoConcurrentByBot.get(bot.botId) ?? true)
          : !noChanges;
        nextBotWatermarks.set(bot.botId, {
          reviewedAt: startedAt,
          filesSince: concurrent ? startedAt : finishedAt,
        });
      }

      const changeMeta = await persistRunChanges({
        ownerRoot,
        candidates: plan.candidates,
        startedAt,
        finishedAt,
        concurrentUntilAt: postSnapshotAt,
        manualWriteSinceAt: preSnapshotWallAt,
        manualWriteUntilAt: postSnapshotWallAt,
        sessionId: result.sessionId,
        preSnapshot,
        postSnapshot,
        preRunActiveByBot,
        concurrentByBot: undoConcurrentByBot,
      });

      const nextOutcome: 'idle' | 'updated' = noChanges ? 'idle' : 'updated';
      const nextSummary = noChanges ? '' : output.slice(0, 1000);
      await mutateState(ownerRoot, async (latest) => {
        for (const [botId, wm] of nextBotWatermarks) {
          const prev = latest.bots[botId];
          latest.bots[botId] = {
            reviewedAt: Math.max(prev?.reviewedAt ?? 0, wm.reviewedAt),
            filesSince: Math.max(prev?.filesSince ?? 0, wm.filesSince),
          };
        }
        if (plan.changedGlobalSkills.length > 0 || opts.manual) {
          latest.globalSkillsReviewedAt = Math.max(latest.globalSkillsReviewedAt, finishedAt);
        }
        latest.lastRunAt = finishedAt;
        latest.lastErrorAt = 0;
        latest.lastOutcome = nextOutcome;
        latest.lastSummary = nextSummary;
        latest.lastTouchedBots = touchedBots;
        await recordRun(latest, startedAt, { finishedAt, outcome: nextOutcome, ...changeMeta });
      });

      return {
        outcome: nextOutcome,
        summary: nextSummary,
        touchedBots,
      };
    } catch (error) {
      deps.log?.warn('global memory tidy failed', { error: String(error) });
      if (executionStartedAt !== null) {
        const startedAt = executionStartedAt;
        const finishedAt = now();
        let ownerStillCurrent = true;
        try {
          deps.assertCurrent(ownerRoot);
        } catch {
          ownerStillCurrent = false;
        }
        if (ownerStillCurrent) {
          const postSnapshot: CaptureSnapshotResult = capturedPostSnapshot !== null
            ? capturedPostSnapshot
            : preSnapshot.ok
              ? await captureTeammatesTidySnapshot(executionCandidates, () => deps.assertCurrent(ownerRoot)).catch(
                  (snapshotError): CaptureSnapshotResult => ({
                    ok: false,
                    stage: 'unknown',
                    code: controlledSnapshotErrorCode(snapshotError),
                  }),
                )
              : preSnapshot;
          const postSnapshotAt = capturedPostSnapshotAt ?? Math.max(finishedAt, now());
          const postSnapshotWallAt = capturedPostSnapshotWallAt ?? Math.max(preSnapshotWallAt, Date.now());
          if (capturedPostSnapshot === null && preSnapshot.ok && !postSnapshot.ok) {
            deps.log?.warn('global memory tidy snapshot failed', {
              phase: 'post',
              stage: postSnapshot.stage,
              code: postSnapshot.code,
            });
          }
          const changeMeta = await persistRunChanges({
            ownerRoot,
            candidates: executionCandidates,
            startedAt,
            finishedAt,
            concurrentUntilAt: postSnapshotAt,
            manualWriteSinceAt: preSnapshotWallAt,
            manualWriteUntilAt: postSnapshotWallAt,
            preSnapshot,
            postSnapshot,
            preRunActiveByBot,
          }).catch(() => ({ changeStatus: 'unavailable' as const }));
          await mutateState(ownerRoot, async (latest) => {
            await recordRun(latest, startedAt, { finishedAt, outcome: 'error', reason: 'failed', ...changeMeta });
          }).catch((historyError) => {
            deps.log?.warn('failed to record global memory tidy run', { error: String(historyError) });
          });
        }
      }
      return { outcome: 'error', summary: error instanceof Error ? error.message : String(error), touchedBots: [] };
    } finally {
      running = false;
    }
  }

  function warnDetailReadFailure(op: 'detail' | 'undo', failure: TidyDetailReadFailure): void {
    deps.log?.warn('global memory tidy change detail read failed', {
      op,
      stage: failure.stage,
      code: failure.code,
    });
  }

  function warnUndoWriteFailure(failure: TidyUndoWriteFailure): void {
    deps.log?.warn('global memory tidy undo write failed', {
      stage: failure.stage,
      code: failure.code,
    });
  }

  async function getRunChangeDetail(runId: string): Promise<TidyRunChangeDetailView | null> {
    if (!isValidTidyRunId(runId)) return null;
    const ownerRoot = deps.readOwnerRoot();
    if (!ownerRoot) throw new Error('Account not ready');
    deps.assertCurrent(ownerRoot);
    const detail = await readTidyRunChangeDetailView(
      ownerRoot,
      runId,
      () => deps.assertCurrent(ownerRoot),
      (failure) => warnDetailReadFailure('detail', failure),
    );
    deps.assertCurrent(ownerRoot);
    return detail;
  }

  async function undoRun(runId: string): Promise<TidyRunUndoResult> {
    if (!isValidTidyRunId(runId)) {
      return { runId: String(runId ?? ''), status: 'not-found', undoneAt: null, restoredCount: 0, skippedCount: 0, skippedFiles: [] };
    }
    if (running) {
      return { runId, status: 'busy', undoneAt: null, restoredCount: 0, skippedCount: 0, skippedFiles: [], blockedReason: 'tidy-running' };
    }
    if (undoing) {
      return { runId, status: 'busy', undoneAt: null, restoredCount: 0, skippedCount: 0, skippedFiles: [], blockedReason: 'undo-running' };
    }
    const ownerRoot = deps.readOwnerRoot();
    if (!ownerRoot) throw new Error('Account not ready');
    deps.assertCurrent(ownerRoot);
    undoing = true;
    try {
      const state = await readGlobalMemoryTidyState(ownerRoot);
      deps.assertCurrent(ownerRoot);
      const runEntry = state.recentRuns.find((entry) => entry.id === runId);
      if (runEntry?.undoneAt !== undefined) {
        const detail = await readTidyRunChangeDetailView(
          ownerRoot,
          runId,
          () => deps.assertCurrent(ownerRoot),
          (failure) => warnDetailReadFailure('undo', failure),
        );
        return {
          runId,
          status: 'already-undone',
          undoneAt: detail?.undo?.undoneAt ?? runEntry.undoneAt,
          restoredCount: detail?.undo?.restoredCount ?? 0,
          skippedCount: detail?.undo?.skippedCount ?? 0,
          skippedFiles: detail?.undo?.skippedFiles ?? [],
        };
      }
      const liveTeammates = await deps.listLocalTeammates();
      deps.assertCurrent(ownerRoot);
      const result = await undoTidyRunChanges({
        ownerRoot,
        runId,
        liveTeammates,
        assertCurrent: () => deps.assertCurrent(ownerRoot),
        now,
        onDetailReadFailure: (failure) => warnDetailReadFailure('undo', failure),
        onWriteFailure: warnUndoWriteFailure,
      });
      if (result.status === 'undone' && result.undoneAt !== null) {
        const undoneAt = result.undoneAt;
        await mutateState(ownerRoot, (latest) => {
          const target = latest.recentRuns.find((entry) => entry.id === runId);
          if (target) target.undoneAt = undoneAt;
        });
      }
      return result;
    } finally {
      undoing = false;
    }
  }

  function scheduledRun(): void {
    const tick = async () => {
      const { outcome } = await run({ manual: false });
      if (outcome === 'error' || !deps.tidyCindyMemory) return;
      try {
        await deps.tidyCindyMemory((await getStatus()).cadence);
      } catch (error) {
        deps.log?.warn('scheduled Cindy memory tidying failed', { code: (error as NodeJS.ErrnoException)?.code ?? 'UNKNOWN' });
      }
    };
    void (deps.scheduled ? deps.scheduled(tick) : tick()).catch(() => {});
  }

  function start(): void {
    stop();
    startupTimer = setTimeout(() => {
      startupTimer = null;
      scheduledRun();
    }, STARTUP_CHECK_DELAY_MS);
    startupTimer.unref?.();
    periodicTimer = setInterval(scheduledRun, PERIODIC_CHECK_INTERVAL_MS);
    periodicTimer.unref?.();
  }

  function stop(): void {
    if (startupTimer) {
      clearTimeout(startupTimer);
      startupTimer = null;
    }
    if (periodicTimer) {
      clearInterval(periodicTimer);
      periodicTimer = null;
    }
  }

  return { getStatus, setCadence, run, getRunChangeDetail, undoRun, start, stop };
}

export type GlobalMemoryTidyCoordinator = ReturnType<typeof createGlobalMemoryTidyCoordinator>;

export interface LocalTidyRoute {
  agentKind: 'claude-code' | 'codex' | 'pi';
  model: string;
  providerId?: string;
}

export type LocalTidyInspection = {
  current: CompanionModelRoute | null;
  available: readonly { route: CompanionModelRoute }[];
};

export type TidyModelAvailabilityReader = (
  providerId: string,
  model: string,
) => Promise<boolean | null> | boolean | null;

export function selectLocalTidyRoutes(
  inspected: LocalTidyInspection | null,
  savedLocalFallback?: ModelRoute | null,
): LocalTidyRoute[] {
  if (!inspected) return [];
  const localBuiltinAvailable = inspected.available.filter(
    (option): option is { route: ModelRoute } =>
      option.route.harness !== 'acp' && !option.route.agentDeviceId,
  );
  const current = inspected.current;
  const preferredLocal = current && current.harness !== 'acp' && !current.agentDeviceId
    ? current
    : savedLocalFallback && !savedLocalFallback.agentDeviceId
      ? savedLocalFallback
      : null;
  const matchedSavedLocal = preferredLocal
    ? localBuiltinAvailable.find((option) =>
      option.route.harness === preferredLocal.harness
      && option.route.model === preferredLocal.model
      && (preferredLocal.providerId == null || option.route.providerId === preferredLocal.providerId),
    )?.route ?? null
    : null;
  const ordered = matchedSavedLocal
    ? [matchedSavedLocal, ...localBuiltinAvailable.map((option) => option.route)]
    : localBuiltinAvailable.map((option) => option.route);
  const seen = new Set<string>();
  const routes: LocalTidyRoute[] = [];
  for (const route of ordered) {
    const agentKind = route.harness === 'claude' ? 'claude-code' as const : route.harness;
    const key = `${agentKind}\0${route.providerId ?? ''}\0${route.model}`;
    if (seen.has(key)) continue;
    seen.add(key);
    routes.push({
      agentKind,
      model: route.model,
      ...(route.providerId ? { providerId: route.providerId } : {}),
    });
  }
  return routes;
}

export async function prioritizeLocalTidyRoutes(
  routes: readonly LocalTidyRoute[],
  readPoolModelAvailability: TidyModelAvailabilityReader,
  assertCurrent?: () => void,
): Promise<LocalTidyRoute[]> {
  if (routes.length <= 1) {
    assertCurrent?.();
    return [...routes];
  }
  const cache = new Map<string, boolean | null>();
  const preferred: LocalTidyRoute[] = [];
  const limited: LocalTidyRoute[] = [];
  for (const route of routes) {
    assertCurrent?.();
    if (!route.providerId) {
      preferred.push(route);
      continue;
    }
    const cacheKey = `${route.providerId}\0${route.model}`;
    let available: boolean | null;
    if (cache.has(cacheKey)) {
      available = cache.get(cacheKey)!;
    } else {
      try {
        available = await readPoolModelAvailability(route.providerId, route.model);
      } catch {
        assertCurrent?.();
        available = null;
      }
      assertCurrent?.();
      cache.set(cacheKey, available);
    }
    if (available === false) {
      limited.push(route);
    } else {
      preferred.push(route);
    }
  }
  return [...preferred, ...limited];
}

export async function resolveLocalTidyRoutes(
  inspected: LocalTidyInspection | null,
  savedLocalFallback: ModelRoute | null | undefined,
  readPoolModelAvailability: TidyModelAvailabilityReader,
  assertCurrent?: () => void,
): Promise<LocalTidyRoute[]> {
  return prioritizeLocalTidyRoutes(
    selectLocalTidyRoutes(inspected, savedLocalFallback),
    readPoolModelAvailability,
    assertCurrent,
  );
}

export function selectLocalTidyRoute(
  inspected: LocalTidyInspection | null,
  savedLocalFallback?: ModelRoute | null,
): LocalTidyRoute | null {
  return selectLocalTidyRoutes(inspected, savedLocalFallback)[0] ?? null;
}

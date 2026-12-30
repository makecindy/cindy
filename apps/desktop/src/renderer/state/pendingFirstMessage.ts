import type { JSONContent } from '@tiptap/core';
import type { AttachedFile, MentionedResource } from '@/lib/fileTypes';
import type { BrowserCommentDraftItem } from '@/lib/browserComments';
import type { PastedTextRange, SlashCommandRange } from '@/lib/imageRef';
import type { AgentInputReference } from '@cindy/maker-shared/agent-input-projection';
import type { NewTaskTeamDraft } from '@/features/cc-agent/newTaskTeamDraft';
import type { DeferredUiAssignment } from '@/features/cc-agent/deferredUiAssignment';
import type { BuiltInSkillDraftIntent } from '@/lib/composerDraftStore';
import type { ComposerSource } from '@/lib/composerSource';
import type { UnifiedCommand } from '@/lib/slashCommands';

export type PendingRemoteCollab = {
  deviceId: string;
  pendingLeadInput?: string;
} & (
  | { options: Record<string, unknown>; team?: never }
  | { options?: never; team: NewTaskTeamDraft }
);

export interface FirstMessageIdentity {
  clientId: string;
  createdAt: string;
}

export interface PendingPayload {
  text: string;
  firstMessageIdentity?: FirstMessageIdentity;
  builtInSkillIntent?: BuiltInSkillDraftIntent;
  selectedSlashCommand?: UnifiedCommand;
  files?: AttachedFile[];
  mentions?: MentionedResource[];
  recoveryDraftDoc?: JSONContent | null;
  composerSource?: ComposerSource;
  browserComments?: BrowserCommentDraftItem[];
  vendorOptions?: Record<string, unknown>;
  quotesEncoded?: boolean;
  voiceDictation?: boolean;
  agentReferences?: AgentInputReference[];
  pastedTextRanges?: PastedTextRange[];
  slashCommandRanges?: SlashCommandRange[];
  remoteCollab?: PendingRemoteCollab;
  newTaskTeam?: NewTaskTeamDraft;
  teamLeadInputPending?: boolean;
  deferredUiAssignment?: DeferredUiAssignment;
  onExpire?: () => void;
  createdAt: number;
}

const map = new Map<string, PendingPayload>();
const timers = new Map<string, ReturnType<typeof setTimeout>>();

const PENDING_TTL_MS = 60_000;

function clearPendingTimer(sessionId: string): void {
  const timer = timers.get(sessionId);
  if (timer !== undefined) {
    clearTimeout(timer);
    timers.delete(sessionId);
  }
}

export function setPending(sessionId: string, payload: Omit<PendingPayload, 'createdAt'>): void {
  clearPendingTimer(sessionId);
  const entry: PendingPayload = { ...payload, createdAt: Date.now() };
  map.set(sessionId, entry);
  if (!entry.onExpire) return;
  const timer = setTimeout(() => {
    if (timers.get(sessionId) === timer) timers.delete(sessionId);
    if (map.get(sessionId) !== entry) return;
    map.delete(sessionId);
    entry.onExpire?.();
  }, PENDING_TTL_MS);
  timers.set(sessionId, timer);
}

export function consumePending(sessionId: string): PendingPayload | null {
  clearPendingTimer(sessionId);
  const v = map.get(sessionId);
  if (!v) return null;
  map.delete(sessionId);
  return v;
}

export function hasPending(sessionId: string): boolean {
  return map.has(sessionId);
}

export interface PendingGoalPayload {
  objective: string;
  limits: { maxTurns: number | null; budgetTokens: number | null; noProgressLimit: number | null };
  remoteCollab?: PendingRemoteCollab;
  createdAt: number;
}

const goalMap = new Map<string, PendingGoalPayload>();

export function setPendingGoal(
  sessionId: string,
  payload: Omit<PendingGoalPayload, 'createdAt'>,
): void {
  goalMap.set(sessionId, { ...payload, createdAt: Date.now() });
}

export function consumePendingGoal(sessionId: string): PendingGoalPayload | null {
  const v = goalMap.get(sessionId);
  if (!v) return null;
  goalMap.delete(sessionId);
  return v;
}

const RECOVERY_STORAGE_KEY = 'xdt:pendingHandoffRecovery:v1';
export const RECOVERY_TTL_MS = 7 * 24 * 60 * 60 * 1000;

export type RecoverableHandoffKind = 'message' | 'goal';

export interface RecoverableHandoffDraft {
  text?: JSONContent | null;
  attachments?: AttachedFile[];
  browserComments?: BrowserCommentDraftItem[];
}

interface RecoverableHandoff {
  kind: RecoverableHandoffKind;
  text: string;
  builtInSkillIntent?: BuiltInSkillDraftIntent;
  draft?: RecoverableHandoffDraft;
  createdAt: number;
}

let activeDataOwnerId: string | null = null;

function recoveryStorageKey(): string {
  return activeDataOwnerId
    ? `${RECOVERY_STORAGE_KEY}:${encodeURIComponent(activeDataOwnerId)}`
    : RECOVERY_STORAGE_KEY;
}

export function setPendingHandoffOwner(ownerId: string | null): void {
  if (activeDataOwnerId !== ownerId) {
    for (const timer of timers.values()) clearTimeout(timer);
    timers.clear();
    map.clear();
    goalMap.clear();
  }
  activeDataOwnerId = ownerId;
}

function parseRecoveryDraft(raw: unknown): RecoverableHandoffDraft | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const value = raw as Record<string, unknown>;
  const text = value.text === null || (value.text && typeof value.text === 'object' && !Array.isArray(value.text))
    ? (value.text as JSONContent | null)
    : undefined;
  const attachments = Array.isArray(value.attachments) ? (value.attachments as AttachedFile[]) : undefined;
  const browserComments = Array.isArray(value.browserComments) ? (value.browserComments as BrowserCommentDraftItem[]) : undefined;
  if (text === undefined && !attachments && !browserComments) return undefined;
  return {
    ...(text !== undefined ? { text } : {}),
    ...(attachments ? { attachments } : {}),
    ...(browserComments ? { browserComments } : {}),
  };
}

function parseRecoveryTable(raw: string): {
  table: Record<string, RecoverableHandoff>;
  pruned: boolean;
} {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { table: {}, pruned: true };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { table: {}, pruned: true };
  }
  const now = Date.now();
  const table: Record<string, RecoverableHandoff> = {};
  let pruned = false;
  for (const [sessionId, value] of Object.entries(parsed as Record<string, unknown>)) {
    const entry = (value ?? {}) as Partial<RecoverableHandoff>;
    const usable =
      !!value &&
      typeof value === 'object' &&
      typeof entry.text === 'string' &&
      entry.text !== '' &&
      (entry.kind === 'message' || entry.kind === 'goal') &&
      typeof entry.createdAt === 'number' &&
      now - entry.createdAt <= RECOVERY_TTL_MS;
    if (!usable) {
      pruned = true;
      continue;
    }
    const parsedDraft = parseRecoveryDraft(entry.draft);
    table[sessionId] = {
      kind: entry.kind as RecoverableHandoffKind,
      text: entry.text as string,
      createdAt: entry.createdAt as number,
      ...(entry.builtInSkillIntent &&
      typeof entry.builtInSkillIntent.name === 'string' &&
      typeof entry.builtInSkillIntent.commandName === 'string'
        ? {
            builtInSkillIntent: {
              name: entry.builtInSkillIntent.name,
              commandName: entry.builtInSkillIntent.commandName,
            },
          }
        : {}),
      ...(parsedDraft ? { draft: parsedDraft } : {}),
    };
  }
  return { table, pruned };
}

function readRecoveryTable(key = recoveryStorageKey()): Record<string, RecoverableHandoff> {
  let raw: string | null;
  try {
    raw = window.localStorage.getItem(key);
  } catch {
    return {};
  }
  if (!raw) return {};
  const { table, pruned } = parseRecoveryTable(raw);
  if (pruned) writeRecoveryTable(table, key);
  return table;
}

function writeRecoveryTable(table: Record<string, RecoverableHandoff>, key = recoveryStorageKey()): boolean {
  try {
    if (Object.keys(table).length === 0) {
      window.localStorage.removeItem(key);
      return true;
    }
    window.localStorage.setItem(key, JSON.stringify(table));
    return true;
  } catch {
    return false;
  }
}

export function rememberRecoverableHandoff(
  sessionId: string,
  kind: RecoverableHandoffKind,
  text: string,
  builtInSkillIntent?: BuiltInSkillDraftIntent,
  draft?: RecoverableHandoffDraft,
  createdAt?: number,
): boolean {
  if (!sessionId || text === '') return false;
  const table = readRecoveryTable();
  const base: RecoverableHandoff = {
    kind, text, createdAt: createdAt ?? Date.now(),
    ...(builtInSkillIntent ? { builtInSkillIntent } : {}),
  };
  table[sessionId] = draft ? { ...base, draft } : base;
  if (writeRecoveryTable(table)) return true;
  if (!draft) return false;
  table[sessionId] = base;
  return writeRecoveryTable(table);
}

function forgetRecoverableHandoff(sessionId: string, key: string): void {
  if (!sessionId) return;
  const table = readRecoveryTable(key);
  if (!(sessionId in table)) return;
  delete table[sessionId];
  writeRecoveryTable(table, key);
}

export async function deliverRecoverableHandoff(
  sessionId: string,
  deliver: () => boolean | Promise<boolean>,
): Promise<boolean> {
  const key = recoveryStorageKey();
  const delivered = await deliver();
  if (delivered) forgetRecoverableHandoff(sessionId, key);
  return delivered;
}

export function takeRecoverableHandoff(
  sessionId: string,
  kind: RecoverableHandoffKind,
): string | null {
  return takeRecoverableHandoffPayload(sessionId, kind)?.text ?? null;
}

export function takeRecoverableHandoffPayload(
  sessionId: string,
  kind: RecoverableHandoffKind,
): RecoverableHandoff | null {
  if (!sessionId) return null;
  const table = readRecoveryTable();
  const entry = table[sessionId];
  if (!entry || entry.kind !== kind) return null;
  delete table[sessionId];
  writeRecoveryTable(table);
  return entry;
}

export function __clearAllForTest(): void {
  for (const timer of timers.values()) clearTimeout(timer);
  timers.clear();
  map.clear();
  goalMap.clear();
  activeDataOwnerId = null;
  try {
    window.localStorage.removeItem(RECOVERY_STORAGE_KEY);
  } catch {
  }
}

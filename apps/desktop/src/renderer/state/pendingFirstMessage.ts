import type { AttachedFile, MentionedResource } from '@/lib/fileTypes';
import type { PastedTextRange, SlashCommandRange } from '@/lib/imageRef';
import type { AgentInputReference } from '@cindy/maker-shared/agent-input-projection';
import type { NewTaskTeamDraft } from '@/features/cc-agent/newTaskTeamDraft';
import type { DeferredUiAssignment } from '@/features/cc-agent/deferredUiAssignment';
import type { BuiltInSkillDraftIntent } from '@/lib/composerDraftStore';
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
  vendorOptions?: Record<string, unknown>;
  quotesEncoded?: boolean;
  voiceDictation?: boolean;
  agentReferences?: AgentInputReference[];
  pastedTextRanges?: PastedTextRange[];
  slashCommandRanges?: SlashCommandRange[];
  remoteCollab?: PendingRemoteCollab;
  newTaskTeam?: NewTaskTeamDraft;
  deferredUiAssignment?: DeferredUiAssignment;
  createdAt: number;
}

const map = new Map<string, PendingPayload>();

const PENDING_TTL_MS = 60_000;

export function setPending(sessionId: string, payload: Omit<PendingPayload, 'createdAt'>): void {
  map.set(sessionId, { ...payload, createdAt: Date.now() });
  setTimeout(() => {
    if (map.has(sessionId)) {
      map.delete(sessionId);
    }
  }, PENDING_TTL_MS);
}

export function consumePending(sessionId: string): PendingPayload | null {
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
  setTimeout(() => {
    goalMap.delete(sessionId);
  }, PENDING_TTL_MS);
}

export function consumePendingGoal(sessionId: string): PendingGoalPayload | null {
  const v = goalMap.get(sessionId);
  if (!v) return null;
  goalMap.delete(sessionId);
  return v;
}

const RECOVERY_STORAGE_KEY = 'xdt:pendingHandoffRecovery:v1';
const RECOVERY_TTL_MS = 7 * 24 * 60 * 60 * 1000;

export type RecoverableHandoffKind = 'message' | 'goal';

interface RecoverableHandoff {
  kind: RecoverableHandoffKind;
  text: string;
  builtInSkillIntent?: BuiltInSkillDraftIntent;
  createdAt: number;
}

let activeDataOwnerId: string | null = null;

function recoveryStorageKey(): string {
  return activeDataOwnerId
    ? `${RECOVERY_STORAGE_KEY}:${encodeURIComponent(activeDataOwnerId)}`
    : RECOVERY_STORAGE_KEY;
}

export function setPendingHandoffOwner(ownerId: string | null): void {
  activeDataOwnerId = ownerId;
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

function writeRecoveryTable(table: Record<string, RecoverableHandoff>, key = recoveryStorageKey()): void {
  try {
    if (Object.keys(table).length === 0) {
      window.localStorage.removeItem(key);
      return;
    }
    window.localStorage.setItem(key, JSON.stringify(table));
  } catch {
  }
}

export function rememberRecoverableHandoff(
  sessionId: string,
  kind: RecoverableHandoffKind,
  text: string,
  builtInSkillIntent?: BuiltInSkillDraftIntent,
): void {
  if (!sessionId || text === '') return;
  const table = readRecoveryTable();
  table[sessionId] = {
    kind, text, createdAt: Date.now(),
    ...(builtInSkillIntent ? { builtInSkillIntent } : {}),
  };
  writeRecoveryTable(table);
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
  map.clear();
  goalMap.clear();
  activeDataOwnerId = null;
  try {
    window.localStorage.removeItem(RECOVERY_STORAGE_KEY);
  } catch {
  }
}

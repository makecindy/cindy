import fs from 'node:fs';
import type { Session } from '@cindy/maker-core';
import { ownerScopedPath } from '../dataOwnerPath.js';
import { atomicWriteFileSync } from '../utils/atomicWriteFile.js';

export interface CompletedUnreadHandoffEntry {
  sessionId: string;
  completionToken: string;
  completedAt: number;
}

export type AwaitingQuestionCard = { clientId: string; requestId: string; until: number };
export type AwaitingQuestionHandoffEntry = { sessionId: string; until: number; questions?: AwaitingQuestionCard[] };

const HANDOFF_FILENAME = 'completed-unread-handoff.json';
const HANDOFF_VERSION = 1;
const HANDOFF_MAX_ENTRIES = 500;
const HANDOFF_TTL_MS = 24 * 60 * 60 * 1_000;

let writer: (() => void) | null = null;
export type PendingAsyncQuestionSnapshot = { sessionId: string; minutes: number; questions: { clientId: string; requestId: string }[] };
let awaitingQuestionSource = (): PendingAsyncQuestionSnapshot[] => [];
export const registerAwaitingQuestionSource = (source: typeof awaitingQuestionSource) => { awaitingQuestionSource = source; };
export const listPendingAsyncQuestions = () => awaitingQuestionSource();

type QuestionSession = Pick<Session, 'id' | 'agentKind' | 'remoteHostId' | 'agentDeviceId' | 'getStatus' | 'manageAsyncUserQuestions'>;

export function collectPendingAsyncQuestions(
  sessions: readonly QuestionSession[],
  windowMinutes: (agentKind?: string) => number,
  persistIdOf: (sessionId: string, requestId: string) => string | undefined = () => undefined,
): PendingAsyncQuestionSnapshot[] {
  return sessions.flatMap((session) => {
    let pending: string[];
    try {
      if (session.getStatus() !== 'active') return [];
      pending = (session.manageAsyncUserQuestions({ action: 'list' }).questions ?? [])
        .flatMap((q) => q.status === 'pending' && typeof q.request_id === 'string' && q.request_id ? [q.request_id] : []);
    } catch { return []; }
    if (!pending.length) return [];
    const questions = pending.flatMap((requestId) => {
      const clientId = persistIdOf(session.id, requestId);
      return clientId ? [{ clientId, requestId }] : [];
    });
    return [{ sessionId: session.id, minutes: session.remoteHostId || session.agentDeviceId ? 0 : windowMinutes(session.agentKind), questions }];
  });
}

export function registerCompletedUnreadHandoff(write: () => void): () => void {
  writer = write;
  return () => { if (writer === write) writer = null; };
}

export function handOffCompletedUnread(): void {
  writer?.();
}

function handoffPath(userDataDir: string, ownerId: string): string {
  return ownerScopedPath(userDataDir, ownerId, HANDOFF_FILENAME);
}

function removeHandoff(file: string): void {
  fs.rmSync(file, { force: true });
  fs.rmSync(`${file}.bak`, { force: true });
}

export function writeCompletedUnreadHandoff(
  userDataDir: string,
  ownerId: string,
  entries: readonly CompletedUnreadHandoffEntry[],
  awaitingQuestions: readonly AwaitingQuestionHandoffEntry[] = [],
): void {
  const file = handoffPath(userDataDir, ownerId);
  if (entries.length === 0 && awaitingQuestions.length === 0) return removeHandoff(file);
  const awaiting = awaitingQuestions.length ? { awaitingQuestions: awaitingQuestions.slice(0, HANDOFF_MAX_ENTRIES) } : {};
  atomicWriteFileSync(file, JSON.stringify({ version: HANDOFF_VERSION, entries: entries.slice(0, HANDOFF_MAX_ENTRIES), ...awaiting }));
}

function isValidEntry(value: unknown, now: number): value is CompletedUnreadHandoffEntry {
  const entry = value as Partial<CompletedUnreadHandoffEntry> | null;
  return !!entry && typeof entry.sessionId === 'string' && entry.sessionId.length > 0
    && typeof entry.completionToken === 'string' && entry.completionToken.length > 0 && entry.completionToken.length <= 128
    && typeof entry.completedAt === 'number' && Number.isFinite(entry.completedAt)
    && entry.completedAt <= now && now - entry.completedAt < HANDOFF_TTL_MS;
}

const isLiveUntil = (until: unknown, now: number): until is number =>
  typeof until === 'number' && Number.isFinite(until) && until > now && until - now <= HANDOFF_TTL_MS;

const isValidAwaiting = (value: unknown, now: number): value is AwaitingQuestionHandoffEntry => {
  const entry = value as Partial<AwaitingQuestionHandoffEntry> | null;
  return !!entry && typeof entry.sessionId === 'string' && entry.sessionId.length > 0 && isLiveUntil(entry.until, now);
};

const isShortId = (value: unknown): value is string => typeof value === 'string' && value.length > 0 && value.length <= 256;

function readAwaitingCards(value: unknown, now: number): AwaitingQuestionCard[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return value.flatMap((card: Partial<AwaitingQuestionCard> | null) =>
    card && isShortId(card.clientId) && isShortId(card.requestId) && isLiveUntil(card.until, now)
      ? [{ clientId: card.clientId, requestId: card.requestId, until: card.until }] : []).slice(0, HANDOFF_MAX_ENTRIES);
}

export function takeCompletedUnreadHandoff(userDataDir: string, ownerId: string, now: number = Date.now()): CompletedUnreadHandoffEntry[] {
  return takeUnreadHandoff(userDataDir, ownerId, now).entries;
}

export function takeUnreadHandoff(userDataDir: string, ownerId: string, now: number = Date.now()) {
  const none: { entries: CompletedUnreadHandoffEntry[]; awaitingQuestions: AwaitingQuestionHandoffEntry[] } = { entries: [], awaitingQuestions: [] };
  const file = handoffPath(userDataDir, ownerId);
  let raw: string | null = null;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch {
    raw = null;
  }
  try {
    removeHandoff(file);
  } catch {
    return none;
  }
  try {
    const parsed = raw ? JSON.parse(raw) as { version?: unknown; entries?: unknown; awaitingQuestions?: unknown } : null;
    if (parsed?.version !== HANDOFF_VERSION || !Array.isArray(parsed.entries)) return none;
    const awaiting = Array.isArray(parsed.awaitingQuestions) ? parsed.awaitingQuestions : [];
    return { entries: parsed.entries.filter((entry) => isValidEntry(entry, now)).slice(0, HANDOFF_MAX_ENTRIES)
      .map(({ sessionId, completionToken, completedAt }) => ({ sessionId, completionToken, completedAt })),
    awaitingQuestions: awaiting.filter((entry) => isValidAwaiting(entry, now)).slice(0, HANDOFF_MAX_ENTRIES)
      .map(({ sessionId, until, questions }) => {
        const cards = readAwaitingCards(questions, now);
        return cards ? { sessionId, until, questions: cards } : { sessionId, until };
      }) };
  } catch {
    return none;
  }
}

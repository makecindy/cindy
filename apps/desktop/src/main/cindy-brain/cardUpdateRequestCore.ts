import { isLegacyMailCard, readGhostCardSupersededBy, readMailCard } from '@cindy/maker-shared/ghost-card-form';

import { ghostInstallApprovalToken, type InstalledGhost } from '../../shared/ghost.js';
import type { GhostCardService, GhostCardUpdateResult } from './cardService.js';

export interface PersistedGhostCardRef {
  ghostId: string;
  sessionId: string | null;
  html: string;
}

export interface CardUpdateRequestPorts {
  cards: GhostCardService;
  getGhost(): InstalledGhost | null;
  captureBinding(): () => boolean;
  readCard(callId: string): Promise<PersistedGhostCardRef | null>;
  readSessionStatus(sessionId: string): Promise<string | null>;
}

export interface CardUpdateReceipt {
  ok: true;
  accepted: boolean;
  reason?: string;
}

interface CardUpdateFields {
  callId?: unknown;
  sourceCallId?: unknown;
  state?: unknown;
  supersededBy?: unknown;
  html?: unknown;
}

export function canRefreshGhostCardInBackground(ghost: InstalledGhost | null | undefined): boolean {
  return ghost?.enabled === true && ghost.manifest.card !== undefined && ghost.manifest.routineEvents !== undefined;
}

function receipt(result: GhostCardUpdateResult): CardUpdateReceipt {
  return { ok: true, accepted: result.accepted, ...(result.reason ? { reason: result.reason } : {}) };
}

function captureLive(ports: CardUpdateRequestPorts): () => boolean {
  const bound = ports.captureBinding();
  const revision = ghostInstallApprovalToken(ports.getGhost()?.approval);
  return () => {
    if (!bound()) return false;
    const ghost = ports.getGhost();
    return ghost?.enabled === true && ghostInstallApprovalToken(ghost.approval) === revision;
  };
}

function isValidCallId(value: unknown): value is string {
  return typeof value === 'string' && value.length >= 1 && value.length <= 128;
}

function lookupFailureCode(error: unknown): string {
  if (!(error instanceof Error)) return typeof error;
  const code = (error as { code?: unknown }).code;
  return typeof code === 'string' && /^[A-Z0-9_]{1,64}$/.test(code) ? code : error.name;
}

export async function handleCardUpdateRequest(
  id: string,
  payload: unknown,
  ports: CardUpdateRequestPorts,
): Promise<CardUpdateReceipt> {
  const fields = (typeof payload === 'object' && payload !== null ? payload : {}) as CardUpdateFields;
  if (fields.sourceCallId !== undefined) return receipt(await reopenFromSourceCall(id, payload, fields, ports));
  if (typeof fields.callId !== 'string' || ports.cards.acceptsUpdate(fields.callId)) {
    return receipt(ports.cards.handleCardUpdate(id, payload));
  }
  return receipt(await refreshInBackground(id, payload, fields.callId, fields, ports));
}

async function reopenFromSourceCall(
  id: string,
  payload: unknown,
  fields: CardUpdateFields,
  ports: CardUpdateRequestPorts,
): Promise<GhostCardUpdateResult> {
  const { cards } = ports;
  const mismatch = { accepted: false, reason: 'source-call-mismatch' };
  const { callId, sourceCallId } = fields;
  if (!isValidCallId(callId) || !isValidCallId(sourceCallId)) return cards.refuse(id, 'bad-call-id');
  if (!cards.isSessionCallOf(id, sourceCallId)) return mismatch;
  const live = captureLive(ports);
  let target: { ghostId: string; sessionId: string | null } | null = cards.callInfoOf(callId);
  if (!target) {
    if (!cards.takeLookupBudget(id, 'source')) return cards.refuse(id, 'source-budget');
    target = await ports.readCard(callId);
  }
  if (!target || !live() || !cards.reopenForTool(id, callId, sourceCallId, {
    ghostId: target.ghostId,
    sessionId: target.sessionId ?? null,
  })) return mismatch;
  return cards.handleCardUpdate(id, payload);
}

async function refreshInBackground(
  id: string,
  payload: unknown,
  callId: string,
  fields: CardUpdateFields,
  ports: CardUpdateRequestPorts,
): Promise<GhostCardUpdateResult> {
  const { cards } = ports;
  if (!cards.takeLookupBudget(id, 'background')) return cards.refuse(id, 'background-budget');
  if (!isValidCallId(callId)) return cards.refuse(id, 'bad-call-id');
  if (!canRefreshGhostCardInBackground(ports.getGhost())) return cards.refuse(id, 'unknown-call', { callId });
  if (typeof fields.html !== 'string') return cards.handleCardUpdate(id, payload);
  if (fields.state === 'working') return cards.refuse(id, 'background-working', { callId });
  if (fields.supersededBy !== undefined) return cards.refuse(id, 'bad-superseded-by', { callId });
  if (cards.updatedInBackgroundRecently(id, callId)) return cards.refuse(id, 'rate-limited', { callId });

  const bound = captureLive(ports);
  const live = () => bound() && canRefreshGhostCardInBackground(ports.getGhost());
  let row: PersistedGhostCardRef | null;
  try {
    row = await ports.readCard(callId);
  } catch (error) {
    return cards.refuse(id, 'lookup-failed', { callId, stage: 'card', error: lookupFailureCode(error) });
  }
  if (!live()) return cards.refuse(id, 'stale', { callId });
  if (!row?.sessionId) return cards.refuse(id, 'unknown-call', { callId });
  if (row.ghostId !== id) {
    cards.refuse(id, 'not-owner', { callId, owner: row.ghostId });
    return { accepted: false, reason: 'unknown-call' };
  }
  if (readGhostCardSupersededBy(row.html)) return cards.refuse(id, 'superseded', { callId });
  if (readMailCard(row.html) || isLegacyMailCard(row.html)) return cards.refuse(id, 'host-owned-card', { callId });
  let status: string | null;
  try {
    status = await ports.readSessionStatus(row.sessionId);
  } catch (error) {
    return cards.refuse(id, 'lookup-failed', { callId, stage: 'session', error: lookupFailureCode(error) });
  }
  if (!live() || cards.acceptsUpdate(callId)) return cards.refuse(id, 'stale', { callId });
  if (status === null || status === 'deleted') return cards.refuse(id, 'session-gone', { callId });
  return cards.handleBackgroundCardUpdate(id, payload, row.sessionId);
}

import type { AgentInputQueuedMessage } from '../../../shared/agentInputQueue.js';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { eq } from 'drizzle-orm';
import { FeishuApiError, rewriteCindySessionUrl } from '@cindy/im';
import {
  validateFeishuCardFrame, validateFeishuCardAnswers, type FeishuCard, type FeishuCardAudience,
  type FeishuCardFields, type FeishuCardReceipt, type FeishuCardRequest, type FeishuCardSubmission,
} from '@cindy/slack-hook-protocol';
import { isAppSessionBoundaryPending, ownerScopedUserDataPath } from '../../appSessionState.js';
import { getCurrentDbClientSnapshot } from '../../localDb/client/current.js';
import { sessions } from '../../localDb/schema.js';
import { nativeFormFields, type CardEntity } from './cardKit.js';

export interface CardRoute {
  channel: 'personal' | 'official';
  scopeId: string;
  bindingId: string;
  respondent: string;
  ownerOpenId?: string;
  group: boolean;
  conversation: string;
  companion: string | null;
  companionGeneration?: number;
}
export interface CardRecord extends CardEntity {
  cardId: string; sessionId: string; requestId: string; route: CardRoute;
  revision: number; card: FeishuCard; audience: FeishuCardAudience; expiresAt: number;
  streaming: boolean; sequence: number;
  pending?: FeishuCardRequest;
  lastOperation?: string;
  lastRequestDigest?: string;
  statusPatch?: { sequence: number; uuid: string };
  submissions: { id: string; action: string; once: boolean; delivered: boolean; payload?: FeishuCardSubmission }[];
}
export interface CardCaller {
  route: CardRoute; requestId: string;
  groupMemberOpenId?: string;
  shareBaseUrl?: () => string | null;
  assertCurrent(): void;
  apply(state: CardRecord, req: FeishuCardRequest, save: () => Promise<void>): Promise<void>;
}
export interface CardInput {
  op: 'create' | 'update' | 'stream' | 'close'; operationId: string; cardId?: string; revision?: number;
  card?: FeishuCard; text?: string; expiresAt?: number; streaming?: boolean; audience?: FeishuCardAudience;
}
export class CardUpdateRefused extends Error {}
function definitelyRefused(error: unknown) {
  return error instanceof CardUpdateRefused ||
    (error instanceof FeishuApiError && error.code === 300301) ||
    (error instanceof Error && error.message === 'CARD_PERMISSION_MISSING_PERSONAL_APP');
}
const maxLife = 14 * 86400000;
const hash = (...parts: string[]) => createHash('sha256').update(JSON.stringify(parts)).digest('hex');
export function cardInputDigest(clientId: string, text: string) { return hash(clientId, text); }
const tails = new Map<string, Promise<unknown>>();
function locked<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const next = (tails.get(key) ?? Promise.resolve()).catch(() => {}).then(fn);
  tails.set(key, next);
  return next.finally(() => { if (tails.get(key) === next) tails.delete(key); });
}
export function cardOwner() {
  const db = getCurrentDbClientSnapshot();
  const check = () => {
    if (!db || db !== getCurrentDbClientSnapshot() || isAppSessionBoundaryPending()) throw new Error('CARD_ACCOUNT_CHANGED');
  };
  check();
  return { db: db!, dir: ownerScopedUserDataPath('feishu-task-cards'), check };
}
type Owner = ReturnType<typeof cardOwner>;
function filename(owner: Owner, cardId: string) {
  if (!/^[0-9a-f]{48}$/.test(cardId)) throw new Error('CARD_NOT_FOUND');
  return path.join(owner.dir, cardId + '.json');
}
async function read(file: string): Promise<CardRecord | undefined> {
  try { return JSON.parse(await fs.readFile(file, 'utf8')) as CardRecord; }
  catch (err) { if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err; }
}
async function write(owner: Owner, file: string, state: CardRecord) {
  owner.check();
  await fs.mkdir(owner.dir, { recursive: true, mode: 0o700 });
  const tmp = file + '.' + randomUUID();
  try {
    await fs.writeFile(tmp, JSON.stringify(state), { mode: 0o600, flag: 'wx', flush: true });
    owner.check();
    await fs.rename(tmp, file);
  } finally { await fs.rm(tmp, { force: true }); }
}
async function active(owner: Owner, sessionId: string) {
  const [row] = await owner.db.client.drizzle.select({ status: sessions.status }).from(sessions).where(eq(sessions.id, sessionId)).limit(1);
  owner.check();
  return row?.status === 'active';
}
function sameRoute(a: CardRoute, b: CardRoute) {
  return a.scopeId === b.scopeId && a.bindingId === b.bindingId && a.conversation === b.conversation &&
    a.companion === b.companion && a.companionGeneration === b.companionGeneration && a.channel === b.channel;
}
export async function readOwnedTaskCard(sessionId: string, id: string) {
  const owner = cardOwner();
  const row = await read(filename(owner, id));
  owner.check();
  if (!row || row.sessionId !== sessionId) throw new Error('CARD_NOT_FOUND');
  return row;
}
function normalizeCardSessionLinks(
  card: FeishuCard | undefined,
  shareBaseUrl?: () => string | null,
): FeishuCard | undefined {
  if (!card || typeof card !== 'object' || Array.isArray(card) || !Array.isArray(card.links) || card.links.length === 0 || !shareBaseUrl) {
    return card;
  }
  let base: string | null = null;
  try {
    base = shareBaseUrl();
  } catch {
    return card;
  }
  if (!base) return card;
  let changed = false;
  const links = card.links.map((item) => {
    if (!item || typeof item !== 'object' || Array.isArray(item) || typeof item.url !== 'string') return item;
    const rewritten = rewriteCindySessionUrl(item.url, base);
    if (!rewritten) return item;
    changed = true;
    return { ...item, url: rewritten };
  });
  return changed ? { ...card, links } : card;
}
export async function operateTaskCard(sessionId: string, caller: CardCaller, input: CardInput) {
  const owner = cardOwner();
  const operationId = hash(sessionId, input.operationId).slice(0, 32);
  const cardId = input.op === 'create' ? hash(sessionId, operationId).slice(0, 48) : input.cardId ?? '';
  const file = filename(owner, cardId);
  return locked(file, async () => {
    caller.assertCurrent();
    if (!await active(owner, sessionId)) throw new Error('CARD_TARGET_GONE');
    let state = await read(file);
    if (state && (state.sessionId !== sessionId || !sameRoute(state.route, caller.route))) throw new Error('CARD_ROUTE_CHANGED');
    if (state && caller.groupMemberOpenId !== undefined && state.route.respondent !== caller.groupMemberOpenId) {
      throw new Error('CARD_SCOPE_UNAVAILABLE');
    }
    if (state && state.expiresAt <= Date.now()) throw new Error('CARD_EXPIRED');
    const revision = input.op === 'create' ? 1 : input.revision!;
    const normalizedCard = normalizeCardSessionLinks(input.card, caller.shareBaseUrl);
    const req = { ...input, ...(normalizedCard !== undefined ? { card: normalizedCard } : {}), cardId, revision, requestId: state?.requestId ?? caller.requestId, operationId,
      ...(input.op === 'create' ? { expiresAt: input.expiresAt ?? state?.expiresAt ?? Date.now() + 86400000 } : {}) } as FeishuCardRequest;
    if (validateFeishuCardFrame('feishu.card.request', { ...req })) throw new Error('INVALID_CARD');
    const digest = hash(JSON.stringify(req));
    if (state?.lastOperation === operationId && state.revision === revision) {
      if (state.lastRequestDigest !== digest) throw new Error('CARD_OPERATION_CONFLICT');
      return { cardId, revision };
    }
    if (req.op === 'create') {
      if (req.expiresAt <= Date.now() || req.expiresAt > Date.now() + maxLife) throw new Error('INVALID_CARD_EXPIRY');
      if (!caller.route.group && req.audience?.kind && req.audience.kind !== 'respondent') throw new Error('CARD_AUDIENCE_REQUIRES_GROUP');
      if (req.streaming && (req.card.actions?.length || req.card.forms?.length || req.card.links?.length)) throw new Error('CLOSE_STREAM_BEFORE_CONTROLS');
      state ??= { cardId, sessionId, requestId: req.requestId, route: caller.route, revision: 0, sequence: 0, card: req.card,
        expiresAt: req.expiresAt, audience: req.audience ?? { kind: 'respondent' }, streaming: !!req.streaming, submissions: [] };
    }
    if (!state || revision !== state.revision + 1) throw new Error('STALE_CARD_REVISION');
    if (req.op !== 'create' && ((req.op === 'update') === state.streaming)) throw new Error('INVALID_CARD_STREAM_STATE');
    if (state.pending && JSON.stringify(state.pending) !== JSON.stringify(req)) throw new Error('CARD_OPERATION_PENDING');
    const retrying = Boolean(state.pending);
    if (!retrying) { state.pending = req; state.sequence += 2; }
    const record = state;
    const save = () => write(owner, file, record);
    await save();
    let started = false;
    try {
      caller.assertCurrent();
      started = true;
      await caller.apply(record, req, save);
    } catch (error) {
      if (req.op === 'update' && !retrying && (!started || definitelyRefused(error))) {
        delete record.pending;
        await save();
      }
      throw error;
    }
    owner.check();
    if (req.op === 'create' || req.op === 'update') record.card = req.card;
    else record.card = { ...record.card, markdown: req.text };
    if (req.op === 'close') record.streaming = false;
    record.revision = revision;
    record.lastOperation = operationId;
    record.lastRequestDigest = digest;
    delete record.pending;
    delete record.statusPatch;
    await save();
    return { cardId, revision };
  });
}

export type DeliverCardInput = (sessionId: string, clientId: string, text: string, check: () => void, companion: string | null, guestScope?: 'mutating' | 'destructive', reply?: AgentInputQueuedMessage['feishuCardReply']) => Promise<void>;
let deliver: DeliverCardInput | undefined;
export function bindFeishuCardInput(fn: DeliverCardInput) {
  deliver = fn;
  return () => { if (deliver === fn) deliver = undefined; };
}
type Incoming = Pick<FeishuCardSubmission, 'cardId' | 'action' | 'revision' | 'actorOpenId' | 'submissionId'> & { fields: Record<string, unknown>; formButton?: number };
type ReceiptOutcome<S extends FeishuCardReceipt['status']> = Pick<Extract<FeishuCardReceipt, { status: S }>, 'status' | 'reason'>;
export async function receiveTaskCard(event: Incoming, authorized: (row: CardRecord) => boolean,
  after?: (row: CardRecord, save: () => Promise<void>) => Promise<void>,
  movedAway?: (row: CardRecord) => Promise<void>): Promise<ReceiptOutcome<'accepted'> | ReceiptOutcome<'rejected'>> {
  const owner = cardOwner();
  const reject = (reason: ReceiptOutcome<'rejected'>['reason']) => ({ status: 'rejected' as const, reason });
  if (!/^[0-9a-f]{48}$/.test(event.cardId)) return reject('invalid');
  const file = filename(owner, event.cardId);
  return locked(file, async () => {
    const row = await read(file);
    if (!row) return reject('target-gone');
    const save = () => write(owner, file, row);
    const check = () => {
      owner.check();
      if (!authorized(row)) throw new Error('CARD_ROUTE_CHANGED');
    };
    owner.check();
    if (!authorized(row)) return reject('revoked');
    const entry = row.submissions.find(s => s.id === event.submissionId);
    if (entry?.delivered && after && row.statusPatch && !row.pending) await after(row, save);
    if (entry?.delivered) return { status: 'accepted' as const };
    if (row.expiresAt <= Date.now()) return reject('expired');
    if (!await active(owner, row.sessionId)) return reject('target-gone');
    if (row.audience.kind === 'respondent' && event.actorOpenId !== row.route.respondent ||
        row.audience.kind === 'members' && !row.audience.openIds.includes(event.actorOpenId)) return reject('revoked');
    if (!deliver) throw new Error('CARD_INPUT_UNAVAILABLE');
    let item = entry;
    if (!item) {
      if (row.pending || row.revision !== event.revision || row.streaming) return reject('invalid');
      const button = event.formButton === undefined ? row.card.actions?.find(a => a.name === event.action) :
        row.card.actions?.[event.formButton];
      if (!button || (event.formButton !== undefined && !button.form)) return reject('invalid');
      const action = button.name;
      const fields = event.formButton === undefined ? event.fields as FeishuCardFields : nativeFormFields(row.card, button, event.fields);
      if (!fields || !validateFeishuCardAnswers(row.card, action, fields)) return reject('invalid');
      const once = button.mode === 'once';
      if (once && row.submissions.some(s => s.once && s.action === action)) return reject('invalid');
      if (row.submissions.length >= 2048) return reject('expired');
      item = { id: event.submissionId, action, once, delivered: false, payload: {
        cardId: event.cardId, revision: event.revision, submissionId: event.submissionId, actorOpenId: event.actorOpenId,
        action, fields, requestId: row.requestId, scopeId: row.route.scopeId, bindingId: row.route.bindingId,
      } };
      row.submissions.push(item);
      check();
      await save();
    }
    check();
    const payload = item.payload!;
    const clientId = 'feishu-card-' + hash(row.cardId, item.id);
    try {
      const ownerOpenId = row.route.ownerOpenId ?? (row.route.channel === 'official' ? row.route.respondent : undefined);
      const guestScope = row.route.group && payload.actorOpenId !== ownerOpenId
        ? row.route.companion ? 'destructive' : 'mutating' : undefined;
      const text = JSON.stringify({ type: 'feishu.card.submit', ...payload });
      await deliver(row.sessionId, clientId, text, check, row.route.companion, guestScope,
        { cardId: row.cardId, inputDigest: cardInputDigest(clientId, text) });
    } catch (error) {
      if (error instanceof Error && error.message === 'CARD_HOME_MOVED') {
        row.expiresAt = Date.now();
        await save();
        return reject('revoked');
      }
      if (error instanceof Error && error.message.startsWith('TASK_MOVED:')) {
        row.expiresAt = Date.now();
        await save();
        await movedAway?.(row).catch(() => undefined);
        return reject('revoked');
      }
      throw error;
    }
    owner.check();
    item.delivered = true;
    delete item.payload;
    if (after && !row.pending) {
      row.sequence += 2;
      row.statusPatch = { sequence: row.sequence, uuid: randomUUID() };
    }
    await save();
    if (after && !row.pending) await after(row, save);
    return { status: 'accepted' as const };
  });
}

export async function recoverPersonalTaskCards(current: (row: CardRecord) => boolean,
  patch: (row: CardRecord, save: () => Promise<void>) => Promise<void>) {
  const owner = cardOwner();
  const dir = await fs.opendir(owner.dir).catch((err: NodeJS.ErrnoException) => {
    if (err.code !== 'ENOENT') throw err;
  });
  if (!dir) return;
  let retry = false;
  for await (const file of dir) {
    owner.check();
    if (!file.isFile() || !/^[0-9a-f]{48}\.json$/.test(file.name)) continue;
    try {
      const source = path.join(owner.dir, file.name);
      const row = await read(source);
      if (!row) continue;
      if (row.expiresAt <= Date.now()) {
        await locked(source, async () => {
          owner.check();
          if ((await read(source))?.expiresAt === row.expiresAt) await fs.rm(source, { force: true });
        });
        continue;
      }
      if (!current(row)) continue;
      for (const item of row.submissions) if (item.payload && !item.delivered) {
        owner.check();
        await receiveTaskCard(item.payload, current, patch);
      }
      if (row.statusPatch) await locked(source, async () => {
        const pending = await read(source);
        if (pending?.statusPatch && !pending.pending && current(pending))
          await patch(pending, () => write(owner, source, pending));
      });
    } catch {
      owner.check();
      retry = true;
    }
  }
  if (retry) throw new Error('CARD_RECOVERY_INCOMPLETE');
}

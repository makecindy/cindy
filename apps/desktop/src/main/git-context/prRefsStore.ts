import { createId } from '@paralleldrive/cuid2';
import { and, asc, desc, eq, getTableColumns, gt, gte, inArray, isNull, like, lt, lte, ne, or, sql } from 'drizzle-orm';

import { getDbClient, getCurrentDbClientUserId } from '../localDb/client/current';
import type { DbClient } from '../localDb/client/DbClient';
import { remoteVisibleSessionSql } from '../localDb/ipc/botRemoteVisibility';
import { ghostCards, messages, migrationMeta, sessionPrRefs, sessions } from '../localDb/schema';
import { messageToCamel } from '../localDb/mapper';
import { listProvisionalSessionIds } from '../localDb/provisionalSessions';
import { ordinaryTaskListFilter } from '../localDb/sessionQueries';
import { isSyntheticTriggerText } from '../../shared/interruptedTurn';
import { GHOST_CARD_SPAWN_SEP, ghostCardRootCallId } from '../../shared/ghost';
import { readGhostCardSupersededBy } from '@cindy/maker-shared/ghost-card-form';
import { createLogger } from '../logger.js';
import {
  CARD_PR_ATTR_LIKE, cardHtmlMayDeclarePr, extractCardPrRefs, extractPrRefs, messageContentToText, type PrRef,
} from './prRefExtractor.js';
import { parseGithubPr, parseGithubReadArgs, prStatusKey, type SessionPrRefAction } from '@cindy/maker-shared';
import { buildTaskDeepLink } from '@cindy/maker-shared/brand-identity';
import { throwIpcError } from '../utils/ipcValidate';

const log = createLogger('git-context/pr-refs');

export interface SessionPrRef extends PrRef {
  id: string;
  sessionId: string;
  firstSeenAt: number;
  lastSeenAt: number;
  pinned?: boolean;
  priority?: number;
  manuallyAdded?: boolean;
  removedAt?: number | null;
  associationSource?: string;
  associationOrigin?: string | null;
}

const SCANNED_ROLES = new Set(['user', 'assistant']);

const CARD_ID_IN_CONTENT_RE = /xdt_card_id/;
const CARD_ID_IN_CONTENT_LIKE = '%xdt_card_id%';

function shownCardId(content: unknown): string | null {
  const text = messageContentToText(content);
  if (!CARD_ID_IN_CONTENT_RE.test(text)) return null;
  try {
    const parsed: unknown = JSON.parse(text);
    const id = parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>).xdt_card_id : undefined;
    return typeof id === 'string' && id.length > 0 ? id : null;
  } catch {
    return null;
  }
}

interface ShownCards {
  ready: boolean;
  messageIds: Map<string, Set<string>>;
}

const SHOWN_CARDS_MAX_SESSIONS = 200;
const SHOWN_CARDS_PAGE_ROWS = 500;

const shownCardsByClient = new WeakMap<DbClient, Map<string, ShownCards>>();

function noteShownCard(shown: ShownCards | undefined, content: unknown, messageId: string): void {
  const cardId = shownCardId(content);
  if (!shown || cardId === null) return;
  const messageIds = shown.messageIds.get(cardId);
  if (messageIds) messageIds.add(messageId);
  else shown.messageIds.set(cardId, new Set([messageId]));
}

const LEGACY_PR_PRIORITY_THRESHOLD = 1000000000000;

function manualPrPriority() {
  return sql<number>`case when ${sessionPrRefs.priority} >= ${LEGACY_PR_PRIORITY_THRESHOLD} then 0 else ${sessionPrRefs.priority} end`;
}

function newUnpinnedPrPriority(sessionId: string) {
  return sql<number>`(select coalesce(max(${sessionPrRefs.priority}) + 1, 0)
    from ${sessionPrRefs}
    where ${sessionPrRefs.sessionId} = ${sessionId}
      and ${sessionPrRefs.pinned} = 0
      and ${sessionPrRefs.removedAt} is null
      and ${sessionPrRefs.associationSource} = 'explicit'
      and ${sessionPrRefs.priority} > 0
      and ${sessionPrRefs.priority} < ${LEGACY_PR_PRIORITY_THRESHOLD})`;
}

function prRefColumns() {
  return { ...getTableColumns(sessionPrRefs), priority: manualPrPriority().as('priority') };
}

let onRefsChanged: ((sessionId: string, client: DbClient) => void) | null = null;

export function setPrRefsChangedListener(cb: (sessionId: string, client: DbClient) => void): void {
  onRefsChanged = cb;
}

export async function recordPrRefsForMessage(msg: {
  id: string;
  sessionId: string;
  role: string;
  content: unknown;
  createdAt: string | number;
}, scope?: PrRefsRecomputeScope): Promise<void> {
  const text = messageContentToText(msg.content);
  const mentions = SCANNED_ROLES.has(msg.role) && /(?:\/pull\/|\/-\/merge_requests\/)/.test(text);
  const cardRoot = msg.role === 'tool_result' ? shownCardId(msg.content) : null;
  if (!mentions && cardRoot === null) return;
  try {
    const dbClient = scope?.dbClient ?? getDbClient();
    if (cardRoot !== null) noteShownCard(shownCardsByClient.get(dbClient)?.get(msg.sessionId), msg.content, msg.id);
    await reconcilePrRefsForSession(msg.sessionId,
      scope ?? { dbClient, isCurrent: () => getDbClient() === dbClient }, false,
      { messageId: mentions ? msg.id : null, cardRoot });
  } catch (err) {
    if (scope?.commit) throw err;
    log.warn('record pr refs failed', {
      sessionId: msg.sessionId, err: err instanceof Error ? err.message : String(err),
    });
  }
}

export async function recordPrRefsForCard(sessionId: string, callId: string): Promise<void> {
  try {
    const dbClient = getDbClient();
    await reconcilePrRefsForSession(sessionId,
      { dbClient, isCurrent: () => getDbClient() === dbClient }, false,
      { messageId: null, cardRoot: ghostCardRootCallId(callId) });
  } catch (err) {
    log.warn('record card pr refs failed', {
      sessionId, err: err instanceof Error ? err.message : String(err),
    });
  }
}

export function trackCardPrRefs(card: { sessionId: string | null; callId: string; html: string }): void {
  if (card.sessionId && cardHtmlMayDeclarePr(card.html)) void recordPrRefsForCard(card.sessionId, card.callId);
}

export async function recordPrRefsForImportedMessages(sessionId: string, request?: {
  dbClient: DbClient;
  preSend(): void;
}): Promise<void> {
  if (request) {
    const { dbClient, preSend } = request;
    await reconcilePrRefsForSession(sessionId, guardedPrRefsScope(dbClient, preSend), false);
    return;
  }
  try {
    const dbClient = getDbClient();
    await reconcilePrRefsForSession(sessionId,
      { dbClient, isCurrent: () => getDbClient() === dbClient }, false);
  } catch (err) {
    log.warn('record imported pr refs failed', {
      sessionId, err: err instanceof Error ? err.message : String(err),
    });
  }
}

interface PrRefsRecomputeScope {
  dbClient: DbClient;
  isCurrent: () => boolean;
  commit?: (query: { toSQL(): { sql: string; params: unknown[] } }) => Promise<unknown>;
}

export function guardedPrRefsScope(dbClient: DbClient, guard: () => void): PrRefsRecomputeScope {
  return {
    dbClient, isCurrent: () => { guard(); return true; },
    commit: query => {
      guard();
      const { sql, params } = query.toSQL();
      return dbClient.exec(sql, params, guard);
    },
  };
}

const pendingPrWrites = new WeakMap<DbClient, Map<string, Promise<void>>>();

async function acquirePrWrite(dbClient: DbClient, sessionId: string): Promise<() => void> {
  let sessions = pendingPrWrites.get(dbClient);
  if (!sessions) {
    sessions = new Map();
    pendingPrWrites.set(dbClient, sessions);
  }
  const previous = sessions.get(sessionId) ?? Promise.resolve();
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const pending = previous.then(() => held);
  sessions.set(sessionId, pending);
  const queue = sessions;
  void pending.then(() => {
    if (queue.get(sessionId) === pending) queue.delete(sessionId);
  });
  await previous;
  return release;
}

async function upsertPrRefsWithinWrite(
  dbClient: DbClient,
  sessionId: string,
  refs: PrRef[],
  atMs?: number,
  opts?: { authoritative?: boolean; scope?: PrRefsRecomputeScope; origin?: 'message' | 'card' },
): Promise<void> {
  const db = dbClient.drizzle;
  const ts = atMs ?? Date.now();
  const origin = opts?.origin ?? 'message';
  for (const ref of refs) {
    if (opts?.scope && !opts.scope.isCurrent()) return;
    const query = db
      .insert(sessionPrRefs)
      .values({
        id: createId(),
        sessionId,
        provider: ref.provider ?? 'github',
        host: ref.host ?? 'github.com',
        owner: ref.owner,
        repo: ref.repo,
        prNumber: ref.prNumber,
        url: ref.url,
        firstSeenAt: ts,
        lastSeenAt: ts,
        associationSource: 'explicit',
        associationOrigin: origin,
        priority: newUnpinnedPrPriority(sessionId),
      })
      .onConflictDoUpdate({
        target: [
          sessionPrRefs.sessionId,
          sessionPrRefs.provider,
          sessionPrRefs.host,
          sessionPrRefs.owner,
          sessionPrRefs.repo,
          sessionPrRefs.prNumber,
        ],
        set: {
          lastSeenAt: opts?.authoritative ? ts : sql`max(${sessionPrRefs.lastSeenAt}, ${ts})`,
          firstSeenAt: sql`min(${sessionPrRefs.firstSeenAt}, ${ts})`,
          associationSource: sql`case when ${sessionPrRefs.removedAt} is null then 'explicit' else ${sessionPrRefs.associationSource} end`,
          associationOrigin: sql`coalesce(${sessionPrRefs.associationOrigin}, ${origin})`,
        },
      });
    if (opts?.scope?.commit) await opts.scope.commit(query);
    else await query;
  }
}

const BACKFILL_META_KEY = 'git_context_pr_refs_backfill_v4';

const backfilledClients = new WeakSet<DbClient>();

export async function ensurePrRefsBackfill(): Promise<void> {
  const uid = getCurrentDbClientUserId();
  if (uid === null) return;
  const dbClient = getDbClient();
  if (backfilledClients.has(dbClient)) return;
  backfilledClients.add(dbClient);
  const scope = { dbClient, isCurrent: () => getDbClient() === dbClient };
  try {
    const db = dbClient.drizzle;
    const done = await db
      .select()
      .from(migrationMeta)
      .where(eq(migrationMeta.key, BACKFILL_META_KEY))
      .limit(1);
    if (done.length > 0) return;

    const rows = await db
      .select({
        sessionId: messages.sessionId,
      })
      .from(messages)
      .innerJoin(sessions, eq(sessions.id, messages.sessionId))
      .where(
        and(
          inArray(messages.role, ['user', 'assistant']),
          isNull(messages.rewindAt),
          or(isNull(sessions.clearedAt), gt(messages.createdAt, sessions.clearedAt)),
          or(
            like(messages.content, '%github.com%/pull/%'),
            like(messages.content, '%/-/merge_requests/%'),
          ),
        ),
      )
      .groupBy(messages.sessionId)
      .orderBy(sql`min(${messages.createdAt})`);

    const touched = new Set(rows.map(row => row.sessionId));
    for (const sessionId of touched) {
      if (!scope.isCurrent()) { backfilledClients.delete(dbClient); return; }
      await reconcilePrRefsForSession(sessionId, scope, false);
    }

    if (!scope.isCurrent()) { backfilledClients.delete(dbClient); return; }
    await db
      .insert(migrationMeta)
      .values({ key: BACKFILL_META_KEY, value: 'done' })
      .onConflictDoUpdate({ target: migrationMeta.key, set: { value: 'done' } });

    log.info('pr refs backfill complete', { candidates: rows.length, sessions: touched.size });
  } catch (err) {
    backfilledClients.delete(dbClient);
    log.warn('pr refs backfill failed', {
      err: err instanceof Error ? err.message : String(err),
    });
  }
}

export async function recomputePrRefsForSession(
  sessionId: string,
  scope?: PrRefsRecomputeScope,
): Promise<void> {
  try {
    await reconcilePrRefsForSession(sessionId, scope, true);
  } catch (err) {
    if (scope?.commit) throw err;
    log.warn('recompute pr refs failed', {
      sessionId, err: err instanceof Error ? err.message : String(err),
    });
  }
}

interface PrMention {
  at: number;
  refs: PrRef[];
  origin: 'message' | 'card';
}

async function readDeclaredCards(db: DbClient['drizzle'], sessionId: string, root: string | null) {
  const spawnPrefix = `${root}${GHOST_CARD_SPAWN_SEP}`;
  const cards = await db
    .select({ callId: ghostCards.callId, html: ghostCards.html })
    .from(ghostCards)
    .where(and(
      eq(ghostCards.sessionId, sessionId),
      root === null ? undefined : or(
        eq(ghostCards.callId, root),
        and(gte(ghostCards.callId, spawnPrefix), lt(ghostCards.callId, `${spawnPrefix}\uffff`)),
      ),
      or(...CARD_PR_ATTR_LIKE.map(pattern => like(ghostCards.html, pattern))),
    ));
  return cards
    .filter(card => !readGhostCardSupersededBy(card.html))
    .map(card => ({ root: ghostCardRootCallId(card.callId), refs: extractCardPrRefs(card.html) }))
    .filter(card => card.refs.length > 0);
}

async function loadShownCards(
  dbClient: DbClient,
  sessionId: string,
  clearedAt: number | null,
  scope: PrRefsRecomputeScope | undefined,
): Promise<ShownCards> {
  let bySession = shownCardsByClient.get(dbClient);
  if (!bySession) {
    bySession = new Map();
    shownCardsByClient.set(dbClient, bySession);
  }
  const shown: ShownCards = { ready: false, messageIds: new Map() };
  bySession.delete(sessionId);
  bySession.set(sessionId, shown);
  if (bySession.size > SHOWN_CARDS_MAX_SESSIONS) bySession.delete(bySession.keys().next().value!);
  const db = dbClient.drizzle;
  let after = clearedAt;
  try {
    while (!scope || scope.isCurrent()) {
      const unread = [eq(messages.sessionId, sessionId), after !== null ? gt(messages.createdAt, after) : undefined];
      const [last] = await db
        .select({ createdAt: messages.createdAt })
        .from(messages)
        .where(and(...unread))
        .orderBy(asc(messages.createdAt))
        .limit(1)
        .offset(SHOWN_CARDS_PAGE_ROWS - 1);
      const rows = await db
        .select({ id: messages.id, content: messages.content })
        .from(messages)
        .where(and(
          ...unread,
          last ? lte(messages.createdAt, last.createdAt) : undefined,
          isNull(messages.rewindAt),
          eq(messages.role, 'tool_result'),
          like(messages.content, CARD_ID_IN_CONTENT_LIKE),
        ));
      for (const row of rows) noteShownCard(shown, row.content, row.id);
      if (!last) {
        shown.ready = true;
        break;
      }
      after = last.createdAt;
    }
  } finally {
    if (!shown.ready && bySession.get(sessionId) === shown) bySession.delete(sessionId);
  }
  return shown;
}

async function readVisibleCardMentions(
  dbClient: DbClient,
  sessionId: string,
  clearedAt: number | null,
  changedRoot: string | null,
  scope: PrRefsRecomputeScope | undefined,
): Promise<PrMention[]> {
  const db = dbClient.drizzle;
  if (changedRoot === null) shownCardsByClient.get(dbClient)?.delete(sessionId);
  let declared = await readDeclaredCards(db, sessionId, changedRoot);
  if (declared.length === 0) return [];
  let shown = shownCardsByClient.get(dbClient)?.get(sessionId);
  if (!shown?.ready) {
    shown = await loadShownCards(dbClient, sessionId, clearedAt, scope);
    if (!shown.ready) return [];
    if (changedRoot !== null) declared = await readDeclaredCards(db, sessionId, null);
  }
  const roots = [...new Set(declared.map(card => card.root))];
  const resultIds = roots.flatMap(root => [...(shown.messageIds.get(root) ?? [])]);
  const drawnOn = await db
    .select({ root: messages.clientId, createdAt: messages.createdAt })
    .from(messages)
    .where(and(eq(messages.sessionId, sessionId), inArray(messages.clientId, roots), isNull(messages.rewindAt)));
  const results = resultIds.length === 0 ? [] : await db
    .select({ sessionId: messages.sessionId, content: messages.content, createdAt: messages.createdAt })
    .from(messages)
    .where(and(inArray(messages.id, resultIds), eq(messages.role, 'tool_result'), isNull(messages.rewindAt)));
  const shownAt = new Map<string, number>();
  for (const { root, createdAt } of [
    ...drawnOn,
    ...results.filter(row => row.sessionId === sessionId)
      .map(row => ({ root: shownCardId(row.content), createdAt: row.createdAt })),
  ]) {
    if (root === null || (clearedAt !== null && createdAt <= clearedAt)) continue;
    shownAt.set(root, Math.max(createdAt, shownAt.get(root) ?? createdAt));
  }
  return declared.flatMap(({ root, refs }) => {
    const at = shownAt.get(root);
    return at === undefined ? [] : [{ at, refs, origin: 'card' as const }];
  });
}

interface ReconcileTarget {
  messageId: string | null;
  cardRoot: string | null;
}

async function reconcilePrRefsForSession(
  sessionId: string,
  scope: PrRefsRecomputeScope | undefined,
  prune: boolean,
  target?: ReconcileTarget,
): Promise<void> {
  let release: (() => void) | undefined;
  try {
    if (scope && !scope.isCurrent()) return;
    const dbClient = scope?.dbClient ?? getDbClient();
    release = await acquirePrWrite(dbClient, sessionId);
    if (scope && !scope.isCurrent()) return;
    const db = dbClient.drizzle;
    const [sessionRow] = await db
      .select({ clearedAt: sessions.clearedAt })
      .from(sessions)
      .where(eq(sessions.id, sessionId))
      .limit(1);
    if (scope && !scope.isCurrent()) return;
    if (!sessionRow) return;
    const clearedAt = sessionRow.clearedAt;

    const conds = [
      eq(messages.sessionId, sessionId),
      isNull(messages.rewindAt),
      inArray(messages.role, ['user', 'assistant']),
      or(like(messages.content, '%/pull/%'), like(messages.content, '%/-/merge_requests/%')),
    ];
    if (clearedAt !== null) conds.push(gt(messages.createdAt, clearedAt));
    if (target?.messageId) conds.push(eq(messages.id, target.messageId));

    const rows = target?.messageId === null ? [] : await db
      .select()
      .from(messages)
      .where(and(...conds))
      .orderBy(asc(messages.createdAt));
    const cardMentions = !target || target.cardRoot !== null
      ? await readVisibleCardMentions(dbClient, sessionId, clearedAt, target?.cardRoot ?? null, scope)
      : [];

    if (scope && !scope.isCurrent()) return;
    const readRefs = () => db.select(prRefColumns()).from(sessionPrRefs)
      .where(eq(sessionPrRefs.sessionId, sessionId)).orderBy(asc(sessionPrRefs.id));
    const before = await readRefs();
    const keep = new Set<string>();
    const mentions: PrMention[] = [...cardMentions];
    for (const row of rows) {
      if (scope && !scope.isCurrent()) return;
      const message = messageToCamel(row);
      if (message.role === 'user') {
        const text = typeof message.content === 'string' ? message.content
          : (message.content as { text?: unknown } | null)?.text;
        if (message.agentMeta?.autoResume === true ||
            (typeof text === 'string' && isSyntheticTriggerText(text))) continue;
      }
      const refs = extractPrRefs(messageContentToText(message.content));
      if (refs.length > 0) mentions.push({ at: row.createdAt, refs, origin: 'message' });
    }
    mentions.sort((a, b) => a.at - b.at);
    for (const mention of mentions) {
      if (scope && !scope.isCurrent()) return;
      for (const ref of mention.refs) keep.add(prStatusKey(ref));
      await upsertPrRefsWithinWrite(dbClient, sessionId, mention.refs, mention.at, {
        authoritative: prune,
        scope,
        origin: mention.origin,
      });
    }

    if (scope && !scope.isCurrent()) return;
    if (prune) {
      const staleIds = before
        .filter((r) => !r.manuallyAdded && r.removedAt === null && !keep.has(prStatusKey(r)))
        .map((r) => r.id);
      if (staleIds.length > 0) {
        const deletion = db.delete(sessionPrRefs).where(inArray(sessionPrRefs.id, staleIds));
        if (scope?.commit) await scope.commit(deletion);
        else await deletion;
      }
    }
    if (scope && !scope.isCurrent()) return;
    const after = await readRefs();
    if ((!scope || scope.isCurrent()) && JSON.stringify(before) !== JSON.stringify(after)) {
      onRefsChanged?.(sessionId, dbClient);
    }
  } finally {
    release?.();
  }
}

export async function listAllPrRefs(dbClient: DbClient = getDbClient()): Promise<SessionPrRef[]> {
  const db = dbClient.drizzle;
  const rows = await db
    .select(prRefColumns())
    .from(sessionPrRefs)
    .where(and(isNull(sessionPrRefs.removedAt), eq(sessionPrRefs.associationSource, 'explicit')))
    .orderBy(
      desc(sessionPrRefs.pinned),
      desc(manualPrPriority()),
      desc(sessionPrRefs.lastSeenAt),
    )
    .limit(2000);
  return rows.map(rowToSessionPrRef);
}

export async function listRemoteListablePrRefs(dbClient: DbClient = getDbClient()): Promise<SessionPrRef[]> {
  const drafts = listProvisionalSessionIds();
  const rows = await dbClient.drizzle
    .select(prRefColumns())
    .from(sessionPrRefs)
    .innerJoin(sessions, eq(sessions.id, sessionPrRefs.sessionId))
    .where(and(
      isNull(sessionPrRefs.removedAt),
      eq(sessionPrRefs.associationSource, 'explicit'),
      ordinaryTaskListFilter(),
      ne(sessions.status, 'deleted'),
      sql.raw(remoteVisibleSessionSql('sessions')),
      drafts.length ? sql`${sessions.id} not in (select value from json_each(${JSON.stringify(drafts)}))` : undefined,
    ))
    .orderBy(
      desc(sql<number>`case when ${sessions.status} = 'active' then 1 else 0 end`),
      desc(sessionPrRefs.pinned),
      desc(manualPrPriority()),
      desc(sessionPrRefs.lastSeenAt),
    )
    .limit(2000);
  return rows.map(rowToSessionPrRef);
}

export async function listGithubPrSessions(input: unknown, sourceDevice: string, remote: boolean) {
  const args = parseGithubReadArgs(input);
  const pr = parseGithubPr(args.pr);
  const limit = args.limit ?? 50;
  const dbClient = getDbClient();
  const drafts = remote ? listProvisionalSessionIds() : [];
  const rows = await dbClient.drizzle.select({
    sessionId: sessionPrRefs.sessionId, title: sessions.title, status: sessions.status,
  }).from(sessionPrRefs).innerJoin(sessions, eq(sessions.id, sessionPrRefs.sessionId)).where(and(
    eq(sessionPrRefs.provider, 'github'),
    eq(sessionPrRefs.host, 'github.com'),
    eq(sessionPrRefs.owner, pr.owner),
    eq(sessionPrRefs.repo, pr.repo),
    eq(sessionPrRefs.prNumber, pr.prNumber),
    eq(sessionPrRefs.associationSource, 'explicit'),
    isNull(sessionPrRefs.removedAt),
    ordinaryTaskListFilter(),
    ne(sessions.status, 'deleted'),
    remote ? sql.raw(remoteVisibleSessionSql('sessions')) : undefined,
    drafts.length ? sql`${sessions.id} not in (select value from json_each(${JSON.stringify(drafts)}))` : undefined,
    args.after ? gt(sessionPrRefs.sessionId, args.after) : undefined,
  )).orderBy(asc(sessionPrRefs.sessionId)).limit(limit + 1);
  if (getDbClient() !== dbClient) throwIpcError('PERMISSION_DENIED', 'Account changed');
  const page = rows.slice(0, limit);
  const hasMore = rows.length > limit;
  return {
    ok: true,
    source_device: sourceDevice,
    sessions: page.map(row => ({
      session_id: remote ? `${sourceDevice}::${row.sessionId}` : row.sessionId,
      title: row.title ?? '',
      status: row.status,
      sessionUrl: buildTaskDeepLink(row.sessionId, sourceDevice),
    })),
    has_more: hasMore,
    next_cursor: hasMore ? page.at(-1)!.sessionId : null,
  };
}

export async function listPrRefs(sessionId: string, dbClient: DbClient = getDbClient()): Promise<SessionPrRef[]> {
  return (await taskPrRefsQuery(sessionId, dbClient)).map(rowToSessionPrRef);
}

export function readTaskPrRefSnapshot(sessionId: string, dbClient: DbClient): SessionPrRef[] {
  return taskPrRefsQuery(sessionId, dbClient).all().map(rowToSessionPrRef);
}

function taskPrRefsQuery(sessionId: string, dbClient: DbClient) {
  return dbClient.drizzle
    .select(prRefColumns())
    .from(sessionPrRefs)
    .where(
      and(
        eq(sessionPrRefs.sessionId, sessionId),
        isNull(sessionPrRefs.removedAt),
        eq(sessionPrRefs.associationSource, 'explicit'),
      ),
    )
    .orderBy(
      desc(sessionPrRefs.pinned),
      desc(manualPrPriority()),
      desc(sessionPrRefs.lastSeenAt),
    );
}

function rowToSessionPrRef(r: typeof sessionPrRefs.$inferSelect): SessionPrRef {
  return {
    id: r.id,
    sessionId: r.sessionId,
    provider: r.provider,
    host: r.host,
    owner: r.owner,
    repo: r.repo,
    prNumber: r.prNumber,
    url: r.url,
    firstSeenAt: r.firstSeenAt,
    lastSeenAt: r.lastSeenAt,
    pinned: r.pinned,
    priority: r.priority,
    manuallyAdded: r.manuallyAdded,
    removedAt: r.removedAt,
    associationSource: r.associationSource,
    associationOrigin: r.associationOrigin,
  };
}

export async function managePrRefs(
  sessionId: string,
  action: SessionPrRefAction | { action: 'list' },
  verifyPr: (ref: PrRef) => Promise<void>,
  origin = 'ui',
  assertCurrent?: () => void,
  assertWritable?: () => void,
): Promise<SessionPrRef[]> {
  const dbClient = getDbClient();
  const assertScope = () => {
    if (getDbClient() !== dbClient) throwIpcError('PERMISSION_DENIED', 'Account changed');
    assertCurrent?.();
  };
  const assertCommit = () => { assertScope(); assertWritable?.(); };
  let verified: PrRef | undefined;
  for (;;) {
    const release = await acquirePrWrite(dbClient, sessionId);
    let result: SessionPrRef[] | { verify: PrRef };
    try {
      if (action.action === 'list') assertScope();
      else assertCommit();
      result = await managePrRefsWithinWrite(
        dbClient, sessionId, action, origin, verified, assertScope, assertWritable ? assertCommit : undefined,
      );
    } finally {
      release();
    }
    if (Array.isArray(result)) return result;
    assertCommit();
    await verifyPr(result.verify);
    assertScope();
    verified = result.verify;
  }
}

async function managePrRefsWithinWrite(
  dbClient: DbClient,
  sessionId: string,
  action: SessionPrRefAction | { action: 'list' },
  origin: string,
  verified: PrRef | undefined,
  assertScope: () => void,
  assertCommit?: () => void,
): Promise<SessionPrRef[] | { verify: PrRef }> {
  const isVerified = (ref: PrRef) =>
    verified !== undefined && prStatusKey(verified) === prStatusKey(ref);
  const db = dbClient.drizzle;
  const commit = (statement: PromiseLike<unknown> & { toSQL(): { sql: string; params: unknown[] } }) => {
    if (!assertCommit) {
      assertScope();
      return statement;
    }
    const { sql, params } = statement.toSQL();
    return dbClient.exec(sql, params, assertCommit);
  };
  const [session] = await db
    .select({ source: sessions.source })
    .from(sessions)
    .where(eq(sessions.id, sessionId))
    .limit(1);
  if (!session) throwIpcError('NOT_FOUND', 'Session not found');
  if (session.source === 'review' && action.action !== 'list')
    throwIpcError('PERMISSION_DENIED', 'Review is read-only');
  const rows = await db
    .select()
    .from(sessionPrRefs)
    .where(eq(sessionPrRefs.sessionId, sessionId));
  if (action.action === 'add') {
    if (action.url.length > 2048) throwIpcError('INVALID_PARAMS', 'PR URL too long');
    let url: URL;
    try {
      url = new URL(action.url);
    } catch {
      throwIpcError('INVALID_PARAMS', 'Invalid GitHub PR URL');
    }
    if (
      url.protocol !== 'https:' ||
      url.username ||
      url.password ||
      url.port ||
      !(
        (url.hostname === 'github.com' &&
          /^\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/pull\/[1-9]\d*(?:\/(?:files|commits|checks))?\/?$/.test(
            url.pathname,
          )) ||
        /^(?:\/[A-Za-z0-9_.-]+){2,}\/-\/merge_requests\/[1-9]\d*\/?$/.test(url.pathname)
      )
    ) {
      throwIpcError('INVALID_PARAMS', 'Invalid GitHub PR URL');
    }
    const ref = extractPrRefs(url.href)[0];
    if (!ref) throwIpcError('INVALID_PARAMS', 'Invalid GitHub PR number');
    const existing = rows.find((r) => prStatusKey(r) === prStatusKey(ref));
    if (existing?.removedAt != null)
      throwIpcError('ALREADY_EXISTS', 'Restore the removed PR first');
    if (!existing || existing.associationSource === 'legacy' || !existing.manuallyAdded) {
      if (!isVerified(ref)) return { verify: ref };
      const now = Date.now();
      if (existing) {
        await commit(db
          .update(sessionPrRefs)
          .set({ associationSource: 'explicit', associationOrigin: origin, manuallyAdded: true })
          .where(eq(sessionPrRefs.id, existing.id)));
      } else
        await commit(db.insert(sessionPrRefs).values({
          id: createId(),
          sessionId,
          ...ref,
          firstSeenAt: now,
          lastSeenAt: now,
          manuallyAdded: true,
          associationSource: 'explicit',
          associationOrigin: origin,
          priority: newUnpinnedPrPriority(sessionId),
        }));
    }
  } else if (action.action === 'reorder') {
    const ids = action.ids;
    const first = rows.find((row) => row.id === ids[0] && row.removedAt === null);
    const group = first
      ? rows.filter(
          (row) =>
            row.removedAt === null &&
            row.associationSource === 'explicit' &&
            row.pinned === first.pinned,
        )
      : [];
    if (
      !first ||
      new Set(ids).size !== ids.length ||
      ids.length !== group.length ||
      !group.every((row) => ids.includes(row.id))
    ) {
      throwIpcError('INVALID_PARAMS', 'Reorder requires every active PR in one pin group');
    }
    await commit(db
      .update(sessionPrRefs)
      .set({
        priority: sql`case ${sessionPrRefs.id} ${sql.join(
          ids.map((id, index) => sql`when ${id} then ${ids.length - index}`),
          sql` `,
        )} end`,
        manuallyAdded: true,
        associationSource: 'explicit',
        associationOrigin: origin,
      })
      .where(and(eq(sessionPrRefs.sessionId, sessionId), inArray(sessionPrRefs.id, ids))));
  } else if (action.action !== 'list') {
    const row = rows.find((r) => r.id === action.id);
    if (!row) throwIpcError('NOT_FOUND', 'PR association not found');
    if (
      action.action === 'pin' &&
      !row.pinned &&
      rows.filter((r) => r.pinned && r.removedAt === null && r.associationSource === 'explicit')
        .length >= 3
    ) {
      throwIpcError('INVALID_PARAMS', 'At most three pinned PRs');
    }
    if (row.removedAt !== null && !['restore', 'remove'].includes(action.action))
      throwIpcError('INVALID_PARAMS', 'Restore the PR first');
    if (['restore', 'pin', 'unpin'].includes(action.action) && row.associationSource === 'legacy' && !isVerified(row))
      return { verify: row };
    const patch =
      action.action === 'remove'
        ? { removedAt: row.removedAt ?? Date.now(), pinned: false,
            ...(row.removedAt === null && origin.startsWith('plugin:') ? { associationOrigin: origin } : {}) }
        : action.action === 'restore'
          ? {
              removedAt: null,
              manuallyAdded: true,
              associationSource: 'explicit',
              associationOrigin: origin,
            }
          : {
              pinned: action.action === 'pin',
              manuallyAdded: true,
              associationSource: 'explicit',
              associationOrigin: origin,
            };
    await commit(db.update(sessionPrRefs).set(patch).where(eq(sessionPrRefs.id, row.id)));
  }
  const result = await db
    .select(prRefColumns())
    .from(sessionPrRefs)
    .where(eq(sessionPrRefs.sessionId, sessionId))
    .orderBy(
      desc(sessionPrRefs.pinned),
      desc(manualPrPriority()),
      desc(sessionPrRefs.lastSeenAt),
    );
  assertScope();
  if (action.action !== 'list') onRefsChanged?.(sessionId, dbClient);
  return result.map(rowToSessionPrRef);
}

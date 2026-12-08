import { and, desc, eq, gt, isNotNull, isNull, lt, or, sql } from 'drizzle-orm';

import { isSubagentParentToolUseId } from '@cindy/maker-shared/message-render';

import { getDbClient } from './client/current.js';
import { messages, sessions } from './schema.js';

export type CodexPlanLifecycle = 'active' | 'interrupted' | 'sealed';

export interface CodexPlanEntry {
  step: string;
  status: 'pending' | 'in_progress' | 'completed';
}

export interface CodexPlanStateSnapshot {
  turnId: string;
  plan: CodexPlanEntry[];
  state: CodexPlanLifecycle;
  engine?: string;
  consumed?: boolean;
}

function snapshotJson(snapshot: CodexPlanStateSnapshot): string {
  return JSON.stringify(snapshot);
}

function samePlanTurn(turnId: string) {
  return sql`json_extract(${sessions.codexPlanJson}, '$.turnId') = ${turnId}`;
}

function normalizePlanStatus(value: unknown): CodexPlanEntry['status'] | null {
  return value === 'pending' || value === 'in_progress' || value === 'completed' ? value : null;
}

export function normalizeCodexPlanEntries(value: unknown): CodexPlanEntry[] | null {
  if (!Array.isArray(value)) return null;
  const plan: CodexPlanEntry[] = [];
  for (const item of value) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return null;
    const row = item as Record<string, unknown>;
    const status = normalizePlanStatus(row.status);
    if (typeof row.step !== 'string' || !status) return null;
    plan.push({ step: row.step, status });
  }
  return plan;
}

function planTurnId(toolUseId: unknown): string | null {
  if (typeof toolUseId !== 'string' || !toolUseId.startsWith('plan:')) return null;
  const turnId = toolUseId.slice('plan:'.length);
  return turnId.length > 0 ? turnId : null;
}

export interface CodexPlanUpdateData {
  toolUseId?: unknown;
  toolName?: unknown;
  input?: unknown;
}

export function parseCodexPlanUpdate(
  data: CodexPlanUpdateData | null | undefined,
): { turnId: string; plan: CodexPlanEntry[] } | null {
  if (data?.toolName !== 'update_plan') return null;
  const turnId = planTurnId(data.toolUseId);
  if (!turnId || !data.input || typeof data.input !== 'object' || Array.isArray(data.input)) {
    return null;
  }
  const plan = normalizeCodexPlanEntries((data.input as Record<string, unknown>).plan);
  return plan ? { turnId, plan } : null;
}

export function parseTodoWritePlanUpdate(
  data: CodexPlanUpdateData | null | undefined,
): { turnId: string; plan: CodexPlanEntry[] } | null {
  if (data?.toolName !== 'TodoWrite') return null;
  if (typeof data.toolUseId !== 'string' || data.toolUseId.length === 0) return null;
  if (!data.input || typeof data.input !== 'object' || Array.isArray(data.input)) return null;
  const todos = (data.input as Record<string, unknown>).todos;
  if (!Array.isArray(todos)) return null;
  const plan: CodexPlanEntry[] = [];
  for (const item of todos) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return null;
    const row = item as Record<string, unknown>;
    const status = normalizePlanStatus(row.status);
    const content = typeof row.content === 'string' ? row.content.trim() : '';
    if (content.length === 0 || !status) return null;
    plan.push({ step: content, status });
  }
  return plan ? { turnId: data.toolUseId, plan } : null;
}

export interface SessionPlanUpdateMeta {
  parentUuid?: unknown;
}

export function parseSessionPlanUpdate(
  data: CodexPlanUpdateData | null | undefined,
  meta?: SessionPlanUpdateMeta | null,
): { turnId: string; plan: CodexPlanEntry[] } | null {
  const parentUuid = typeof meta?.parentUuid === 'string' ? meta.parentUuid : '';
  if (parentUuid.length > 0 && isSubagentParentToolUseId(parentUuid)) return null;
  return parseCodexPlanUpdate(data) ?? parseTodoWritePlanUpdate(data);
}

export async function writeCodexPlanUpdate(
  sessionId: string,
  update: { turnId: string; plan: CodexPlanEntry[] },
  lifecycle: CodexPlanLifecycle = 'active',
  engine?: string,
): Promise<void> {
  const db = getDbClient().drizzle;
  if (update.plan.length === 0) {
    await db
      .update(sessions)
      .set({ codexPlanJson: null })
      .where(eq(sessions.id, sessionId));
    return;
  }
  const originEngine = engine ?? await readSessionPlanEngine(sessionId);
  await db
    .update(sessions)
    .set({ codexPlanJson: snapshotJson({
      turnId: update.turnId,
      plan: update.plan,
      state: lifecycle,
      ...(originEngine ? { engine: originEngine } : {}),
    }) })
    .where(eq(sessions.id, sessionId));
}

async function readSessionPlanEngine(sessionId: string): Promise<string | undefined> {
  const [row] = await getDbClient()
    .drizzle
    .select({ agentKind: sessions.agentKind })
    .from(sessions)
    .where(eq(sessions.id, sessionId))
    .limit(1);
  const kind = row?.agentKind;
  return kind === 'codex' || kind === 'pi' || kind === 'cc' || kind === 'acp' ? kind : undefined;
}

export interface CodexPlanTerminalData {
  cancelled?: unknown;
  plan?: unknown;
  raw?: { id?: unknown; status?: unknown };
}

export function parseCodexPlanTerminal(
  data: CodexPlanTerminalData | null | undefined,
): { turnId: string; plan: CodexPlanEntry[] | null; state: 'interrupted' | 'sealed' } | null {
  const turnId = typeof data?.raw?.id === 'string' && data.raw.id.length > 0 ? data.raw.id : null;
  if (!turnId) return null;
  const plan = data?.plan === undefined || data.plan === null
    ? null
    : normalizeCodexPlanEntries(data.plan);
  const planCompleted = plan !== null && plan.every((item) => item.status === 'completed');
  return {
    turnId,
    plan,
    state:
      data?.cancelled !== true && data?.raw?.status === 'completed' && planCompleted
        ? 'sealed'
        : 'interrupted',
  };
}

export async function writeCodexPlanTerminal(
  sessionId: string,
  terminal: { turnId: string; plan: CodexPlanEntry[] | null; state: 'interrupted' | 'sealed' },
  engine?: string,
): Promise<void> {
  const db = getDbClient().drizzle;
  if (terminal.plan?.length === 0) {
    await db
      .update(sessions)
      .set({ codexPlanJson: null })
      .where(and(eq(sessions.id, sessionId), samePlanTurn(terminal.turnId)));
    return;
  }
  const originEngine = engine ?? await readSessionPlanEngine(sessionId);
  if (terminal.plan === null) {
    await db
      .update(sessions)
      .set({ codexPlanJson: sql`json_set(${sessions.codexPlanJson}, '$.state', ${terminal.state})` })
      .where(and(eq(sessions.id, sessionId), samePlanTurn(terminal.turnId)));
    return;
  }
  await db
    .update(sessions)
    .set({
      codexPlanJson: snapshotJson({
        turnId: terminal.turnId,
        plan: terminal.plan,
        state: terminal.state,
        ...(originEngine ? { engine: originEngine } : {}),
      }),
    })
    .where(and(eq(sessions.id, sessionId), samePlanTurn(terminal.turnId)));
}

export async function markCodexPlanInterrupted(
  sessionId: string,
  turnId: string,
): Promise<void> {
  const db = getDbClient().drizzle;
  await db
    .update(sessions)
    .set({ codexPlanJson: sql`json_set(${sessions.codexPlanJson}, '$.state', 'interrupted')` })
    .where(and(eq(sessions.id, sessionId), samePlanTurn(turnId)));
}

export async function readCodexPlanState(
  sessionId: string,
): Promise<CodexPlanStateSnapshot | null> {
  const db = getDbClient().drizzle;
  const [row] = await db
    .select({ planJson: sessions.codexPlanJson, agentKind: sessions.agentKind })
    .from(sessions)
    .where(eq(sessions.id, sessionId))
    .limit(1);
  if (
    row?.agentKind !== 'codex' &&
    row?.agentKind !== 'pi' &&
    row?.agentKind !== 'cc' &&
    row?.agentKind !== 'acp'
  ) {
    return null;
  }
  if (typeof row.planJson !== 'string') {
    return null;
  }
  try {
    const snapshot = JSON.parse(row.planJson) as Partial<CodexPlanStateSnapshot>;
    const plan = normalizeCodexPlanEntries(snapshot.plan);
    if (
      typeof snapshot.turnId !== 'string' ||
      (snapshot.state !== 'active' && snapshot.state !== 'interrupted' && snapshot.state !== 'sealed')
    ) {
      return null;
    }
    return plan
      ? {
          turnId: snapshot.turnId,
          plan,
          state: snapshot.state,
          ...(typeof snapshot.engine === 'string' && snapshot.engine ? { engine: snapshot.engine } : {}),
          ...(snapshot.consumed ? { consumed: true } : {}),
        }
      : null;
  } catch {
    return null;
  }
}

export async function rebuildSessionPlanStateFromLedger(sessionId: string): Promise<void> {
  const db = getDbClient().drizzle;
  const current = await readCodexPlanState(sessionId);
  const [session] = await db
    .select({ clearedAt: sessions.clearedAt })
    .from(sessions)
    .where(eq(sessions.id, sessionId))
    .limit(1);
  if (!session) return;
  const clearedAt = typeof session.clearedAt === 'number' ? session.clearedAt : null;
  let cursor: { createdAt: number; rowid: number } | null = null;
  type PlanCandidateRow = {
    content: string;
    agentMeta: string | null;
    agentKind: string | null;
    createdAt: number;
    rowid: number;
  };
  for (;;) {
    const rows: PlanCandidateRow[] = await db
      .select({
        content: messages.content,
        agentMeta: messages.agentMeta,
        agentKind: messages.agentKind,
        createdAt: messages.createdAt,
        rowid: sql<number>`rowid`,
      })
      .from(messages)
      .where(
        and(
          eq(messages.sessionId, sessionId),
          eq(messages.role, 'tool_use'),
          isNull(messages.rewindAt),
          ...(clearedAt !== null ? [gt(messages.createdAt, clearedAt)] : []),
          sql`json_valid(${messages.content}) AND json_extract(${messages.content}, '$.toolName') IN ('TodoWrite','update_plan')`,
          ...(cursor
            ? [
                or(
                  lt(messages.createdAt, cursor.createdAt),
                  and(eq(messages.createdAt, cursor.createdAt), sql`rowid < ${cursor.rowid}`),
                ),
              ]
            : []),
        ),
      )
      .orderBy(desc(messages.createdAt), sql`rowid DESC`)
      .limit(200);
    if (rows.length === 0) break;
    for (const row of rows) {
    let data: CodexPlanUpdateData | undefined;
    let meta: SessionPlanUpdateMeta | null = null;
    try {
      const parsed = JSON.parse(row.content) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        data = parsed as CodexPlanUpdateData;
      }
      if (typeof row.agentMeta === 'string' && row.agentMeta.length > 0) {
        const parsedMeta = JSON.parse(row.agentMeta) as unknown;
        if (parsedMeta && typeof parsedMeta === 'object' && !Array.isArray(parsedMeta)) {
          const parentUuid = (parsedMeta as Record<string, unknown>).parentUuid;
          meta = { parentUuid };
        }
      }
    } catch {
      data = undefined;
    }
    const update = parseSessionPlanUpdate(data, meta);
    if (!update) continue;
    if (current?.turnId === update.turnId && current.state !== 'active') return;
    await writeCodexPlanUpdate(
      sessionId,
      update,
      await derivePlanLifecycle(db, sessionId, row, clearedAt, planFullyCompleted(update.plan)),
      current?.engine ?? row.agentKind ?? undefined,
    );
    return;
  }
    const last: PlanCandidateRow = rows[rows.length - 1]!;
    cursor = { createdAt: last.createdAt, rowid: last.rowid };
    if (rows.length < 200) break;
  }
  if (current) await writeCodexPlanUpdate(sessionId, { turnId: '', plan: [] });
}

function planFullyCompleted(plan: CodexPlanEntry[]): boolean {
  return plan.length > 0 && plan.every((entry) => entry.status === 'completed');
}

async function derivePlanLifecycle(
  db: ReturnType<typeof getDbClient>['drizzle'],
  sessionId: string,
  planRow: { createdAt: number; rowid: number },
  clearedAt: number | null,
  planCompleted: boolean,
): Promise<CodexPlanLifecycle> {
  const tailBase = sql`(${messages.createdAt}, rowid) > (${planRow.createdAt}, ${planRow.rowid}) AND ${messages.rewindAt} IS NULL AND ${messages.sessionId} = ${sessionId}`;
  const clearedClause =
    clearedAt !== null ? sql` AND ${messages.createdAt} > ${clearedAt}` : sql` AND 1 = 1`;
  const [tailRow] = await db
    .select({
      hasError: sql<number>`EXISTS (SELECT 1 FROM ${messages} WHERE ${tailBase}${clearedClause} AND ${messages.role} = 'error')`,
      hasAny: sql<number>`EXISTS (SELECT 1 FROM ${messages} WHERE ${tailBase}${clearedClause})`,
    })
    .from(sessions)
    .limit(1);
  if (!tailRow) return 'interrupted';
  if (Number(tailRow.hasError) === 1) return 'interrupted';
  if (Number(tailRow.hasAny) !== 1) return 'interrupted';
  return planCompleted ? 'sealed' : 'active';
}

export async function clearSealedCodexPlanState(
  sessionId: string,
  turnId: string,
): Promise<void> {
  const db = getDbClient().drizzle;
  const [snapshot] = await db
    .select({ planJson: sessions.codexPlanJson })
    .from(sessions)
    .where(eq(sessions.id, sessionId))
    .limit(1);
  if (typeof snapshot?.planJson !== 'string') return;
  let parsed: CodexPlanStateSnapshot;
  try {
    const candidate = JSON.parse(snapshot.planJson) as Partial<CodexPlanStateSnapshot>;
    if (
      candidate.turnId !== turnId ||
      candidate.state !== 'sealed' ||
      !Array.isArray(candidate.plan)
    ) {
      return;
    }
    parsed = { turnId: candidate.turnId, plan: candidate.plan as CodexPlanEntry[], state: 'sealed', consumed: true };
  } catch {
    return;
  }
  await db
    .update(sessions)
    .set({ codexPlanJson: snapshotJson(parsed) })
    .where(
      and(
        eq(sessions.id, sessionId),
        samePlanTurn(turnId),
        sql`json_extract(${sessions.codexPlanJson}, '$.state') = 'sealed'`,
        sql`json_extract(${sessions.codexPlanJson}, '$.consumed') IS NOT 1`,
      ),
    );
}

const PLAN_SNAPSHOT_ENGINES = new Set(['codex', 'pi', 'cc', 'acp']);

export function shouldPersistSessionPlanSnapshot(
  agentKind: 'cc' | 'codex' | 'pi' | 'acp' | null | undefined,
): boolean {
  return agentKind != null && PLAN_SNAPSHOT_ENGINES.has(agentKind);
}

const sessionsWithPlanSnapshot = new Set<string>();

export function markSessionHasPlanSnapshot(sessionId: string): void {
  sessionsWithPlanSnapshot.add(sessionId);
}

export function clearSessionHasPlanSnapshot(sessionId: string): void {
  sessionsWithPlanSnapshot.delete(sessionId);
}

export function sessionHasPlanSnapshot(sessionId: string): boolean {
  return sessionsWithPlanSnapshot.has(sessionId);
}

export async function warmPlanSnapshotSet(): Promise<void> {
  const db = getDbClient().drizzle;
  const rows = await db
    .select({ id: sessions.id })
    .from(sessions)
    .where(isNotNull(sessions.codexPlanJson));
  for (const row of rows) sessionsWithPlanSnapshot.add(row.id);
}

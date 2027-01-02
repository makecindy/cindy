import type Database from 'better-sqlite3';

interface HistoryRow {
  id: string;
  clientId: string;
  role: string;
  tool: string | null;
  meta: string | null;
  content: string | null;
  createdAt: number;
  rewindAt: number | null;
}

interface SubagentRoundWindow {
  startedAtInclusive: number;
  startedAtExclusive?: number;
}

interface MessageDeletePlan {
  target: { role: 'user' | 'assistant'; deletedClientIds: string[] };
  evidence: Map<string, string>;
  allowedTools: Set<string>;
  windowedTools?: Set<string>;
  windowedStartStrict?: boolean;
  roundWindow?: SubagentRoundWindow;
}

export function planMessageDelete(
  db: Database.Database,
  sessionId: string,
  clientId: string,
  hash: (tool: string) => string,
  triggerPrefix: string,
): MessageDeletePlan | null;
export function planMessageDelete(
  db: Database.Database,
  sessionId: string,
  clientIds: readonly string[],
  hash: (tool: string) => string,
  triggerPrefix: string,
): Map<string, string> | null;
export function planMessageDelete(
  db: Database.Database,
  sessionId: string,
  selection: string | readonly string[],
  hash: (tool: string) => string,
  triggerPrefix: string,
): MessageDeletePlan | Map<string, string> | null {
  const session = db.prepare('SELECT cleared_at AS clearedAt FROM sessions WHERE id = ? AND status <> ?')
    .get(sessionId, 'deleted') as { clearedAt: number | null } | undefined;
  if (!session) return null;
  const evidenceTargets = typeof selection === 'string' ? null : new Set(selection);
  const requested = typeof selection === 'string'
    ? db.prepare("SELECT role, created_at AS createdAt FROM messages WHERE session_id = ? AND client_id = ? AND role IN ('user','assistant') AND rewind_at IS NULL")
      .get(sessionId, selection) as { role: 'user' | 'assistant'; createdAt: number } | undefined
    : undefined;
  if (!evidenceTargets && (!requested || (session.clearedAt !== null && requested.createdAt <= session.clearedAt))) return null;

  const rows = db.prepare(`
    SELECT id, client_id AS clientId, role, tool_use_id AS tool, created_at AS createdAt,
           rewind_at AS rewindAt, CASE WHEN role IN ('user', 'message_tombstone') THEN agent_meta END AS meta,
           CASE WHEN role = 'user' THEN content END AS content
    FROM messages WHERE session_id = ?
    AND role IN ('user','assistant','tool_use','tool_result','ask_user','plan_review','thinking','error','message_tombstone')
    ORDER BY created_at, rowid`);
  const parentRounds = new Map<string, string | null>();
  const roundStarts = new Map<string, number>();
  const roundEnds = new Map<string, number>();
  const strictRoundStarts = new Set<string>();
  const allowedTools = new Set<string>();
  const windowedTools = new Set<string>();
  const evidence = new Map<string, string>();
  let historyComplete = true;
  let roundComplete = true;
  let maxPriorCreatedAt: number | null = null;
  let round: string | null = null;
  let visibleRound: string | null = null;
  let current: HistoryRow[] = [];
  let selected: HistoryRow[] | undefined;
  let selectedRound: string | null = null;
  let selectedComplete = false;
  let selectedHead = false;
  let unknownBoundary = false;
  const parse = (raw: string | null): unknown => {
    try { return JSON.parse(raw ?? 'null'); } catch { return raw; }
  };
  const addParent = (digest: string, anchor: string | null) => {
    parentRounds.set(digest, parentRounds.has(digest) && parentRounds.get(digest) !== anchor ? null : anchor);
  };
  const recordEvidence = (row: HistoryRow, head: boolean, anchor: string | null, tool: string | null) => {
    evidence.set(row.id, JSON.stringify({ deleteEvidence: 1, messageId: row.id, head, round: anchor, tool }));
  };
  for (const row of rows.iterate(sessionId) as Iterable<HistoryRow>) {
    const priorMaxCreatedAt = maxPriorCreatedAt;
    maxPriorCreatedAt = maxPriorCreatedAt === null ? row.createdAt : Math.max(maxPriorCreatedAt, row.createdAt);
    const visible = session.clearedAt === null || row.createdAt > session.clearedAt;
    const meta = parse(row.meta) as Record<string, unknown> | null;
    if (row.role === 'message_tombstone') {
      const valid = meta?.deleteEvidence === 1 && meta.messageId === row.id && typeof meta.head === 'boolean'
        && (meta.round === null || typeof meta.round === 'string')
        && (!meta.head || meta.round === row.id)
        && (meta.tool === null || (typeof meta.tool === 'string' && /^[a-f0-9]{64}$/.test(meta.tool)));
      if (!valid) {
        historyComplete = false;
        roundComplete = false;
        round = null;
        if (visible) {
          if (selected === current) unknownBoundary = true;
          current = [];
          visibleRound = null;
        }
      } else {
        if (requested && typeof meta.tool === 'string') addParent(meta.tool, meta.round as string | null);
        if (meta.head) {
          round = row.id;
          roundComplete = true;
          if (!historyComplete && priorMaxCreatedAt === row.createdAt) {
            strictRoundStarts.add(round);
          }
          if (visible) {
            if (visibleRound !== null && visibleRound !== round) roundEnds.set(visibleRound, row.createdAt);
            visibleRound = round;
            roundStarts.set(round, row.createdAt);
            current = [];
          }
        }
      }
      continue;
    }
    const value = parse(row.content);
    const text = typeof value === 'string' ? value : (value as { text?: unknown } | null)?.text;
    const head = row.role === 'user' && meta?.autoResume !== true && !(typeof text === 'string' && text.startsWith(triggerPrefix));
    if (head) {
      round = row.rewindAt === null ? row.id : null;
      roundComplete = true;
      if (!historyComplete && round !== null && priorMaxCreatedAt === row.createdAt) {
        strictRoundStarts.add(round);
      }
      if (visible) {
        if (row.rewindAt !== null && selected === current) unknownBoundary = true;
        if (round !== null && visibleRound !== null && visibleRound !== round) roundEnds.set(visibleRound, row.createdAt);
        visibleRound = round;
        if (round !== null) roundStarts.set(round, row.createdAt);
        current = [];
      }
    }
    if (requested && row.tool) addParent(hash(row.tool), round);
    if (!visible || row.rewindAt !== null) continue;
    if (evidenceTargets) {
      if (evidenceTargets.delete(row.clientId)) {
        recordEvidence(row, head, visibleRound, row.tool ? hash(row.tool) : null);
        if (evidenceTargets.size === 0) break;
      }
      continue;
    }
    if (!head && requested?.role === 'assistant') current.push(row);
    if (requested && row.clientId === selection) {
      selected = requested.role === 'user' ? [row] : current;
      selectedRound = visibleRound;
      selectedComplete = roundComplete;
      selectedHead = head;
    }
  }
  if (evidenceTargets) return evidence;
  if (!requested || !selected || (requested.role === 'assistant' && (!selectedRound || unknownBoundary)))
    throw Object.assign(new Error('Cannot establish deletion round'), { code: 'PRECONDITION_FAILED' });
  const targetRoundProven = selectedRound !== null && selectedComplete;
  let roundWindow: SubagentRoundWindow | undefined;
  if (requested.role === 'assistant' && targetRoundProven && selectedRound !== null) {
    const startedAtInclusive = roundStarts.get(selectedRound);
    if (startedAtInclusive !== undefined) {
      const startedAtExclusive = roundEnds.get(selectedRound);
      roundWindow = startedAtExclusive === undefined
        ? { startedAtInclusive }
        : { startedAtInclusive, startedAtExclusive };
    }
  }
  for (const row of selected) {
    const tool = row.tool && hash(row.tool);
    if (tool && targetRoundProven && parentRounds.get(tool) === selectedRound) {
      if (historyComplete) allowedTools.add(row.tool!);
      else if (roundWindow) windowedTools.add(row.tool!);
    }
    recordEvidence(row, selectedHead, selectedRound, tool);
  }
  const windowedStartStrict = windowedTools.size > 0 && selectedRound !== null && strictRoundStarts.has(selectedRound);
  return {
    target: { role: requested.role, deletedClientIds: selected.map(row => row.clientId) },
    evidence,
    allowedTools,
    ...(windowedTools.size > 0 ? { windowedTools } : {}),
    ...(windowedStartStrict ? { windowedStartStrict: true } : {}),
    ...(roundWindow ? { roundWindow } : {}),
  };
}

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

export function planMessageDelete(
  db: Database.Database,
  sessionId: string,
  clientId: string,
  hash: (tool: string) => string,
  triggerPrefix: string,
) {
  const session = db.prepare('SELECT cleared_at AS clearedAt FROM sessions WHERE id = ? AND status <> ?')
    .get(sessionId, 'deleted') as { clearedAt: number | null } | undefined;
  const requested = db.prepare('SELECT role, created_at AS createdAt FROM messages WHERE session_id = ? AND client_id = ? AND rewind_at IS NULL')
    .get(sessionId, clientId) as { role: string; createdAt: number } | undefined;
  if (!session || !requested || !['user', 'assistant'].includes(requested.role)
    || (session.clearedAt !== null && requested.createdAt <= session.clearedAt)) return null;

  const rows = db.prepare(`
    SELECT id, client_id AS clientId, role, tool_use_id AS tool, created_at AS createdAt,
           rewind_at AS rewindAt, CASE WHEN role IN ('user', 'message_tombstone') THEN agent_meta END AS meta,
           CASE WHEN role = 'user' THEN content END AS content
    FROM messages WHERE session_id = ?
    AND role IN ('user','assistant','tool_use','tool_result','ask_user','plan_review','thinking','error','message_tombstone')
    ORDER BY created_at, rowid`);
  const parentRounds = new Map<string, string | null>();
  const allowedTools = new Set<string>();
  let completeParentHistory = true;
  let round: string | null = null;
  let visibleRound: string | null = null;
  let current: HistoryRow[] = [];
  let selected: HistoryRow[] | undefined;
  let selectedRound: string | null = null;
  let selectedHead = false;
  let unknownBoundary = false;
  const parse = (raw: string | null): unknown => {
    try { return JSON.parse(raw ?? 'null'); } catch { return raw; }
  };
  const addParent = (digest: string, anchor: string | null) => {
    parentRounds.set(digest, parentRounds.has(digest) && parentRounds.get(digest) !== anchor ? null : anchor);
  };
  for (const row of rows.iterate(sessionId) as Iterable<HistoryRow>) {
    const visible = session.clearedAt === null || row.createdAt > session.clearedAt;
    const meta = parse(row.meta) as Record<string, unknown> | null;
    if (row.role === 'message_tombstone') {
      const valid = meta?.deleteEvidence === 1 && meta.messageId === row.id && typeof meta.head === 'boolean'
        && (meta.round === null || typeof meta.round === 'string')
        && (!meta.head || meta.round === row.id)
        && (meta.tool === null || (typeof meta.tool === 'string' && /^[a-f0-9]{64}$/.test(meta.tool)));
      if (!valid) {
        completeParentHistory = false;
        round = null;
        if (visible) {
          if (selected === current) unknownBoundary = true;
          current = [];
          visibleRound = null;
        }
      } else {
        if (typeof meta.tool === 'string') addParent(meta.tool, meta.round as string | null);
        if (meta.head) {
          round = row.id;
          if (visible) { visibleRound = round; current = []; }
        }
      }
      continue;
    }
    const value = parse(row.content);
    const text = typeof value === 'string' ? value : (value as { text?: unknown } | null)?.text;
    const head = row.role === 'user' && meta?.autoResume !== true && !(typeof text === 'string' && text.startsWith(triggerPrefix));
    if (head) {
      round = row.rewindAt === null ? row.id : null;
      if (visible) {
        if (row.rewindAt !== null && selected === current) unknownBoundary = true;
        visibleRound = round;
        current = [];
      }
    }
    if (row.tool) addParent(hash(row.tool), round);
    if (!visible || row.rewindAt !== null) continue;
    if (!head && requested.role === 'assistant') current.push(row);
    if (row.clientId === clientId) {
      selected = requested.role === 'user' ? [row] : current;
      selectedRound = visibleRound;
      selectedHead = head;
    }
  }
  if (!selected || (requested.role === 'assistant' && (!selectedRound || unknownBoundary)))
    throw Object.assign(new Error('Cannot establish deletion round'), { code: 'PRECONDITION_FAILED' });
  const evidence = new Map<string, string>();
  for (const row of selected) {
    const tool = row.tool && hash(row.tool);
    if (tool && completeParentHistory && selectedRound && parentRounds.get(tool) === selectedRound)
      allowedTools.add(row.tool!);
    evidence.set(row.id, JSON.stringify({ deleteEvidence: 1, messageId: row.id, head: selectedHead, round: selectedRound, tool }));
  }
  return { target: { role: requested.role as 'user' | 'assistant', deletedClientIds: selected.map(row => row.clientId) }, evidence, allowedTools };
}

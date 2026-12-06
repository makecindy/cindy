/**
 * Companion-launched collaboration context handoff:
 * When the user starts an independent collaboration task from a companion's chat,
 * both the Lead companion and the first Worker need the recent conversation from
 * the origin chat so neither side starts blind.
 */

export interface CompanionContextHistoryItem {
  role: string;
  content: unknown;
  createdAt?: number;
}

const MAX_RECENT_TURNS = 10;
const MAX_TURN_CHARS = 700;
const MAX_TOTAL_EXCERPT_CHARS = 4500;
const MAX_SOURCE_LINK_ENTRIES = 200;

const collabLeadSourceSessions = new Map<string, { sessionId: string; untilMs: number }>();

/** `untilMs` is when the user launched the collaboration: later messages in the source chat stay out. */
export function rememberCollabLeadSourceSession(leadSessionId: string, sourceSessionId: string, untilMs: number): void {
  const lead = leadSessionId.trim();
  const source = sourceSessionId.trim();
  if (!lead || !source || lead === source) return;
  if (collabLeadSourceSessions.has(lead)) {
    collabLeadSourceSessions.delete(lead);
  }
  collabLeadSourceSessions.set(lead, { sessionId: source, untilMs });
  while (collabLeadSourceSessions.size > MAX_SOURCE_LINK_ENTRIES) {
    const oldest = collabLeadSourceSessions.keys().next().value;
    if (!oldest) break;
    collabLeadSourceSessions.delete(oldest);
  }
}

/**
 * What a Worker reads as Lead history before the Lead has any: the source chat as the user shared
 * it at launch, the most recent turns only, in the order the Worker asked for.
 */
export async function readCollabLeadSourceExcerpt<T>(
  leadSessionId: string,
  limit: number | undefined,
  order: 'asc' | 'desc' | undefined,
  readNewestFirst: (query: { sessionId: string; toMs: number; limit: number }) => Promise<T[]>,
): Promise<T[] | undefined> {
  const source = collabLeadSourceSessions.get(leadSessionId);
  if (!source) return undefined;
  const items = await readNewestFirst({ sessionId: source.sessionId, toMs: source.untilMs, limit: Math.min(limit ?? 8, 12) });
  return order === 'asc' ? [...items].reverse() : items;
}

export function forgetCollabLeadSourceSession(leadSessionId: string): void {
  collabLeadSourceSessions.delete(leadSessionId);
}

function extractContentText(raw: unknown): string {
  if (typeof raw === 'string') return raw;
  if (Array.isArray(raw)) {
    const parts: string[] = [];
    for (const block of raw) {
      if (typeof block === 'string') {
        if (block.trim()) parts.push(block.trim());
      } else if (block && typeof block === 'object') {
        const record = block as Record<string, unknown>;
        if (typeof record.text === 'string' && record.text.trim()) {
          parts.push(record.text.trim());
        } else if (typeof record.content === 'string' && record.content.trim()) {
          parts.push(record.content.trim());
        }
      }
    }
    return parts.join('\n');
  }
  if (raw && typeof raw === 'object') {
    const record = raw as Record<string, unknown>;
    if (typeof record.text === 'string') return record.text;
    if (typeof record.content === 'string') return record.content;
  }
  return '';
}

function normalizeMessageText(raw: unknown): string {
  const trimmed = extractContentText(raw).trim();
  if (!trimmed) return '';
  const collapsed = trimmed
    .replace(/\r\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  if (collapsed.length <= MAX_TURN_CHARS) return collapsed;
  return `${collapsed.slice(0, MAX_TURN_CHARS - 1).trimEnd()}…`;
}

/**
 * Formats recent `user` / `assistant` messages (either chronological or newest-first)
 * into a bounded chronological transcript excerpt for handoff.
 */
export function formatCompanionSourceExcerpt(
  items: readonly CompanionContextHistoryItem[],
  companionName: string,
  options?: { inputOrder?: 'asc' | 'desc' },
): string | null {
  const ordered = options?.inputOrder === 'desc' ? [...items].reverse() : [...items];
  const speakerBot = companionName.trim() || 'Companion';
  const lines: string[] = [];

  for (const item of ordered) {
    if (item.role !== 'user' && item.role !== 'assistant') continue;
    const text = normalizeMessageText(item.content);
    if (!text) continue;
    const speaker = item.role === 'assistant' ? speakerBot : 'User';
    lines.push(`${speaker}: ${text}`);
  }

  const recentLines = lines.slice(-MAX_RECENT_TURNS);
  if (recentLines.length === 0) return null;

  // Keep the most recent turns if total length exceeds the budget
  const kept: string[] = [];
  let total = 0;
  for (let i = recentLines.length - 1; i >= 0; i -= 1) {
    const line = recentLines[i];
    const nextTotal = total + line.length + (kept.length > 0 ? 1 : 0);
    if (kept.length > 0 && nextTotal > MAX_TOTAL_EXCERPT_CHARS) break;
    kept.push(line);
    total = nextTotal;
  }
  kept.reverse();
  return kept.join('\n');
}

export function buildCompanionLeadHandoff(params: {
  companionName: string;
  sourceSessionId: string;
  excerpt: string;
  initialGoal?: string;
  workerLabel?: string;
}): string {
  const name = params.companionName.trim() || 'Companion';
  const goal = params.initialGoal?.trim();
  const worker = params.workerLabel?.trim();
  return [
    '[Companion Collaboration Origin Context]',
    `This collaboration task was started directly from your chat with the user as ${name} (origin session id: ${JSON.stringify(params.sourceSessionId)}).`,
    ...(worker
      ? [`Initial teammate invited to collaborate: ${worker}.`]
      : []),
    ...(goal
      ? [`Initial collaboration request from the user: ${goal}`]
      : []),
    '',
    'Recent conversation from your chat immediately before starting this collaboration:',
    params.excerpt,
    '',
    'Use this context naturally when coordinating with teammates or replying to the user.',
  ].join('\n');
}

export function buildCompanionWorkerSourceContext(params: {
  companionName: string;
  sourceSessionId: string;
  excerpt: string;
}): string {
  const name = params.companionName.trim() || 'Companion';
  return [
    `Origin conversation (recent messages from ${name}'s chat before starting this collaboration; origin session id: ${JSON.stringify(params.sourceSessionId)}):`,
    params.excerpt,
  ].join('\n');
}

/**
 * Formats the clickable entry message posted into a participating companion's canonical chat
 * when it starts (Lead) or is invited to (Worker) a collaboration task.
 * Uses Cindy's native `[title](cindy://session/<id>)` deep-link chip syntax.
 */
export function formatCompanionCollabEntryMessage(params: {
  role: 'lead' | 'worker';
  title?: string | null;
  targetSessionId: string;
  locale?: string | null;
}): string {
  const locale = (params.locale ?? '').toLowerCase();
  const isTraditionalZh =
    locale.startsWith('zh-tw')
    || locale.startsWith('zh-hk')
    || locale.startsWith('zh-mo')
    || locale.includes('hant');
  const isZh = locale.startsWith('zh');
  const fallbackTitle = isTraditionalZh
    ? '協同任務'
    : isZh
      ? '协同任务'
      : 'Collaboration task';
  const cleanedTitle = (params.title ?? '')
    .replace(/\s+/g, ' ')
    .replace(/[[\]]/g, '')
    .trim()
    .slice(0, 80);
  const safeTitle = cleanedTitle || fallbackTitle;
  const link = `[${safeTitle}](cindy://session/${params.targetSessionId})`;

  if (isTraditionalZh) {
    return params.role === 'lead'
      ? `我發起了一個協同任務：${link}`
      : `我被邀請參與了一個協同任務：${link}`;
  }
  if (isZh) {
    return params.role === 'lead'
      ? `我发起了一个协同任务：${link}`
      : `我被邀请参与了一个协同任务：${link}`;
  }
  return params.role === 'lead'
    ? `I started a collaboration task: ${link}`
    : `I was invited to a collaboration task: ${link}`;
}

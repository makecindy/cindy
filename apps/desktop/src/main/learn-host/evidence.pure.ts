export const EVIDENCE_PER_HIT_CHAR_CAP = 2000;
export const EVIDENCE_TOTAL_CHAR_BUDGET = 16000;
export const EVIDENCE_HIT_LIMIT = 8;
export const EVIDENCE_CONTEXT_RADIUS = 2;

export const CONVERSATION_MESSAGE_LIMIT = 120;
export const CONVERSATION_PER_MSG_CHAR_CAP = 1500;
export const CONVERSATION_TOTAL_CHAR_BUDGET = 24000;

export interface ConversationItem {
  role: string;
  text: string;
}

export function isBareLearnInvocationText(text: string): boolean {
  return /^\/(?:skill:)?learn\s*$/i.test(text.trim());
}

export function formatConversationBlock(items: ConversationItem[]): string {
  if (items.length === 0) return '';
  const clipped = items.map((m) => ({
    role: m.role,
    text:
      m.text.length > CONVERSATION_PER_MSG_CHAR_CAP
        ? `${m.text.slice(0, CONVERSATION_PER_MSG_CHAR_CAP)}\n[...truncated]`
        : m.text,
  }));
  const kept: typeof clipped = [];
  let used = 0;
  let dropped = 0;
  for (let i = clipped.length - 1; i >= 0; i -= 1) {
    const line = `${clipped[i].role === 'user' ? 'User' : 'Assistant'}: ${clipped[i].text}`;
    if (used + line.length > CONVERSATION_TOTAL_CHAR_BUDGET) {
      dropped = i + 1;
      break;
    }
    kept.unshift(clipped[i]);
    used += line.length;
  }
  const lines = kept.map((m) => `${m.role === 'user' ? 'User' : 'Assistant'}: ${m.text}`);
  const head = dropped > 0 ? `(${dropped} earlier message(s) omitted due to size budget.)\n` : '';
  return `${head}${lines.join('\n\n')}`;
}

export interface EvidenceItem {
  sessionId: string;
  createdAt: number;
  text: string;
}

export interface TruncateResult {
  items: EvidenceItem[];
  droppedCount: number;
}

export function truncateEvidence(
  items: EvidenceItem[],
  caps: { perHitCharCap?: number; totalCharBudget?: number } = {},
): TruncateResult {
  const perHit = caps.perHitCharCap ?? EVIDENCE_PER_HIT_CHAR_CAP;
  const total = caps.totalCharBudget ?? EVIDENCE_TOTAL_CHAR_BUDGET;

  const out: EvidenceItem[] = [];
  let used = 0;
  let droppedCount = 0;
  for (const item of items) {
    const clipped = item.text.length > perHit ? `${item.text.slice(0, perHit)}\n[...truncated]` : item.text;
    if (used + clipped.length > total) {
      droppedCount += 1;
      continue;
    }
    out.push({ ...item, text: clipped });
    used += clipped.length;
  }
  return { items: out, droppedCount };
}

export function extractKeywords(name: string, description: string, max = 12): string {
  const words: string[] = [];
  const seen = new Set<string>();
  const push = (w: string): void => {
    const t = w.trim();
    if (t.length < 2 || seen.has(t.toLowerCase())) return;
    seen.add(t.toLowerCase());
    words.push(t);
  };
  for (const part of name.split(/[-_.]+/)) push(part);
  for (const m of description.matchAll(/[A-Za-z][A-Za-z0-9]{2,}|[一-鿿]{2,}/g)) {
    push(m[0]);
    if (words.length >= max) break;
  }
  return words.slice(0, max).join(' ');
}

export function formatEvidenceBlock(result: TruncateResult): string {
  if (result.items.length === 0) return '';
  const sections = result.items.map((item, i) => {
    const date = new Date(item.createdAt).toISOString().slice(0, 10);
    return `--- Evidence ${i + 1} (from a local session on ${date}) ---\n${item.text}`;
  });
  const dropped =
    result.droppedCount > 0
      ? `\n(${result.droppedCount} more matching excerpt(s) omitted due to size budget.)`
      : '';
  return `${sections.join('\n\n')}${dropped}`;
}

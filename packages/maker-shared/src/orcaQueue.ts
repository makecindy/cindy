export const ORCA_QUEUE_PREVIEW_MAX_LENGTH = 120;

export const ORCA_QUEUE_NOTE_MAX_ENTRIES = 5;

export function orcaQueuePreview(
  text: string,
  maxLength: number = ORCA_QUEUE_PREVIEW_MAX_LENGTH,
): string {
  const line = text.replace(/\s+/g, ' ').trim();
  if (line.length <= maxLength) return line;
  let cut = line.slice(0, Math.max(0, maxLength - 1));
  if (/[\uD800-\uDBFF]$/.test(cut)) cut = cut.slice(0, -1);
  return `${cut.trimEnd()}…`;
}

const FULL_WIDTH_BRACKETS: Record<string, string> = { '[': '［', ']': '］', '(': '（', ')': '）' };

function queueNoteText(text: string, maxLength?: number): string {
  return orcaQueuePreview(text, maxLength).replace(/[[\]()]/g, (ch) => FULL_WIDTH_BRACKETS[ch] ?? ch);
}

export interface OrcaQueueNoteEntry {
  queuedMessageId: string;
  sameSender: boolean;
  senderLabel: string;
  content: string;
}

export function buildOrcaQueueNote(entries: readonly OrcaQueueNoteEntry[]): string | null {
  if (entries.length === 0) return null;
  const sameSenderCount = entries.filter((entry) => entry.sameSender).length;
  const total = entries.length;
  const header =
    `${total} more collaboration ${total === 1 ? 'message is' : 'messages are'} queued behind this one` +
    (sameSenderCount > 0 ? ` (${sameSenderCount} from the same sender)` : '') +
    ':';
  const lines = entries.slice(0, ORCA_QUEUE_NOTE_MAX_ENTRIES).map((entry) => {
    const sender = entry.sameSender
      ? 'same sender'
      : `"${queueNoteText(entry.senderLabel, 40).replace(/"/g, '') || 'unknown'}"`;
    return `- queued_message_id: ${entry.queuedMessageId} | from: ${sender} | starts: ${queueNoteText(entry.content)}`;
  });
  const hidden = total - lines.length;
  if (hidden > 0) lines.push(`- …and ${hidden} more`);
  return `(Queue note: ${header}\n${lines.join('\n')})`;
}

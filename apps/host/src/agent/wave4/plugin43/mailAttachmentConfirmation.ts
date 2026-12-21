import { parseMailAttachmentItems, readMailCard, type MailAttachmentItem } from '@cindy/maker-shared/ghost-card-form';

const MAX_UNCONFIRMED_ATTACHMENTS = 512;

export interface MailAttachmentConfirmation {
  observe(html: string): boolean;
  unconfirmed(): void;
}

export class MailAttachmentConfirmations {
  private readonly unresolved = new Map<string, { group: string; count: number }>();

  begin(
    html: string, callId: string, values: Record<string, string>,
    { filename, bytes, contentId }: { filename: string; bytes: number; contentId?: string },
  ): MailAttachmentConfirmation | undefined {
    const mail = readMailCard(html);
    const field = mail?.fields.find(f => f.kind === 'mail-attachments');
    if (!mail || !field) return;
    const before = parseMailAttachmentItems(field.value);
    const sent = parseMailAttachmentItems(values[field.name]);
    if (!before || !sent) return;
    const group = JSON.stringify([callId, mail.key, filename, contentId]);
    const key = group + ':' + bytes;
    const matches = (item: MailAttachmentItem) => item.filename === filename &&
      (item.bytes === undefined || item.bytes === bytes) && item.contentId?.replace(/^<|>$/g, '') === contentId;
    const existing = new Set([...before, ...sent].map(item => item.key));
    const count = Math.max(before.filter(matches).length, sent.filter(matches).length, this.unresolved.get(key)?.count ?? 0);
    let settled = false;
    return {
      observe: nextHtml => {
        const next = readMailCard(nextHtml);
        if (!next || next.key !== mail.key || next.draftId !== mail.draftId || next.accountId !== mail.accountId || next.supersededBy) return false;
        if (next.state === 'error') settled = true;
        if (!['draft', 'syncing'].includes(next.state)) return false;
        const updated = next.fields.find(f => f.kind === 'mail-attachments' && f.name === field.name);
        const added = updated && parseMailAttachmentItems(updated.value)?.filter(matches);
        if (!added || added.length <= count || !added.some(item => !existing.has(item.key))) return false;
        if (added.some(item => item.bytes === undefined && !existing.has(item.key)) &&
            [...this.unresolved].some(([other, entry]) => other !== key && entry.group === group)) return false;
        settled = true;
        this.unresolved.delete(key);
        return true;
      },
      unconfirmed: () => {
        if (settled) return;
        this.unresolved.delete(key);
        this.unresolved.set(key, { group, count: count + 1 });
        if (this.unresolved.size > MAX_UNCONFIRMED_ATTACHMENTS) {
          const oldest = this.unresolved.keys().next().value;
          if (oldest !== undefined) this.unresolved.delete(oldest);
        }
      },
    };
  }
}

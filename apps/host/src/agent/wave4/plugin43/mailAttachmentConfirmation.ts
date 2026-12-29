import { parseMailAttachmentItems, readMailCard, type MailAttachmentItem } from '@cindy/maker-shared/ghost-card-form';

const MAX_UNCONFIRMED_ATTACHMENTS = 512;

export interface MailAttachmentConfirmationMeta {
  clickId: string;
  ghostId: string;
  sessionId: string | null;
  verify(): boolean;
}

export interface MailAttachmentConfirmation {
  readonly key: string;
  readonly group: string;
  observe(html: string): boolean;
  unconfirmed(): void;
  discard(): void;
}

interface UnresolvedAttachment {
  callId: string;
  mailKey: string;
  draftId: string;
  accountId: string;
  fieldName: string;
  filename: string;
  bytes: number;
  contentId?: string;
  group: string;
  baseCount: number;
  pending: number;
  knownKeys: Set<string>;
  clicks: Set<string>;
  meta?: MailAttachmentConfirmationMeta;
}

function matchesAttachment(
  spec: { filename: string; bytes: number; contentId?: string },
  item: MailAttachmentItem,
): boolean {
  return item.filename === spec.filename &&
    (item.bytes === undefined || item.bytes === spec.bytes) &&
    item.contentId?.replace(/^<|>$/g, '') === spec.contentId;
}

export class MailAttachmentConfirmations {
  private readonly unresolved = new Map<string, UnresolvedAttachment>();

  hasUnresolved(callId: string, ghostId?: string): boolean {
    for (const entry of this.unresolved.values()) {
      if (entry.callId === callId && entry.pending > 0 && (ghostId === undefined || !entry.meta || entry.meta.ghostId === ghostId)) return true;
    }
    return false;
  }

  private hasAmbiguousOtherBytes(key: string, group: string): boolean {
    for (const [other, entry] of this.unresolved) {
      if (other !== key && entry.group === group && entry.pending > 0) return true;
    }
    return false;
  }

  private consumeObserved(key: string, observedKeys: Set<string>, observedUnresolved: number): void {
    if (observedUnresolved <= 0) return;
    const entry = this.unresolved.get(key);
    if (!entry) return;
    for (const itemKey of observedKeys) entry.knownKeys.add(itemKey);
    entry.baseCount += observedUnresolved;
    entry.pending -= observedUnresolved;
    if (entry.pending <= 0) this.unresolved.delete(key);
  }

  private clearDraftUnresolved(callId: string, mailKey: string, draftId: string, accountId: string): void {
    for (const [entryKey, entry] of [...this.unresolved]) {
      if (entry.callId === callId && entry.mailKey === mailKey &&
          entry.draftId === draftId && entry.accountId === accountId) {
        this.unresolved.delete(entryKey);
      }
    }
  }

  observeIdle(
    callId: string,
    nextHtml: string,
    allow?: (meta: MailAttachmentConfirmationMeta | undefined) => boolean,
    active?: { key: string; group: string; clearExcludedOnTerminal?: boolean },
  ): void {
    const next = readMailCard(nextHtml);
    for (const [key, entry] of [...this.unresolved]) {
      if (entry.callId !== callId) continue;
      if (allow && !allow(entry.meta)) continue;
      const terminal = !next || next.key !== entry.mailKey || next.draftId !== entry.draftId ||
        next.accountId !== entry.accountId || Boolean(next.supersededBy) ||
        next.state === 'error' || next.state === 'sent' || next.state === 'deleted';
      if (active && key === active.key) {
        if (terminal && active.clearExcludedOnTerminal) this.unresolved.delete(key);
        continue;
      }
      if (terminal) {
        this.unresolved.delete(key);
        continue;
      }
      if (!['draft', 'syncing'].includes(next.state)) continue;
      const updated = next.fields.find(f => f.kind === 'mail-attachments' && f.name === entry.fieldName);
      const added = updated && parseMailAttachmentItems(updated.value)?.filter(item => matchesAttachment(entry, item));
      if (!added) continue;
      if (added.length < entry.baseCount) entry.baseCount = added.length;
      if (!added.length) continue;
      const fresh = added.filter(item => !entry.knownKeys.has(item.key));
      const surplus = Math.max(0, added.length - entry.baseCount);
      if (!fresh.length || surplus <= 0) continue;
      if (fresh.some(item => item.bytes === undefined) &&
          (this.hasAmbiguousOtherBytes(key, entry.group) || active?.group === entry.group)) continue;
      const consumed = Math.min(fresh.length, surplus, entry.pending);
      for (let i = 0; i < consumed; i++) entry.knownKeys.add(fresh[i]!.key);
      entry.baseCount += consumed;
      entry.pending -= consumed;
      if (entry.pending <= 0) this.unresolved.delete(key);
    }
  }

  rejectClick(clickId: string, callId?: string, allow?: (meta: MailAttachmentConfirmationMeta | undefined) => boolean): boolean {
    for (const [key, entry] of [...this.unresolved]) {
      if (!entry.clicks.has(clickId)) continue;
      if (callId !== undefined && entry.callId !== callId) continue;
      if (allow && !allow(entry.meta)) return false;
      entry.clicks.delete(clickId);
      entry.pending -= 1;
      if (entry.pending <= 0) this.unresolved.delete(key);
      return true;
    }
    return false;
  }

  begin(
    html: string, callId: string, values: Record<string, string>,
    spec: { filename: string; bytes: number; contentId?: string },
    meta?: MailAttachmentConfirmationMeta,
  ): MailAttachmentConfirmation | undefined {
    const mail = readMailCard(html);
    const field = mail?.fields.find(f => f.kind === 'mail-attachments');
    if (!mail || !field) return;
    const before = parseMailAttachmentItems(field.value);
    const sent = parseMailAttachmentItems(values[field.name]);
    if (!before || !sent) return;
    this.observeIdle(callId, html, entryMeta =>
      !entryMeta || !meta || (entryMeta.ghostId === meta.ghostId && entryMeta.sessionId === meta.sessionId && entryMeta.verify()));
    const { filename, bytes, contentId } = spec;
    const group = JSON.stringify([callId, mail.key, filename, contentId]);
    const key = group + ':' + bytes;
    const matches = (item: MailAttachmentItem) => matchesAttachment(spec, item);
    const existing = new Set([...before, ...sent].map(item => item.key));
    let baseCount = Math.max(before.filter(matches).length, sent.filter(matches).length);
    const observedKeys = new Set<string>();
    let observedUnresolved = 0;
    let settled = false;
    return {
      key,
      group,
      observe: nextHtml => {
        const next = readMailCard(nextHtml);
        if (!next || next.key !== mail.key || next.draftId !== mail.draftId || next.accountId !== mail.accountId || next.supersededBy) {
          settled = true;
          this.clearDraftUnresolved(callId, mail.key, mail.draftId, mail.accountId);
          return false;
        }
        if (next.state === 'error' || next.state === 'sent' || next.state === 'deleted') {
          settled = true;
          this.clearDraftUnresolved(callId, mail.key, mail.draftId, mail.accountId);
          return false;
        }
        if (!['draft', 'syncing'].includes(next.state)) return false;
        const updated = next.fields.find(f => f.kind === 'mail-attachments' && f.name === field.name);
        const added = updated && parseMailAttachmentItems(updated.value)?.filter(matches);
        if (!added) return false;
        const entry = this.unresolved.get(key);
        const remainingPending = Math.max(0, (entry?.pending ?? 0) - observedUnresolved);
        const requiredCount = baseCount + remainingPending;
        const fresh = added.filter(item => !existing.has(item.key));
        if (added.length > requiredCount && fresh.length > 0) {
          if (fresh.some(item => item.bytes === undefined) && this.hasAmbiguousOtherBytes(key, group)) return false;
          settled = true;
          this.unresolved.delete(key);
          return true;
        }
        if (entry && remainingPending > 0 && fresh.length > 0) {
          const unresolvedFresh = fresh.filter(item => !entry.knownKeys.has(item.key) && !observedKeys.has(item.key));
          const surplus = Math.max(0, added.length - baseCount);
          if (unresolvedFresh.length > 0 && surplus > 0 &&
              !(unresolvedFresh.some(item => item.bytes === undefined) && this.hasAmbiguousOtherBytes(key, group))) {
            const consumed = Math.min(unresolvedFresh.length, surplus, remainingPending);
            for (let i = 0; i < consumed; i++) {
              const itemKey = unresolvedFresh[i]!.key;
              observedKeys.add(itemKey);
              existing.add(itemKey);
            }
            observedUnresolved += consumed;
            baseCount += consumed;
          }
        }
        return false;
      },
      discard: () => {
        settled = true;
        this.consumeObserved(key, observedKeys, observedUnresolved);
        observedUnresolved = 0;
      },
      unconfirmed: () => {
        if (settled) {
          this.consumeObserved(key, observedKeys, observedUnresolved);
          observedUnresolved = 0;
          return;
        }
        settled = true;
        const prior = this.unresolved.get(key);
        const knownKeys = new Set(prior?.knownKeys ?? []);
        for (const itemKey of existing) knownKeys.add(itemKey);
        for (const itemKey of observedKeys) knownKeys.add(itemKey);
        const clicks = new Set(prior?.clicks ?? []);
        if (meta?.clickId) clicks.add(meta.clickId);
        const pending = Math.max(0, (prior?.pending ?? 0) - observedUnresolved) + 1;
        observedUnresolved = 0;
        this.unresolved.delete(key);
        this.unresolved.set(key, {
          callId,
          mailKey: mail.key,
          draftId: mail.draftId,
          accountId: mail.accountId,
          fieldName: field.name,
          filename,
          bytes,
          contentId,
          group,
          baseCount,
          pending,
          knownKeys,
          clicks,
          meta: meta ?? prior?.meta,
        });
        if (this.unresolved.size > MAX_UNCONFIRMED_ATTACHMENTS) {
          const oldest = this.unresolved.keys().next().value;
          if (oldest !== undefined) this.unresolved.delete(oldest);
        }
      },
    };
  }
}

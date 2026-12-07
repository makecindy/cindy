import { parseMailCard, readMailCard, mailCardStatus, mailSendRemainingFraction, MAIL_CARD_MAX_BYTES, type MailCardData } from '@cindy/maker-shared/ghost-card-form';
import type { GhostCardRecord } from './cardStoreDb.js';
import type { GhostCardService, GhostCardPush, GhostCardRow } from './cardService.js';

const escape = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** Only the host creates this marker. Plugin HTML cannot retain data-cindy-mail. */
export function renderMailCard(mail: MailCardData): string {
  const active = !mail.supersededBy && ['draft', 'syncing', 'error'].includes(mail.state);
  // The editable card offers one action in place of an empty disclosure.
  // Keep the original field in the stored snapshot for read-only states.
  const form = active && mail.addQuoteLabel
    ? mail.fields.map(f => f.name === 'quote' ? { ...f, kind: 'hidden' as const } : f)
    : mail.fields;
  const button = (action: string, label: string, submit = false) =>
    `<button data-ghost-action="mail:${action}:${escape(mail.key)}"${submit ? ' data-ghost-submit="true"' : ''} style="position:relative;overflow:hidden;min-height:36px;padding:7px 16px;border:1px solid var(--border-default);border-radius:999px;font:inherit;cursor:pointer;background:${action === 'cancel' || action === 'delete' ? 'transparent' : action === 'now' ? 'var(--surface)' : 'var(--text-primary)'};color:${action === 'cancel' || action === 'delete' || action === 'now' ? 'var(--text-primary)' : 'var(--surface)'}">` +
    (action === 'now' ? `<span data-mail-progress="true" aria-hidden="true" style="position:absolute;inset:0;pointer-events:none"><span style="display:block;height:100%;background:var(--text-primary);opacity:0.14;transform-origin:left;transform:scaleX(${1 - mailSendRemainingFraction(mail)})"></span></span>` : '') +
    `<span style="position:relative">${escape(label)}</span></button>`;
  return `<div data-cindy-mail="${escape(JSON.stringify(mail))}"></div>` +
    `<div data-ghost-form="${escape(JSON.stringify(form))}"${active ? ` data-ghost-change="mail:change:${escape(mail.key)}"` : ''}>` +
    form.filter(f => (f.kind !== 'hidden' || f.name === 'body') && f.kind !== 'mail-html' && f.kind !== 'mail-attachments').map(f => `<p style="white-space:pre-wrap"><b>${escape(f.label)}</b><br>${escape(f.value)}</p>`).join('') + '</div>' +
    (active && mail.addQuoteLabel ? `<div style="padding:0 12px"><button data-ghost-action="mail:quote:${escape(mail.key)}" data-ghost-submit="true" style="min-height:32px;padding:4px 0;font-size:12px;background:transparent;border:0;color:var(--text-secondary);font-family:inherit;cursor:pointer">${escape(mail.addQuoteLabel)}</button></div>` : '') +
    '<div style="padding:10px 12px;font-size:12px;line-height:1.5;color:var(--text-secondary);overflow-wrap:anywhere">' +
    `<div>${escape(mail.fromLabel)}: ${escape(mail.from)}</div>` +
    (mail.attachments.length && !mail.fields.some(f => f.kind === 'mail-attachments') ? `<div style="margin-top:4px">${mail.attachments.map(escape).join(' · ')}</div>` : '') +
    '<div style="display:flex;align-items:center;gap:12px;justify-content:space-between;margin-top:8px">' +
    `<span>${escape(mailCardStatus(mail))}</span><div style="display:flex;align-items:flex-end;gap:8px;flex-shrink:0;font-size:14px;color:var(--text-primary)">` +
    (active && mail.deleteLabel ? button('delete', mail.deleteLabel) : '') +
    (active ? button('send', mail.sendLabel, true) : '') +
    (!mail.supersededBy && mail.pendingSend ? button('cancel', mail.pendingSend.cancelLabel) + button('now', mail.pendingSend.sendNowLabel) : '') +
    (!mail.supersededBy && !mail.pendingSend && mail.state === 'sending' && mail.cancelLabel ? button('cancel', mail.cancelLabel) : '') +
    (!mail.supersededBy && mail.state === 'sent' && mail.continueLabel ? button('continue', mail.continueLabel) : '') + '</div></div></div>';
}

export class MailCardService {
  // Publication is ordered; autosaves update one call, subsequent reads create a
  // new view. Reuse card persistence, ownership and transport, no parallel DB.
  private pending: Promise<unknown> = Promise.resolve();
  constructor(private readonly deps: {
    cards: GhostCardService;
    read(callId: string): Promise<GhostCardRecord | null>;
    list(sessionId: string): Promise<GhostCardRecord[]>;
    persist(row: GhostCardRow): Promise<void>;
    broadcast(payload: GhostCardPush): void;
    log?: { warn(message: string, meta?: Record<string, unknown>): void };
  }) {}

  handle(sender: string, payload: unknown, current: () => boolean): Promise<{ ok: boolean }> {
    const task = this.pending.catch(() => {}).then(() => this.publish(sender, payload, current));
    this.pending = task;
    return task;
  }
  /** A link can reopen only this provider/account/draft's latest card in this task. */
  async resolveLink(sender: string, sessionId: string, sourceCallId: string, accountId: unknown, draftId: unknown, current: () => boolean): Promise<string | undefined> {
    if (typeof accountId !== 'string' || typeof draftId !== 'string' || !accountId || !draftId) return;
    await this.pending.catch(() => {});
    const rows = await this.deps.list(sessionId);
    if (!current()) return;
    const row = rows.find(row => {
      const mail = readMailCard(row.html);
      return row.ghostId === sender && row.sessionId === sessionId && mail && !mail.supersededBy &&
        mail.accountId === accountId && mail.draftId === draftId && !['sent', 'deleted'].includes(mail.state);
    });
    if (row && this.deps.cards.reopenForTool(sender, row.callId, sourceCallId, row) && current()) return row.callId;
  }
  /** Recovery reads the existing host-owned row, under the same call/owner scope
   * as updates. No mailbox bodies are copied into the plugin's small routing KV. */
  async restore(sender: string, payload: unknown, current: () => boolean): Promise<{ ok: boolean; draft?: MailCardData }> {
    const reject = (reason: string, meta?: Record<string, unknown>) => {
      this.deps.log?.warn(`mail-draft-read rejected: ${reason}`, { sender, ...meta });
      return { ok: false };
    };
    if (!payload || typeof payload !== 'object') return reject('invalid-payload');
    const p = payload as Record<string, unknown>;
    if (typeof p.callId !== 'string' || p.callId.length > 128) return reject('invalid-call-id');
    await this.pending.catch(() => {});
    const row = await this.deps.read(p.callId);
    const mail = row && readMailCard(row.html);
    if (!current()) return reject('stale-owner', { callId: p.callId });
    if (!row || row.ghostId !== sender || !mail || mail.supersededBy) {
      return reject(!row ? 'missing-card' : row.ghostId !== sender ? 'foreign-card' : !mail ? 'unreadable-card' : 'superseded', { callId: p.callId });
    }
    if (p.sourceCallId !== undefined && (typeof p.sourceCallId !== 'string' ||
        !this.deps.cards.reopenForTool(sender, p.callId, p.sourceCallId, row))) {
      return reject('reopen-failed', { callId: p.callId });
    }
    const info = this.deps.cards.callInfoOf(p.callId);
    if (!current()) return reject('stale-owner', { callId: p.callId });
    if (!info || info.ghostId !== sender || !info.sessionId || info.sessionId !== row.sessionId) {
      return reject('unknown-call', { callId: p.callId });
    }
    if (!['draft', 'syncing', 'error', 'sending'].includes(mail.state)) {
      return reject('terminal-state', { callId: p.callId, state: mail.state });
    }
    return { ok: true, draft: mail };
  }
  private async publish(sender: string, payload: unknown, current: () => boolean): Promise<{ ok: boolean }> {
    const reject = (reason: string, meta?: Record<string, unknown>) => {
      this.deps.log?.warn(`mail-draft-update rejected: ${reason}`, { sender, ...meta });
      return { ok: false };
    };
    if (!payload || typeof payload !== 'object') return reject('invalid-payload');
    const p = payload as Record<string, unknown>;
    if (typeof p.callId !== 'string' || p.callId.length > 128) return reject('invalid-call-id');
    const previous = await this.deps.read(p.callId);
    const priorMail = previous && readMailCard(previous.html);
    if (priorMail?.supersededBy) return reject('superseded', { callId: p.callId });
    if (previous && previous.ghostId !== sender) return reject('foreign-card', { callId: p.callId });
    if (p.sourceCallId !== undefined) {
      if (typeof p.sourceCallId !== 'string' || !previous || !this.deps.cards.reopenForTool(sender, p.callId, p.sourceCallId, previous)) {
        return reject('reopen-failed', { callId: p.callId });
      }
    }
    const info = this.deps.cards.callInfoOf(p.callId);
    if (!current()) return reject('stale-owner', { callId: p.callId });
    if (!info || info.ghostId !== sender || !info.sessionId) return reject('unknown-call', { callId: p.callId });
    let mail = parseMailCard(p.draft);
    if (!mail && priorMail && p.statusOnly && typeof p.statusOnly === 'object') {
      const status = p.statusOnly as Record<string, unknown>;
      mail = parseMailCard({ ...priorMail, status: status.status, state: status.state,
        continueLabel: status.continueLabel, pendingSend: status.pendingSend, cancelLabel: status.cancelLabel });
    }
    if (!mail) return reject('invalid-mail-card', { callId: p.callId });
    if (mail.supersededBy) return reject('superseded-payload', { callId: p.callId });
    if (priorMail && (priorMail.accountId !== mail.accountId || priorMail.draftId !== mail.draftId)) {
      return reject('identity-mismatch', { callId: p.callId });
    }
    if (priorMail && ['sent', 'deleted'].includes(priorMail.state) && mail.state !== priorMail.state) {
      return reject('terminal-state', { callId: p.callId, priorState: priorMail.state, nextState: mail.state });
    }
    const rows = await this.deps.list(info.sessionId);
    if (!current()) return reject('stale-owner', { callId: p.callId });
    const html = renderMailCard(mail);
    const htmlBytes = Buffer.byteLength(html);
    if (htmlBytes > MAIL_CARD_MAX_BYTES) return reject('html-too-large', { callId: p.callId, bytes: htmlBytes });
    const result = this.deps.cards.handleCardUpdate(sender, {
      type: 'card-update', callId: p.callId, html, height: 100, v: 2,
      state: ['syncing', 'sending', 'deleting'].includes(mail.state) ? 'working' : 'done',
    }, true);
    if (!result.accepted) return reject('card-service-rejected', { callId: p.callId, cardReason: result.reason });
    await this.deps.cards.flushWrites();
    for (const row of rows) {
      if (!current()) return reject('stale-owner', { callId: p.callId });
      if (row.callId === p.callId || row.ghostId !== sender) continue;
      const old = readMailCard(row.html);
      if (!old || old.accountId !== mail.accountId || old.draftId !== mail.draftId) continue;
      // Snapshot stays intact, but can no longer submit. Always point at newest.
      const html = renderMailCard({ ...old, supersededBy: p.callId });
      await this.deps.persist({ ...row, html, updatedAt: Date.now() });
      if (current()) this.deps.broadcast({ ...row, html, toolUseId: null, animatedHtml: null, state: 'done' });
    }
    if (!current()) return reject('stale-owner', { callId: p.callId });
    return { ok: true };
  }
}

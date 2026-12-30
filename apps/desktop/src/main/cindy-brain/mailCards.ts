import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { GHOST_CARD_PENDING_LABEL_ATTR, normalizeGhostCardPendingLabel } from '@cindy/maker-shared/ghost-card-action';
import { parseMailCard, readMailCard, mailCardStatus, mailSendRemainingFraction, MAIL_CARD_MAX_BYTES, type MailCardData } from '@cindy/maker-shared/ghost-card-form';
import type { GhostCardRecord } from './cardStoreDb.js';
import type { GhostCardService, GhostCardPush, GhostCardRow } from './cardService.js';
import type { GhostKvStore } from './ghostKvStore.js';
import { activeDataOwnerStorageKey, activeProfileStorageKey } from '../appSessionState.js';
import {
  cloneMailDraftRecords,
  isValidMailDraftRecordKey,
  MAIL_RECORDS_HARD_MAX_BYTES,
  MAIL_RECORDS_SOFT_MAX_BYTES,
  MAIL_RECORDS_SOFT_MAX_ENTRIES,
  parseMailDraftRecord,
  serializeMailDraftRecordDocument,
  type MailDraftRecord,
  type MailDraftRecordDocument,
  type MailDraftRecordStore,
  type MailRecordPruneLimits,
} from './mailRecordStore.js';

const MAX_MUTATE_UPSERT = 64;
const MAX_MUTATE_REMOVE = 256;

const UUID_PATTERN = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const STAGED_ROOT_PATTERN = new RegExp(`^v1-\\d+-${UUID_PATTERN}$`, 'i');
const STAGED_FILE_PATTERN = new RegExp(`^${UUID_PATTERN}(?:\\.[a-z0-9]{1,12})?$`, 'i');

function stagedAttachmentRoot(tempDir?: () => string): {
  base: string; uidBucket: string; ownerBucket: string; bucket: string; uid: number | null;
} {
  const base = path.resolve(tempDir ? tempDir() : os.tmpdir());
  const uid = typeof process.getuid === 'function' ? process.getuid() : null;
  const bucketName = uid === null ? 'cindy-card-mail-attachments' : `cindy-card-mail-attachments-${uid}`;
  const uidBucket = path.join(base, bucketName);
  const ownerBucket = path.join(uidBucket, activeDataOwnerStorageKey());
  return { base, uidBucket, ownerBucket, bucket: path.join(ownerBucket, activeProfileStorageKey()), uid };
}

function stagedAttachmentParts(file: string, tempDir?: () => string): string[] | null {
  if (!file || file.length > 4096 || file.includes('\0')) return null;
  if (path.sep === '/' ? file.includes('\\') : file.includes('/')) return null;
  if (!path.isAbsolute(file)) return null;
  const parts = file.split(path.sep).filter(Boolean);
  if (parts.some(part => part === '.' || part === '..')) return null;
  const { bucket } = stagedAttachmentRoot(tempDir);
  const relative = path.relative(bucket, file);
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) return null;
  const segments = relative.split(path.sep);
  if (segments.length !== 3) return null;
  if (!STAGED_ROOT_PATTERN.test(segments[0] ?? '')) return null;
  if (!segments[1] || /[\x00-\x1f]/.test(segments[1]!)) return null;
  if (!STAGED_FILE_PATTERN.test(segments[2] ?? '')) return null;
  if (path.join(bucket, segments[0]!, segments[1]!, segments[2]!) !== file) return null;
  return segments;
}

function stagedAttachmentPath(value: unknown, tempDir?: () => string): string | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const file = (value as { path?: unknown }).path;
  if (typeof file !== 'string') return null;
  return stagedAttachmentParts(file, tempDir) ? file : null;
}

async function removeStagedAttachment(file: string, tempDir?: () => string): Promise<void> {
  const segments = stagedAttachmentParts(file, tempDir);
  if (!segments) return;
  const { base, uidBucket, ownerBucket, bucket, uid } = stagedAttachmentRoot(tempDir);
  const [root, session, filename] = segments;
  const rootDir = path.join(bucket, root!);
  const sessionDir = path.join(rootDir, session!);
  try {
    const realBase = await fs.realpath(base);
    for (const dir of [uidBucket, ownerBucket, bucket, rootDir, sessionDir]) {
      const stat = await fs.lstat(dir);
      if (stat.isSymbolicLink() || !stat.isDirectory()) return;
      if (uid !== null && stat.uid !== uid) return;
    }
    const expectedBucket = path.join(realBase, path.relative(base, bucket));
    if (await fs.realpath(bucket) !== expectedBucket) return;
    if (await fs.realpath(sessionDir) !== path.join(expectedBucket, root!, session!)) return;
    const realFile = path.join(sessionDir, filename!);
    if (file !== realFile) return;
    const fileStat = await fs.lstat(file);
    if (fileStat.isSymbolicLink() || !fileStat.isFile()) return;
    await fs.rm(file, { force: true });
  } catch {
    return;
  }
}

function pendingAttachmentPaths(records: Record<string, MailDraftRecord>, tempDir?: () => string): Set<string> {
  const paths = new Set<string>();
  for (const record of Object.values(records)) {
    if (!Array.isArray(record.pendingAttachments)) continue;
    for (const attachment of record.pendingAttachments) {
      const file = stagedAttachmentPath(attachment, tempDir);
      if (file) paths.add(file);
    }
  }
  return paths;
}

const escape = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

export function renderMailCard(mail: MailCardData): string {
  const active = !mail.supersededBy && ['draft', 'syncing', 'error'].includes(mail.state);
  const form = active && mail.addQuoteLabel
    ? mail.fields.map(f => f.name === 'quote' ? { ...f, kind: 'hidden' as const } : f)
    : mail.fields;
  const sending = normalizeGhostCardPendingLabel(mail.sendingLabel);
  const button = (action: string, label: string, submit = false) =>
    `<button data-ghost-action="mail:${action}:${escape(mail.key)}"${submit ? ' data-ghost-submit="true"' : ''}` +
    `${sending && (action === 'send' || action === 'now') ? ` ${GHOST_CARD_PENDING_LABEL_ATTR}="${escape(sending)}"` : ''} style="position:relative;overflow:hidden;min-height:36px;padding:7px 16px;border:1px solid var(--border-default);border-radius:999px;font:inherit;cursor:pointer;background:${action === 'cancel' || action === 'delete' ? 'transparent' : action === 'now' ? 'var(--surface)' : 'var(--text-primary)'};color:${action === 'cancel' || action === 'delete' || action === 'now' ? 'var(--text-primary)' : 'var(--surface)'}">` +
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
  private pending: Promise<unknown> = Promise.resolve();
  private recordsPending: Promise<unknown> = Promise.resolve();
  constructor(private readonly deps: {
    cards: GhostCardService;
    read(callId: string): Promise<GhostCardRecord | null>;
    list(sessionId: string): Promise<GhostCardRecord[]>;
    persist(row: GhostCardRow): Promise<void>;
    broadcast(payload: GhostCardPush): void;
    records: MailDraftRecordStore;
    legacyKv: Pick<GhostKvStore, 'readStrict' | 'write'>;
    recordLimits?: Partial<MailRecordPruneLimits>;
    tempDir?: () => string;
    log?: { warn(message: string, meta?: Record<string, unknown>): void };
  }) {}

  handle(sender: string, payload: unknown, current: () => boolean): Promise<{ ok: boolean }> {
    const task = this.pending.catch(() => {}).then(() => this.publish(sender, payload, current));
    this.pending = task;
    return task;
  }
  handleRecords(
    sender: string,
    payload: unknown,
    current: () => boolean,
  ): Promise<{ ok: boolean; records?: Record<string, MailDraftRecord> }> {
    const task = this.recordsPending.catch(() => {}).then(() => this.runRecords(sender, payload, current));
    this.recordsPending = task;
    return task;
  }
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
    const html = renderMailCard(mail);
    const htmlBytes = Buffer.byteLength(html);
    if (htmlBytes > MAIL_CARD_MAX_BYTES) return reject('html-too-large', { callId: p.callId, bytes: htmlBytes });
    const result = this.deps.cards.handleCardUpdate(sender, {
      type: 'card-update', callId: p.callId, html, height: 100, v: 2,
      state: ['syncing', 'sending', 'deleting'].includes(mail.state) ? 'working' : 'done',
    }, true);
    if (!result.accepted) return reject('card-service-rejected', { callId: p.callId, cardReason: result.reason });
    await this.deps.cards.flushWrites();
    if (!priorMail) {
      const rows = await this.deps.list(info.sessionId);
      if (!current()) return reject('stale-owner', { callId: p.callId });
      for (const row of rows) {
        if (!current()) return reject('stale-owner', { callId: p.callId });
        if (row.callId === p.callId || row.ghostId !== sender) continue;
        const old = readMailCard(row.html);
        if (!old || old.accountId !== mail.accountId || old.draftId !== mail.draftId) continue;
        const oldHtml = renderMailCard({ ...old, supersededBy: p.callId });
        const superseded = { ...row, html: oldHtml, updatedAt: Date.now() };
        await this.deps.persist(superseded);
        if (current()) this.deps.broadcast({ ...superseded, toolUseId: null, animatedHtml: null, state: 'done' });
      }
    }
    if (!current()) return reject('stale-owner', { callId: p.callId });
    return { ok: true };
  }
  private recordLimits(): MailRecordPruneLimits {
    return {
      softMaxEntries: this.deps.recordLimits?.softMaxEntries ?? MAIL_RECORDS_SOFT_MAX_ENTRIES,
      softMaxBytes: this.deps.recordLimits?.softMaxBytes ?? MAIL_RECORDS_SOFT_MAX_BYTES,
      hardMaxBytes: this.deps.recordLimits?.hardMaxBytes ?? MAIL_RECORDS_HARD_MAX_BYTES,
    };
  }
  private tryCleanLegacyKv(sender: string): boolean {
    try {
      const latestKv = this.deps.legacyKv.readStrict(sender);
      if (!Object.hasOwn(latestKv, 'mailDraftCards')) return true;
      const nextKv: Record<string, unknown> = {};
      for (const [key, value] of Object.entries(latestKv)) {
        if (key !== 'mailDraftCards') nextKv[key] = value;
      }
      this.deps.legacyKv.write(sender, nextKv);
      return true;
    } catch {
      this.deps.log?.warn('mail-draft-records legacy-kv-cleanup failed', { sender });
      return false;
    }
  }
  private async pruneRecords(
    sender: string,
    doc: MailDraftRecordDocument,
    protectedKey: string | undefined,
    limits: MailRecordPruneLimits,
    current: () => boolean,
  ): Promise<void> {
    const records = doc.records;
    const keys = Object.keys(records);
    let count = keys.length;
    const fits = () =>
      count <= limits.softMaxEntries &&
      Buffer.byteLength(JSON.stringify(doc), 'utf8') <= limits.softMaxBytes;
    if (fits()) return;

    const settled: Array<{ id: string; ts: number }> = [];
    for (const id of keys) {
      const rec = records[id];
      if (!rec || id === protectedKey) continue;
      if (rec.state !== 'sent' && rec.state !== 'deleted') continue;
      if (rec.state === 'sent' && rec.continuePending === true) continue;
      const ts = typeof rec.updatedAt === 'number' && Number.isFinite(rec.updatedAt) ? rec.updatedAt : 0;
      settled.push({ id, ts });
    }
    settled.sort((older, newer) => (older.ts - newer.ts) || (older.id < newer.id ? -1 : older.id > newer.id ? 1 : 0));

    for (const item of settled) {
      if (fits() || !current()) return;
      const rec = records[item.id];
      if (!rec) continue;
      if (rec.state === 'sent' && rec.continuePending === undefined) {
        let card: GhostCardRecord | null;
        try {
          card = await this.deps.read(rec.callId);
        } catch {
          continue;
        }
        if (!current()) return;
        const mail = card && card.ghostId === sender ? readMailCard(card.html) : null;
        if (mail && !mail.supersededBy && mail.state === 'sent' && mail.continueLabel) {
          rec.continuePending = true;
          continue;
        }
      }
      delete records[item.id];
      count -= 1;
    }
  }
  private async runRecords(
    sender: string,
    payload: unknown,
    current: () => boolean,
  ): Promise<{ ok: boolean; records?: Record<string, MailDraftRecord> }> {
    const reject = (reason: string, meta?: Record<string, unknown>) => {
      this.deps.log?.warn(`mail-draft-records rejected: ${reason}`, { sender, ...meta });
      return { ok: false };
    };
    if (!current()) return reject('stale-owner');
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return reject('invalid-payload');
    const p = payload as Record<string, unknown>;
    if (p.op !== 'read' && p.op !== 'mutate') return reject('invalid-op');

    let protectedKey: string | undefined;
    const upsertEntries: Array<[string, MailDraftRecord]> = [];
    const removeKeys: string[] = [];
    if (p.op === 'mutate') {
      if (p.protectedKey !== undefined) {
        if (!isValidMailDraftRecordKey(p.protectedKey)) return reject('invalid-protected-key');
        protectedKey = p.protectedKey;
      }
      if (p.upsert !== undefined) {
        if (!p.upsert || typeof p.upsert !== 'object' || Array.isArray(p.upsert)) return reject('invalid-upsert');
        const rawEntries = Object.entries(p.upsert as Record<string, unknown>);
        if (rawEntries.length > MAX_MUTATE_UPSERT) return reject('too-many-upserts', { count: rawEntries.length });
        for (const [key, value] of rawEntries) {
          if (!isValidMailDraftRecordKey(key)) return reject('invalid-record-key');
          const parsed = parseMailDraftRecord(value);
          if (!parsed) return reject('invalid-record');
          upsertEntries.push([key, parsed]);
        }
      }
      if (p.remove !== undefined) {
        if (!Array.isArray(p.remove)) return reject('invalid-remove');
        if (p.remove.length > MAX_MUTATE_REMOVE) return reject('too-many-removes', { count: p.remove.length });
        for (const item of p.remove) {
          if (!isValidMailDraftRecordKey(item)) return reject('invalid-remove-key');
          removeKeys.push(item);
        }
      }
    }

    let doc: MailDraftRecordDocument | null;
    try {
      doc = this.deps.records.readStrict(sender);
    } catch {
      return reject('store-read-failed');
    }

    let migratedFromKv = doc?.migratedFromKv === true;
    let legacyKvCleaned = doc?.legacyKvCleaned === true;
    const records: Record<string, MailDraftRecord> = doc ? cloneMailDraftRecords(doc.records) : {};

    if (!migratedFromKv) {
      let legacyKvData: Record<string, unknown> | null = null;
      let legacyKvCorrupt = false;
      try {
        legacyKvData = this.deps.legacyKv.readStrict(sender);
      } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
          legacyKvData = {};
        } else if (error instanceof SyntaxError) {
          legacyKvCorrupt = true;
          this.deps.log?.warn('mail-draft-records legacy-kv-corrupt', { sender });
        } else {
          return reject('legacy-kv-read-failed');
        }
      }
      const hasLegacyKey = !legacyKvCorrupt && legacyKvData !== null && Object.hasOwn(legacyKvData, 'mailDraftCards');
      if (hasLegacyKey) {
        const rawLegacy = legacyKvData!.mailDraftCards;
        if (rawLegacy && typeof rawLegacy === 'object' && !Array.isArray(rawLegacy)) {
          let skipped = 0;
          for (const [key, value] of Object.entries(rawLegacy as Record<string, unknown>)) {
            if (!isValidMailDraftRecordKey(key) || Object.hasOwn(records, key)) continue;
            const parsed = parseMailDraftRecord(value);
            if (parsed) records[key] = parsed;
            else skipped += 1;
          }
          if (skipped > 0) {
            this.deps.log?.warn('mail-draft-records legacy-entries-skipped', { sender, skipped });
          }
        }
        migratedFromKv = true;
        legacyKvCleaned = false;
        const limits = this.recordLimits();
        const migratedDoc: MailDraftRecordDocument = {
          version: 1,
          migratedFromKv: true,
          legacyKvCleaned: false,
          records,
        };
        try {
          serializeMailDraftRecordDocument(migratedDoc, limits.hardMaxBytes);
        } catch {
          return reject('store-too-large', { count: Object.keys(records).length });
        }
        if (!current()) return reject('stale-owner');
        try {
          this.deps.records.write(sender, migratedDoc);
        } catch {
          return reject('migration-write-failed');
        }
        if (!current()) return reject('stale-owner');
        legacyKvCleaned = this.tryCleanLegacyKv(sender);
        if (legacyKvCleaned && current()) {
          try {
            this.deps.records.write(sender, {
              version: 1,
              migratedFromKv: true,
              legacyKvCleaned: true,
              records,
            });
          } catch {
            this.deps.log?.warn('mail-draft-records cleanup-flag-write-failed', { sender });
          }
        }
      } else {
        migratedFromKv = true;
        legacyKvCleaned = true;
      }
    } else if (!legacyKvCleaned && p.op === 'mutate') {
      if (!current()) return reject('stale-owner');
      legacyKvCleaned = this.tryCleanLegacyKv(sender);
    }

    if (p.op === 'read') {
      if (!current()) return reject('stale-owner');
      return { ok: true, records: cloneMailDraftRecords(records) };
    }

    const priorPendingPaths = pendingAttachmentPaths(records, this.deps.tempDir);
    for (const id of removeKeys) {
      const prior = records[id];
      if (prior && prior.state !== 'draft') {
        return reject('protected-record-remove', { state: prior.state });
      }
    }
    for (const [key, next] of upsertEntries) {
      const prior = records[key];
      if (prior && (prior.state === 'sent' || prior.state === 'deleted') && next.state !== prior.state) {
        return reject('terminal-state', { priorState: prior.state, nextState: next.state });
      }
    }

    for (const id of removeKeys) {
      delete records[id];
    }
    for (const [key, next] of upsertEntries) {
      records[key] = next;
    }

    const limits = this.recordLimits();
    const nextDoc: MailDraftRecordDocument = {
      version: 1,
      migratedFromKv: true,
      legacyKvCleaned,
      records,
    };
    if (Object.keys(records).length > limits.softMaxEntries ||
        Buffer.byteLength(JSON.stringify(nextDoc), 'utf8') > limits.softMaxBytes) {
      await this.pending.catch(() => {});
      if (!current()) return reject('stale-owner');
      await this.pruneRecords(sender, nextDoc, protectedKey, limits, current);
      if (!current()) return reject('stale-owner');
    }

    try {
      serializeMailDraftRecordDocument(nextDoc, limits.hardMaxBytes);
    } catch {
      return reject('store-too-large', { count: Object.keys(records).length });
    }
    if (!current()) return reject('stale-owner');
    try {
      this.deps.records.write(sender, nextDoc);
    } catch {
      return reject('store-write-failed');
    }
    if (!current()) return reject('stale-owner');
    const nextPendingPaths = pendingAttachmentPaths(nextDoc.records, this.deps.tempDir);
    let otherPendingPaths: Set<string>;
    try {
      otherPendingPaths = this.deps.records.listPendingAttachmentPaths?.() ?? new Set();
    } catch {
      otherPendingPaths = new Set([...priorPendingPaths]);
    }
    await Promise.all([...priorPendingPaths]
      .filter(file => !nextPendingPaths.has(file) && !otherPendingPaths.has(file))
      .map(file => removeStagedAttachment(file, this.deps.tempDir).catch(() => undefined)));
    return { ok: true };
  }
}

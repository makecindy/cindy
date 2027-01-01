import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, it, onTestFinished, vi } from 'vitest';
import { MailCardService, renderMailCard } from '../mailCards';
import {
  createMailDraftRecordStore,
  type MailDraftRecord,
  type MailDraftRecordDocument,
  type MailDraftRecordStore,
  type MailRecordPruneLimits,
} from '../mailRecordStore';
import { GhostCardService, type GhostCardRow } from '../cardService';
import { readMailCard, type MailCardData } from '@cindy/maker-shared/ghost-card-form';
import { sanitizeGhostCardHtml } from '../cardSanitizer';
import { activeDataOwnerStorageKey, activeProfileStorageKey } from '../../appSessionState';

const snapshot = (extra: Partial<MailCardData> = {}): MailCardData => ({
  accountId: 'account', draftId: 'draft', key: '12345678-1234-1234-1234-123456789abc',
  from: 'Dash <dash@example.test>', attachments: [], state: 'draft', status: 'Synced', sendLabel: 'Send', fromLabel: 'From',
  fields: ['to', 'cc', 'bcc', 'subject', 'body'].map(name => ({ name, label: name, value: name === 'subject' ? 'Same subject' : name === 'body' ? 'Original' : '' })), ...extra,
});
function fixture(options: {
  initialKv?: Record<string, unknown>;
  kvMaxBytes?: number;
  recordLimits?: Partial<MailRecordPruneLimits>;
  tempDir?: () => string;
  onPendingScan?: () => void;
} = {}) {
  const rows = new Map<string, GhostCardRow>();
  const recordDocs = new Map<string, MailDraftRecordDocument>();
  let kvData: Record<string, unknown> = JSON.parse(JSON.stringify(options.initialKv ?? {}));
  let failKvWrite = false;
  let failRecordRead = false;
  const kvMaxBytes = options.kvMaxBytes ?? 64 * 1024;
  const records: MailDraftRecordStore = {
    readStrict: id => {
      if (failRecordRead) throw new Error('CORRUPT_RECORDS');
      const existing = recordDocs.get(id);
      return existing ? JSON.parse(JSON.stringify(existing)) : null;
    },
    write: (id, doc) => {
      recordDocs.set(id, JSON.parse(JSON.stringify(doc)));
    },
    remove: id => {
      recordDocs.delete(id);
    },
    listPendingAttachmentPaths: () => {
      options.onPendingScan?.();
      const paths = new Set<string>();
      for (const doc of recordDocs.values()) {
        for (const record of Object.values(doc.records)) {
          if (!Array.isArray(record.pendingAttachments)) continue;
          for (const attachment of record.pendingAttachments) {
            if (attachment && typeof attachment === 'object' && !Array.isArray(attachment)) {
              const file = (attachment as { path?: unknown }).path;
              if (typeof file === 'string' && file) paths.add(file);
            }
          }
        }
      }
      return paths;
    },
  };
  const legacyKv = {
    readStrict: () => JSON.parse(JSON.stringify(kvData)) as Record<string, unknown>,
    write: (_id: string, value: Record<string, unknown>) => {
      if (failKvWrite) throw new Error('KV_WRITE_BUSY');
      const text = JSON.stringify(value);
      if (Buffer.byteLength(text, 'utf8') > kvMaxBytes) throw new Error('KV_TOO_LARGE');
      kvData = JSON.parse(text);
    },
  };
  const persist = vi.fn(async (row: GhostCardRow) => { rows.set(row.callId, row); });
  const broadcast = vi.fn();
  const warn = vi.fn();
  const accepted = vi.fn();
  const cards = new GhostCardService({ accepted, hasCardSlot: () => false, sanitize: sanitizeGhostCardHtml, persist, broadcast });
  const list = vi.fn(async (session: string) => [...rows.values()].filter(row => row.sessionId === session));
  const service = new MailCardService({
    cards,
    read: async id => rows.get(id) ?? null,
    list,
    persist,
    broadcast,
    records,
    legacyKv,
    recordLimits: options.recordLimits,
    tempDir: options.tempDir,
    log: { warn },
  });
  const register = (id: string, ghostId = 'gmail', sessionId = 'session') => cards.registerCall(id, { ghostId, sessionId, toolUseId: null });
  const publish = (id: string, draft = snapshot(), sender = 'gmail') => service.handle(sender, { callId: id, draft }, () => true);
  return {
    rows, cards, service, register, publish, broadcast, warn, list, accepted,
    kv: () => JSON.parse(JSON.stringify(kvData)) as Record<string, unknown>,
    recordDoc: (id = 'gmail') => recordDocs.get(id) ? JSON.parse(JSON.stringify(recordDocs.get(id))) as MailDraftRecordDocument : null,
    setFailKvWrite: (next: boolean) => { failKvWrite = next; },
    setFailRecordRead: (next: boolean) => { failRecordRead = next; },
  };
}
it('updates autosaves in place; a new view collapses old snapshots and rejects late updates', async () => {
  const f = fixture(); f.register('old'); f.register('new');
  expect(await f.publish('old')).toEqual({ ok: true });
  const edited = snapshot(); edited.fields[4].value = 'Edited';
  expect(await f.publish('old', edited)).toEqual({ ok: true });
  expect(f.rows.size).toBe(1);
  expect(await f.publish('new', snapshot())).toEqual({ ok: true });
  const old = f.rows.get('old')!;
  expect(readMailCard(old.html)?.supersededBy).toBe('new');
  expect(readMailCard(old.html)?.fields[4].value).toBe('Edited');
  expect(old.html).not.toContain('data-ghost-action');
  expect(old.html).not.toContain('data-ghost-change');
  expect(await f.publish('old', edited)).toEqual({ ok: false });
  expect(readMailCard(f.rows.get('new')!.html)?.supersededBy).toBeUndefined();
});
it('does not conflate equal subjects across drafts, accounts, plugins or tasks', async () => {
  const f = fixture();
  const cases = [['a', 'gmail', 'session', snapshot()], ['b', 'gmail', 'session', snapshot({ accountId: 'other' })],
    ['c', 'gmail', 'session', snapshot({ draftId: 'other' })], ['d', 'qq', 'session', snapshot()], ['e', 'gmail', 'other', snapshot()]] as const;
  for (const [id, ghost, session, draft] of cases) { f.register(id, ghost, session); expect((await f.publish(id, draft, ghost)).ok).toBe(true); }
  expect([...f.rows.values()].every(r => !readMailCard(r.html)?.supersededBy)).toBe(true);
});
it('rejects unknown/foreign calls and stale owners; a real tool can reopen its persisted view', async () => {
  const f = fixture();
  expect((await f.publish('unknown')).ok).toBe(false);
  f.register('old'); await f.publish('old');
  expect((await f.publish('old', snapshot(), 'qq')).ok).toBe(false);
  expect(f.accepted.mock.calls).toEqual([['gmail', 'old']]);
  f.accepted.mockClear();
  f.register('other', 'gmail', 'another-task');
  expect((await f.service.handle('gmail', { callId: 'old', sourceCallId: 'other', draft: snapshot() }, () => true)).ok).toBe(false);
  f.register('source');
  expect((await f.service.handle('gmail', { callId: 'old', sourceCallId: 'source', draft: snapshot() }, () => false)).ok).toBe(false);
  expect((await f.service.handle('gmail', { callId: 'old', sourceCallId: 'source', draft: snapshot() }, () => true)).ok).toBe(true);
  expect(f.accepted.mock.calls).toEqual([['gmail', 'source']]);
});
it('sent is terminal and cannot restore editing or a second send', async () => {
  const f = fixture(); f.register('old'); await f.publish('old');
  expect((await f.service.handle('gmail', { callId: 'old', statusOnly: { state: 'sent', status: 'Sent', continueLabel: 'Continue' } }, () => true)).ok).toBe(true);
  expect(f.rows.get('old')!.html).not.toContain('mail:send:');
  expect(f.rows.get('old')!.html).toContain('mail:continue:');
  expect((await f.publish('old')).ok).toBe(false);
});
it('resolves draft links within the exact task, provider and mailbox without replacing edits', async () => {
  const f = fixture(); f.register('edited'); f.register('open');
  const draft = snapshot({ state: 'syncing' }); draft.fields[4].value = 'Typing';
  await f.publish('edited', draft);
  const resolve = (sender = 'gmail', session = 'session', source = 'open', account = 'account', id = 'draft', current = true) =>
    f.service.resolveLink(sender, session, source, account, id, () => current);
  expect(await resolve()).toBe('edited');
  expect(readMailCard(f.rows.get('edited')!.html)?.fields[4].value).toBe('Typing');
  expect(await resolve('qq')).toBeUndefined();
  expect(await resolve('gmail', 'other')).toBeUndefined();
  expect(await resolve('gmail', 'session', 'open', 'other')).toBeUndefined();
  expect(await resolve('gmail', 'session', 'open', 'account', 'other')).toBeUndefined();
  expect(await resolve('gmail', 'session', 'open', 'account', 'draft', false)).toBeUndefined();
  f.register('foreign', 'gmail', 'other');
  expect(await resolve('gmail', 'session', 'foreign')).toBeUndefined();
  await f.publish('edited', snapshot({ state: 'sent' }));
  expect(await resolve()).toBeUndefined();
});
it('restores both versions only for the active owning call and keeps old cards readable', async () => {
  const f = fixture(); f.register('card'); f.register('source');
  const draft = snapshot();
  draft.baseValues = Object.fromEntries(draft.fields.map(field => [field.name, field.value]));
  draft.fields[4].value = 'Unsaved typing'; draft.state = 'syncing';
  await f.publish('card', draft);
  expect(await f.service.restore('gmail', { callId: 'card', sourceCallId: 'source' }, () => true))
    .toEqual({ ok: true, draft });
  expect((await f.service.restore('qq', { callId: 'card' }, () => true)).ok).toBe(false);
  expect((await f.service.restore('gmail', { callId: 'card' }, () => false)).ok).toBe(false);
  f.register('foreign-task', 'gmail', 'other');
  expect((await f.service.restore('gmail', { callId: 'card', sourceCallId: 'foreign-task' }, () => true)).ok).toBe(false);
  expect((await f.publish('card', { ...draft, baseValues: { ...draft.baseValues, body: 'x'.repeat(16001) } })).ok).toBe(false);
  await f.publish('card', snapshot());
  expect((await f.service.restore('gmail', { callId: 'card' }, () => true)).draft?.baseValues).toBeUndefined();
  await f.publish('card', snapshot({ state: 'sent' }));
  expect((await f.service.restore('gmail', { callId: 'card' }, () => true)).ok).toBe(false);
});
it('keeps sender and body literal; ordinary plugin HTML cannot forge host mail metadata', () => {
  const mail = snapshot({ from: '<img src=x onerror=alert(1)>' });
  mail.fields[4].value = 'Text &lt;img&gt; <script>evil</script> "quoted"';
  const html = renderMailCard(mail);
  expect(html).not.toContain('<script>');
  expect(html).not.toContain('<img');
  expect(readMailCard(html)).toEqual(mail);
  const sanitized = sanitizeGhostCardHtml(html);
  expect(sanitized.ok).toBe(true);
  if (sanitized.ok) expect(readMailCard(sanitized.html)).toBeNull();
});

it('only drafts with delete support show the button; deleted cards cannot become editable again', async () => {
  const f = fixture(); f.register('draft');
  expect(renderMailCard(snapshot())).not.toContain('mail:delete:');
  await f.publish('draft', snapshot({ deleteLabel: 'Delete draft' }));
  expect(f.rows.get('draft')!.html).toContain('mail:delete:');
  for (const state of ['deleting', 'deleted'] as const) {
    expect((await f.service.handle('gmail', { callId: 'draft', statusOnly: { state, status: state } }, () => true)).ok).toBe(true);
    expect(f.rows.get('draft')!.html).not.toContain('data-ghost-action');
    expect(f.rows.get('draft')!.html).not.toContain('data-ghost-change');
  }
  expect((await f.publish('draft')).ok).toBe(false);
  expect((await f.publish('draft', snapshot({ state: 'sent' }))).ok).toBe(false);
});

it('persists larger HTML drafts as inert metadata without rendering source in the card footer', async () => {
  const f = fixture(); f.register('rich');
  const mail = snapshot();
  mail.fields.push({ name: 'bodyHtml', kind: 'mail-html', label: 'Body', value: '<p>' + 'Long formatted message '.repeat(1800) + '</p>' },
    { name: 'attachmentItems', kind: 'mail-attachments', label: 'Files', value: '[]' });
  expect((await f.publish('rich', mail)).ok).toBe(true);
  expect(readMailCard(f.rows.get('rich')!.html)?.fields.at(-2)?.value).toBe(mail.fields.at(-2)?.value);
  expect(f.rows.get('rich')!.html).not.toContain('<p>Long formatted');
  mail.fields.at(-1)!.value = '{"path":"/private"}';
  expect((await f.publish('rich', mail)).ok).toBe(false);
});
it('publishes undo/send-now only while waiting and removes the deadline after cancellation', async () => {
  const f = fixture(); f.register('card'); await f.publish('card');
  expect((await f.service.handle('gmail', { callId: 'card', statusOnly: { state: 'sending', status: 'Syncing before sending…', cancelLabel: 'Undo' } }, () => true)).ok).toBe(true);
  const preparingHtml = f.rows.get('card')!.html;
  expect(readMailCard(preparingHtml)?.cancelLabel).toBe('Undo');
  expect(preparingHtml).toContain('mail:cancel:');
  expect(preparingHtml).not.toContain('mail:now:');
  expect(preparingHtml).not.toContain('mail:send:');
  expect(preparingHtml).not.toContain('data-ghost-change');
  const pendingSend = { deadline: Date.now() + 10000, label: '{seconds}s', cancelLabel: 'Undo', sendNowLabel: 'Send now' };
  expect((await f.service.handle('gmail', { callId: 'card', statusOnly: { state: 'sending', status: 'Waiting', pendingSend } }, () => true)).ok).toBe(true);
  const html = f.rows.get('card')!.html;
  expect(readMailCard(html)?.cancelLabel).toBeUndefined();
  expect(readMailCard(html)?.pendingSend).toEqual(pendingSend);
  expect(html).toContain('mail:cancel:');
  expect(html).toContain('mail:now:');
  expect(html).not.toContain('mail:send:');
  expect(html).not.toContain('data-ghost-change');
  expect((await f.service.handle('gmail', { callId: 'card', statusOnly: { state: 'draft', status: 'Cancelled' } }, () => true)).ok).toBe(true);
  expect(readMailCard(f.rows.get('card')!.html)?.pendingSend).toBeUndefined();
  expect(f.rows.get('card')!.html).not.toContain('mail:now:');
});

it('logs sanitized rejection reasons while preserving silent { ok: false } responses', async () => {
  const f = fixture();
  f.register('card');

  expect(await f.publish('unregistered')).toEqual({ ok: false });
  const badDraft = snapshot({ from: 'secret-sender@example.test', draftId: 'secret-draft-id' });
  badDraft.fields[3].value = 'PRIVATE_SECRET_SUBJECT';
  badDraft.fields[4].value = 'x'.repeat(16001);
  expect(await f.publish('card', badDraft)).toEqual({ ok: false });
  expect(await f.service.restore('gmail', { callId: 'missing-card' }, () => true)).toEqual({ ok: false });

  const messages = f.warn.mock.calls.map(([msg]) => msg);
  expect(messages).toContain('mail-draft-update rejected: unknown-call');
  expect(messages).toContain('mail-draft-update rejected: invalid-mail-card');
  expect(messages).toContain('mail-draft-read rejected: missing-card');
  const serialized = JSON.stringify(f.warn.mock.calls);
  expect(serialized).not.toContain('PRIVATE_SECRET_SUBJECT');
  expect(serialized).not.toContain('secret-sender@example.test');
  expect(serialized).not.toContain('secret-draft-id');
});

it('losslessly migrates oversized legacy KV records into host storage and frees KV without zombie resurrection', async () => {
  const draftKey = '10000000-0000-4000-8000-000000000001';
  const pendingKey = '10000000-0000-4000-8000-000000000002';
  const legacyContinueKey = '10000000-0000-4000-8000-000000000003';
  const mailDraftCards: Record<string, MailDraftRecord> = {
    [draftKey]: { account: 'acc-1', draftId: 'draft-1', callId: 'call-draft-1', state: 'draft', updatedAt: 10 },
    [pendingKey]: { account: 'acc-1', draftId: 'draft-2', callId: 'call-pending-2', state: 'pending', updatedAt: 20 },
    [legacyContinueKey]: {
      account: 'acc-1', draftId: 'draft-3', callId: 'call-sent-3', state: 'sent',
      receipt: { messageId: 'msg-3' }, updatedAt: 30,
    },
  };
  for (let i = 0; i < 270; i += 1) {
    const id = `20000000-0000-4000-8000-${String(i).padStart(12, '0')}`;
    mailDraftCards[id] = {
      account: 'acc-1', draftId: `legacy-sent-${i}`, fingerprint: 'f'.repeat(64),
      callId: `call-legacy-${i}`, state: 'sent', receipt: { messageId: `m-${i}` }, updatedAt: 100 + i,
    };
  }
  const initialKv = { accountNicknames: { 'acc-1': 'Work' }, mailDraftCards };
  expect(Buffer.byteLength(JSON.stringify(initialKv), 'utf8')).toBeGreaterThan(64 * 1024);

  const f = fixture({ initialKv, kvMaxBytes: 64 * 1024 });
  f.setFailKvWrite(true);
  const firstRead = await f.service.handleRecords('gmail', { op: 'read' }, () => true);
  expect(firstRead.ok).toBe(true);
  expect(Object.keys(firstRead.records ?? {}).length).toBe(273);
  expect(f.recordDoc('gmail')?.migratedFromKv).toBe(true);
  expect(f.recordDoc('gmail')?.legacyKvCleaned).toBe(false);
  expect(Object.hasOwn(f.kv(), 'mailDraftCards')).toBe(true);

  f.setFailKvWrite(false);
  const replacementKey = '30000000-0000-4000-8000-000000000001';
  const replaced = await f.service.handleRecords('gmail', {
    op: 'mutate',
    remove: [draftKey],
    upsert: {
      [replacementKey]: { account: 'acc-1', draftId: 'draft-1', callId: 'call-draft-new', state: 'draft', updatedAt: 500 },
    },
    protectedKey: replacementKey,
  }, () => true);
  expect(replaced.ok).toBe(true);
  expect(f.recordDoc('gmail')?.legacyKvCleaned).toBe(true);
  expect(f.kv()).toEqual({ accountNicknames: { 'acc-1': 'Work' } });

  const after = await f.service.handleRecords('gmail', { op: 'read' }, () => true);
  expect(after.ok).toBe(true);
  expect(after.records?.[draftKey]).toBeUndefined();
  expect(after.records?.[replacementKey]?.callId).toBe('call-draft-new');
  expect(after.records?.[pendingKey]?.state).toBe('pending');
  expect(after.records?.[legacyContinueKey]?.receipt).toEqual({ messageId: 'msg-3' });
});

it('pruning host records preserves drafts, pending writes, continuePending sent records, and legacy sent cards with live Continue buttons', async () => {
  const f = fixture({ recordLimits: { softMaxEntries: 4, softMaxBytes: 64 * 1024, hardMaxBytes: 256 * 1024 } });
  f.register('call-legacy-continue');
  await f.publish('call-legacy-continue', snapshot({ draftId: 'legacy-continue', key: '40000000-0000-4000-8000-000000000001' }));
  await f.service.handle('gmail', {
    callId: 'call-legacy-continue',
    statusOnly: { state: 'sent', status: 'Continue needed', continueLabel: 'Continue' },
  }, () => true);

  f.register('call-legacy-done');
  await f.publish('call-legacy-done', snapshot({ draftId: 'legacy-done', key: '40000000-0000-4000-8000-000000000002' }));
  await f.service.handle('gmail', {
    callId: 'call-legacy-done',
    statusOnly: { state: 'sent', status: 'Sent and continued' },
  }, () => true);

  const legacyContinueKey = '40000000-0000-4000-8000-000000000001';
  const legacyDoneKey = '40000000-0000-4000-8000-000000000002';
  const explicitContinueKey = '40000000-0000-4000-8000-000000000003';
  const settledSentKey = '40000000-0000-4000-8000-000000000004';
  const deletedKey = '40000000-0000-4000-8000-000000000005';
  const draftKey = '40000000-0000-4000-8000-000000000006';
  const pendingKey = '40000000-0000-4000-8000-000000000007';

  const result = await f.service.handleRecords('gmail', {
    op: 'mutate',
    upsert: {
      [legacyContinueKey]: { account: 'account', draftId: 'legacy-continue', callId: 'call-legacy-continue', state: 'sent', receipt: { id: 'r1' }, updatedAt: 1 },
      [legacyDoneKey]: { account: 'account', draftId: 'legacy-done', callId: 'call-legacy-done', state: 'sent', receipt: { id: 'r2' }, updatedAt: 2 },
      [explicitContinueKey]: { account: 'account', draftId: 'explicit-continue', callId: 'call-explicit', state: 'sent', continuePending: true, receipt: { id: 'r3' }, updatedAt: 3 },
      [settledSentKey]: { account: 'account', draftId: 'settled-sent', callId: 'call-settled', state: 'sent', continuePending: false, receipt: { id: 'r4' }, updatedAt: 4 },
      [deletedKey]: { account: 'account', draftId: 'deleted-draft', callId: 'call-deleted', state: 'deleted', updatedAt: 5 },
      [draftKey]: { account: 'account', draftId: 'live-draft', callId: 'call-draft', state: 'draft', updatedAt: 6 },
      [pendingKey]: { account: 'account', draftId: 'pending-draft', callId: 'call-pending', state: 'pending', updatedAt: 7 },
    },
    protectedKey: draftKey,
  }, () => true);
  expect(result.ok).toBe(true);

  const stored = (await f.service.handleRecords('gmail', { op: 'read' }, () => true)).records!;
  expect(stored[legacyContinueKey]?.continuePending).toBe(true);
  expect(stored[explicitContinueKey]?.continuePending).toBe(true);
  expect(stored[draftKey]?.state).toBe('draft');
  expect(stored[pendingKey]?.state).toBe('pending');
  expect(stored[legacyDoneKey]).toBeUndefined();
  expect(stored[settledSentKey]).toBeUndefined();
  expect(stored[deletedKey]).toBeUndefined();
});

it('enforces record terminal states, stale-owner checks, hard byte cap, and fails closed without leaking private fields', async () => {
  const f = fixture({ recordLimits: { softMaxEntries: 2, softMaxBytes: 512, hardMaxBytes: 700 } });
  const sentKey = '50000000-0000-4000-8000-000000000001';
  expect(await f.service.handleRecords('gmail', {
    op: 'mutate',
    upsert: {
      [sentKey]: { account: 'secret-acc@example.test', draftId: 'secret-draft-9', callId: 'call-1', state: 'sent', continuePending: true, updatedAt: 10 },
    },
  }, () => true)).toEqual({ ok: true });

  expect(await f.service.handleRecords('gmail', {
    op: 'mutate',
    upsert: {
      [sentKey]: { account: 'secret-acc@example.test', draftId: 'secret-draft-9', callId: 'call-1', state: 'draft', updatedAt: 20 },
    },
  }, () => true)).toEqual({ ok: false });

  expect(await f.service.handleRecords('gmail', {
    op: 'mutate',
    remove: [sentKey],
  }, () => true)).toEqual({ ok: false });

  expect(await f.service.handleRecords('gmail', { op: 'read' }, () => false)).toEqual({ ok: false });

  expect(await f.service.handleRecords('gmail', {
    op: 'mutate',
    upsert: {
      '50000000-0000-4000-8000-000000000002': {
        account: 'secret-acc@example.test', draftId: 'secret-draft-big', callId: 'call-2', state: 'draft',
        fingerprint: 'z'.repeat(600), updatedAt: 30,
      },
    },
  }, () => true)).toEqual({ ok: false });

  f.setFailRecordRead(true);
  expect(await f.service.handleRecords('gmail', { op: 'read' }, () => true)).toEqual({ ok: false });

  const serializedWarnings = JSON.stringify(f.warn.mock.calls);
  expect(serializedWarnings).not.toContain('secret-acc@example.test');
  expect(serializedWarnings).not.toContain('secret-draft-9');
  expect(serializedWarnings).not.toContain('secret-draft-big');
});

it('disk-backed createMailDraftRecordStore writes atomically, recovers from backup, fails closed on corruption, and removes cleanly', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-mail-records-'));
  onTestFinished(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = createMailDraftRecordStore({ getRootDir: () => dir });

  expect(store.readStrict('google-gmail')).toBeNull();
  const doc: MailDraftRecordDocument = {
    version: 1,
    migratedFromKv: true,
    legacyKvCleaned: true,
    records: {
      '60000000-0000-4000-8000-000000000001': {
        account: 'acc-1',
        draftId: 'draft-1',
        callId: 'call-1',
        state: 'draft',
        locator: { folder: 'Drafts', uid: 7 },
        updatedAt: 123,
      },
    },
  };
  store.write('google-gmail', doc);
  expect(store.readStrict('google-gmail')).toEqual(doc);

  const mainFile = path.join(dir, 'google-gmail.json');
  const backupFile = `${mainFile}.bak`;
  fs.renameSync(mainFile, backupFile);
  expect(store.readStrict('google-gmail')).toEqual(doc);
  expect(fs.existsSync(mainFile)).toBe(false);

  fs.writeFileSync(mainFile, '{not-json', 'utf8');
  expect(() => store.readStrict('google-gmail')).toThrow();

  store.remove('google-gmail');
  expect(fs.existsSync(mainFile)).toBe(false);
  expect(fs.existsSync(backupFile)).toBe(false);
  expect(() => store.readStrict('../escape')).toThrow();
});

it('skips full-session card scans on in-place mail updates and broadcasts new views before superseding', async () => {
  const f = fixture();
  f.register('first');
  f.register('second');
  const order: string[] = [];
  f.broadcast.mockImplementation(() => { order.push('broadcast'); });
  f.list.mockImplementation(async (session: string) => {
    order.push('list');
    return [...f.rows.values()].filter(r => r.sessionId === session);
  });
  expect((await f.publish('first')).ok).toBe(true);
  expect(order).toEqual(['broadcast', 'list']);

  f.list.mockClear();
  expect((await f.service.handle('gmail', {
    callId: 'first',
    statusOnly: { state: 'sending', status: 'Sending…' },
  }, () => true)).ok).toBe(true);
  expect(f.list).not.toHaveBeenCalled();

  expect((await f.publish('second')).ok).toBe(true);
  expect(f.list).toHaveBeenCalledTimes(1);
  expect(readMailCard(f.rows.get('first')!.html)?.supersededBy).toBe('second');
});
it('gives Send and Send now the sending text the card shows while the click is handled; older drafts stay valid', () => {
  const key = snapshot().key;
  const label = (html: string, action: string) =>
    new RegExp(`data-ghost-action="mail:${action}:${key}"[^>]*data-ghost-pending-label="([^"]*)"`).exec(html)?.[1];
  const draft = renderMailCard(snapshot({ sendingLabel: 'Sending…' }));
  expect(label(draft, 'send')).toBe('Sending…');
  expect(label(draft, 'delete')).toBeUndefined();
  const waiting = renderMailCard(snapshot({ state: 'sending', sendingLabel: 'Sending…',
    pendingSend: { deadline: 1, label: '{seconds}', cancelLabel: 'Undo', sendNowLabel: 'Send now' } }));
  expect(label(waiting, 'now')).toBe('Sending…');
  expect(label(waiting, 'cancel')).toBeUndefined();
  expect(readMailCard(draft)?.sendingLabel).toBe('Sending…');
  const older = renderMailCard(snapshot());
  expect(readMailCard(older)?.sendingLabel).toBeUndefined();
  expect(older).not.toContain('data-ghost-pending-label');
});

const stagedBucketName = () => typeof process.getuid === 'function'
  ? `cindy-card-mail-attachments-${process.getuid()}`
  : 'cindy-card-mail-attachments';
const stagedOwnerDir = (tempRoot: string) => path.join(tempRoot, stagedBucketName(), activeDataOwnerStorageKey(), activeProfileStorageKey());

it('removes staged attachment snapshots once a pending handoff is settled', async () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mail-cards-test-'));
  onTestFinished(() => fs.rmSync(tempRoot, { recursive: true, force: true }));
  const f = fixture({ tempDir: () => tempRoot });
  const dir = path.join(stagedOwnerDir(tempRoot), 'v1-123-11111111-1111-4111-8111-111111111111', 'session-1');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, '22222222-2222-4222-8222-222222222222.txt');
  fs.writeFileSync(file, 'bytes');
  const record = {
    account: 'account', draftId: 'draft', callId: 'call-1', state: 'draft' as const,
    pendingAttachments: [{ path: file, filename: 'staged.txt', bytes: 5 }],
  };
  expect(await f.service.handleRecords('gmail', { op: 'mutate', upsert: { key: record } }, () => true)).toEqual({ ok: true });
  expect(fs.existsSync(file)).toBe(true);
  expect(await f.service.handleRecords('gmail', {
    op: 'mutate',
    upsert: { key: { ...record, pendingAttachments: undefined } },
  }, () => true)).toEqual({ ok: true });
  expect(fs.existsSync(file)).toBe(false);
});

it('does not delete files outside the staging root or follow traversal paths', async () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mail-cards-test-'));
  onTestFinished(() => fs.rmSync(tempRoot, { recursive: true, force: true }));
  const f = fixture({ tempDir: () => tempRoot });
  const bucket = path.join(tempRoot, stagedBucketName());
  const victim = path.join(tempRoot, 'victim.txt');
  fs.mkdirSync(bucket, { recursive: true });
  fs.writeFileSync(victim, 'keep');
  const traversal = `${bucket}/v1-1-11111111-1111-4111-8111-111111111111/../../victim.txt`;
  const record = {
    account: 'account', draftId: 'draft', callId: 'call-1', state: 'draft' as const,
    pendingAttachments: [{ path: traversal }],
  };
  expect(await f.service.handleRecords('gmail', { op: 'mutate', upsert: { key: record } }, () => true)).toEqual({ ok: true });
  expect(await f.service.handleRecords('gmail', {
    op: 'mutate', upsert: { key: { ...record, pendingAttachments: undefined } },
  }, () => true)).toEqual({ ok: true });
  expect(fs.readFileSync(victim, 'utf8')).toBe('keep');
});

it('propagates pending attachment scan read failures', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mail-records-scan-'));
  onTestFinished(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, 'gmail.json'), '{not-json');
  const store = createMailDraftRecordStore({ getRootDir: () => dir });
  expect(() => store.listPendingAttachmentPaths?.()).toThrow();
});

it('includes backup-only pending attachment documents in scans and deduplicates keys', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mail-records-scan-'));
  onTestFinished(() => fs.rmSync(dir, { recursive: true, force: true }));
  const doc: MailDraftRecordDocument = {
    version: 1, migratedFromKv: true, legacyKvCleaned: true,
    records: {
      key: {
        account: 'account', draftId: 'draft', callId: 'call-1', state: 'draft',
        pendingAttachments: [{ path: '/tmp/x' }],
      },
    },
  };
  fs.writeFileSync(path.join(dir, 'gmail.json.bak'), JSON.stringify(doc));
  fs.writeFileSync(path.join(dir, 'other.json'), JSON.stringify({ ...doc, records: {} }));
  const store = createMailDraftRecordStore({ getRootDir: () => dir });
  expect([...store.listPendingAttachmentPaths!()]).toEqual(['/tmp/x']);
});

it('rejects symlinked and mixed-separator staged attachment paths', async () => {
  if (path.sep !== '/') return;
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mail-cards-test-'));
  onTestFinished(() => fs.rmSync(tempRoot, { recursive: true, force: true }));
  const f = fixture({ tempDir: () => tempRoot });
  const victim = path.join(tempRoot, 'victim.txt');
  fs.writeFileSync(victim, 'keep');
  const holder = path.join(tempRoot, 'holder');
  fs.mkdirSync(holder);
  const weird = path.join(holder, 'cindy-card-mail-attachments\\v1-1-11111111-1111-4111-8111-111111111111\\s\\22222222-2222-4222-8222-222222222222.txt');
  fs.symlinkSync(victim, weird);
  const record = {
    account: 'account', draftId: 'draft', callId: 'call-1', state: 'draft' as const,
    pendingAttachments: [{ path: weird }],
  };
  expect(await f.service.handleRecords('gmail', { op: 'mutate', upsert: { key: record } }, () => true)).toEqual({ ok: true });
  expect(await f.service.handleRecords('gmail', {
    op: 'mutate', upsert: { key: { ...record, pendingAttachments: undefined } },
  }, () => true)).toEqual({ ok: true });
  expect(fs.readFileSync(victim, 'utf8')).toBe('keep');
});

it('only deletes staged files anchored to the configured private bucket and keeps symlink targets', async () => {
  if (path.sep !== '/') return;
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mail-cards-test-'));
  const otherRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mail-cards-other-'));
  onTestFinished(() => fs.rmSync(tempRoot, { recursive: true, force: true }));
  onTestFinished(() => fs.rmSync(otherRoot, { recursive: true, force: true }));
  const f = fixture({ tempDir: () => tempRoot });
  const rootName = 'v1-123-11111111-1111-4111-8111-111111111111';
  const fileName = '22222222-2222-4222-8222-222222222222.txt';
  const otherDir = path.join(otherRoot, stagedBucketName(), activeDataOwnerStorageKey(), rootName, 'session-1');
  fs.mkdirSync(otherDir, { recursive: true });
  const otherFile = path.join(otherDir, fileName);
  fs.writeFileSync(otherFile, 'outside');
  const otherOwnerFile = path.join(tempRoot, stagedBucketName(), 'another-owner', rootName, 'session-1', fileName);
  fs.mkdirSync(path.dirname(otherOwnerFile), { recursive: true });
  fs.writeFileSync(otherOwnerFile, 'other-owner');
  const otherProfileFile = path.join(tempRoot, stagedBucketName(), activeDataOwnerStorageKey(), 'another-profile', rootName, 'session-1', fileName);
  fs.mkdirSync(path.dirname(otherProfileFile), { recursive: true });
  fs.writeFileSync(otherProfileFile, 'other-profile');
  const dir = path.join(stagedOwnerDir(tempRoot), rootName, 'session-1');
  fs.mkdirSync(dir, { recursive: true });
  const victim = path.join(tempRoot, 'victim.txt');
  fs.writeFileSync(victim, 'keep');
  const linked = path.join(dir, fileName);
  fs.symlinkSync(victim, linked);
  const record = {
    account: 'account', draftId: 'draft', callId: 'call-1', state: 'draft' as const,
    pendingAttachments: [{ path: otherFile }, { path: otherOwnerFile }, { path: otherProfileFile }, { path: linked }],
  };
  expect(await f.service.handleRecords('gmail', { op: 'mutate', upsert: { key: record } }, () => true)).toEqual({ ok: true });
  expect(await f.service.handleRecords('gmail', {
    op: 'mutate', upsert: { key: { ...record, pendingAttachments: undefined } },
  }, () => true)).toEqual({ ok: true });
  expect(fs.readFileSync(otherFile, 'utf8')).toBe('outside');
  expect(fs.readFileSync(otherOwnerFile, 'utf8')).toBe('other-owner');
  expect(fs.readFileSync(otherProfileFile, 'utf8')).toBe('other-profile');
  expect(fs.readFileSync(victim, 'utf8')).toBe('keep');
});

it('keeps staged files still referenced by another plugin record', async () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mail-cards-test-'));
  onTestFinished(() => fs.rmSync(tempRoot, { recursive: true, force: true }));
  const f = fixture({ tempDir: () => tempRoot });
  const dir = path.join(stagedOwnerDir(tempRoot), 'v1-123-11111111-1111-4111-8111-111111111111', 'session-1');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, '22222222-2222-4222-8222-222222222222.txt');
  fs.writeFileSync(file, 'bytes');
  const gmail = {
    account: 'account', draftId: 'draft', callId: 'call-1', state: 'draft' as const,
    pendingAttachments: [{ path: file }],
  };
  const qq = { ...gmail, callId: 'call-2' };
  expect(await f.service.handleRecords('gmail', { op: 'mutate', upsert: { key: gmail } }, () => true)).toEqual({ ok: true });
  expect(await f.service.handleRecords('qq', { op: 'mutate', upsert: { key: qq } }, () => true)).toEqual({ ok: true });
  expect(await f.service.handleRecords('gmail', {
    op: 'mutate', upsert: { key: { ...gmail, pendingAttachments: undefined } },
  }, () => true)).toEqual({ ok: true });
  expect(fs.existsSync(file)).toBe(true);
  expect(await f.service.handleRecords('qq', {
    op: 'mutate', upsert: { key: { ...qq, pendingAttachments: undefined } },
  }, () => true)).toEqual({ ok: true });
  expect(fs.existsSync(file)).toBe(false);
});

it('reclaims validated staged snapshots when uninstall removes their plugin records', () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mail-cards-test-'));
  const recordsRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mail-records-test-'));
  onTestFinished(() => fs.rmSync(tempRoot, { recursive: true, force: true }));
  onTestFinished(() => fs.rmSync(recordsRoot, { recursive: true, force: true }));
  const dir = path.join(stagedOwnerDir(tempRoot), 'v1-123-11111111-1111-4111-8111-111111111111', 'session-1');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, '22222222-2222-4222-8222-222222222222.txt');
  fs.writeFileSync(file, 'bytes');
  const store = createMailDraftRecordStore({ getRootDir: () => recordsRoot, stagedTempDir: () => tempRoot });
  const record = {
    account: 'account', draftId: 'draft', callId: 'call-1', state: 'draft' as const,
    pendingAttachments: [{ path: file }],
  };
  const doc = { version: 1 as const, migratedFromKv: true, legacyKvCleaned: true, records: { 'key': record } };
  store.write('gmail', doc);
  store.write('qq', doc);
  store.remove('gmail');
  expect(fs.existsSync(file)).toBe(true);
  store.remove('qq');
  expect(fs.existsSync(file)).toBe(false);
});

it('keeps staged snapshots referenced with different filename casing', async () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mail-cards-test-'));
  const recordsRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mail-records-test-'));
  onTestFinished(() => fs.rmSync(tempRoot, { recursive: true, force: true }));
  onTestFinished(() => fs.rmSync(recordsRoot, { recursive: true, force: true }));
  const f = fixture({ tempDir: () => tempRoot });
  const dir = path.join(stagedOwnerDir(tempRoot), 'v1-123-11111111-1111-4111-8111-111111111111', 'session-1');
  fs.mkdirSync(dir, { recursive: true });
  const upperPath = path.join(dir, 'AAAAAAAA-2222-4222-8222-222222222222.txt');
  const lowerPath = path.join(dir, 'aaaaaaaa-2222-4222-8222-222222222222.txt');
  fs.writeFileSync(upperPath, 'bytes');
  const qq = {
    account: 'account', draftId: 'draft', callId: 'call-2', state: 'draft' as const,
    pendingAttachments: [{ path: lowerPath }],
  };
  const gmail = { ...qq, callId: 'call-1', pendingAttachments: [{ path: upperPath }] };
  expect(await f.service.handleRecords('qq', { op: 'mutate', upsert: { key: qq } }, () => true)).toEqual({ ok: true });
  expect(await f.service.handleRecords('gmail', { op: 'mutate', upsert: { key: gmail } }, () => true)).toEqual({ ok: true });
  expect(await f.service.handleRecords('gmail', {
    op: 'mutate', upsert: { key: { ...gmail, pendingAttachments: undefined } },
  }, () => true)).toEqual({ ok: true });
  expect(fs.existsSync(upperPath)).toBe(true);
  const store = createMailDraftRecordStore({ getRootDir: () => recordsRoot, stagedTempDir: () => tempRoot });
  const doc = (record: typeof gmail) => ({ version: 1 as const, migratedFromKv: true, legacyKvCleaned: true, records: { key: record } });
  store.write('qq', doc(qq));
  store.write('gmail', doc(gmail));
  store.remove('gmail');
  expect(fs.existsSync(upperPath)).toBe(true);
});

it('skips the owner-wide pending-reference scan when no staged removal candidates exist', async () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mail-cards-test-'));
  onTestFinished(() => fs.rmSync(tempRoot, { recursive: true, force: true }));
  let scans = 0;
  const f = fixture({ tempDir: () => tempRoot, onPendingScan: () => { scans += 1; } });
  const dir = path.join(stagedOwnerDir(tempRoot), 'v1-123-11111111-1111-4111-8111-111111111111', 'session-1');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, '22222222-2222-4222-8222-222222222222.txt');
  fs.writeFileSync(file, 'bytes');
  const base = { account: 'account', draftId: 'draft', callId: 'call-1', state: 'draft' as const };
  expect(await f.service.handleRecords('gmail', { op: 'mutate', upsert: { key: base } }, () => true)).toEqual({ ok: true });
  expect(scans).toBe(0);
  const withPending = { ...base, pendingAttachments: [{ path: file }] };
  expect(await f.service.handleRecords('gmail', { op: 'mutate', upsert: { key: withPending } }, () => true)).toEqual({ ok: true });
  expect(scans).toBe(0);
  expect(await f.service.handleRecords('gmail', { op: 'mutate', upsert: { key: base } }, () => true)).toEqual({ ok: true });
  expect(scans).toBe(1);
  expect(fs.existsSync(file)).toBe(false);
});

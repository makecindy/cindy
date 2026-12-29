import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, expect, it, vi } from 'vitest';
import type { BlueBubblesState } from '@cindy/im';
import { BlueBubblesReceipts } from '../../../../../../../packages/lizi-im/src/bluebubbles/state';
import { blueBubblesStateStorage } from '../storage';

const h = vi.hoisted(() => ({ directory: '' }));
vi.mock('../../../appSessionState.js', () => ({ ownerScopedUserDataPath: (...parts: string[]) => path.join(h.directory, ...parts) }));
h.directory = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-imessage-receipts-'));
afterAll(() => fs.rmSync(h.directory, { recursive: true, force: true }));

it('preserves 11002 existing receipts, new confirmations and uncertain sends across reopen and a torn append', () => {
  const storage = blueBubblesStateStorage('0123456789ab');
  const initial: BlueBubblesState = { version: 1, activatedAt: 1, cursors: { owner: 500 }, inbox: {}, outbox: {} };
  for (let i = 0; i < 11002; i++) initial.inbox[`msg-${i}`] = { receivedAt: i + 1, state: 'accepted' };
  initial.chatActivatedAt = { 'any;-;new@example.test': 12000 };
  storage.write(initial);
  storage.update!({ kind: 'inbox', id: 'new', value: { receivedAt: 12000, state: 'dispatching' } });
  const stop = { receivedAt: 12001, state: 'accepted' as const,
    stop: { chatId: 'owner', sentAt: 12001, before: ['unverified-guid'] } };
  storage.update!({ kind: 'inbox', id: 'stop', value: stop });
  storage.update!({ kind: 'outbox', id: 'outgoing', value: { chatId: 'owner', state: 'unknown' } });
  const file = path.join(h.directory, 'imessage', '0123456789ab.json.journal');
  fs.appendFileSync(file, '{"kind":"inbox"');
  const reopened = blueBubblesStateStorage('0123456789ab');
  const restored = reopened.read()!;
  expect(Object.keys(restored.inbox)).toHaveLength(11004);
  expect(restored.inbox['msg-11001']).toEqual(initial.inbox['msg-11001']);
  expect(restored.inbox.new.state).toBe('dispatching');
  expect(restored.inbox.stop).toEqual(stop);
  expect(restored.outbox.outgoing.state).toBe('unknown');
  expect(restored.cursors).toEqual({ owner: 500 });
  expect(restored.chatActivatedAt).toEqual(initial.chatActivatedAt);
  reopened.update!({ kind: 'inbox', id: 'new', value: { receivedAt: 12000, state: 'accepted' } });
  expect(blueBubblesStateStorage('0123456789ab').read()!.inbox.new.state).toBe('accepted');
});

it.each([false, true])('recovers from partial ENOSPC before accepting another append (rollback fails: %s)', rollbackFails => {
  const id = rollbackFails ? '0123456789ad' : '0123456789ac';
  const storage = blueBubblesStateStorage(id);
  storage.write({ version: 1, activatedAt: 1, cursors: { owner: 500 }, inbox: {
    previous: { receivedAt: 1, state: 'accepted' },
  }, outbox: {} });
  const journal = path.join(h.directory, 'imessage', `${id}.json.journal`);
  const before = fs.readFileSync(journal, 'utf8');
  const write = fs.writeFileSync;
  const ftruncate = fs.ftruncateSync;
  let appendFd: number | undefined;
  const diskFull = Object.assign(new Error('test disk full'), { code: 'ENOSPC' });
  const append = vi.spyOn(fs, 'writeFileSync').mockImplementationOnce((file, data) => {
    if (typeof file === 'number') appendFd = file;
    write(file, Buffer.from(String(data)).subarray(0, 12));
    throw diskFull;
  });
  const truncate = vi.spyOn(fs, 'ftruncateSync').mockImplementation((fd, length) => {
    if (rollbackFails) throw Object.assign(new Error('test rollback failed'), { code: 'EIO' });
    if (fd === appendFd) throw Object.assign(new Error('append handle cannot truncate'), { code: 'EPERM' });
    ftruncate(fd, length);
  });
  const next = { kind: 'inbox' as const, id: 'next', value: { receivedAt: 3, state: 'pending' as const } };
  try {
    expect(() => storage.update!({ kind: 'inbox', id: 'failed', value: { receivedAt: 2, state: 'pending' } })).toThrow(diskFull);
    if (rollbackFails) {
      const broken = fs.readFileSync(journal, 'utf8');
      expect(() => storage.update!(next)).toThrow('BLUEBUBBLES_RECEIPT_JOURNAL_NEEDS_REPAIR');
      expect(fs.readFileSync(journal, 'utf8')).toBe(broken);
      expect(storage.read()!.inbox.failed).toBeUndefined();
    } else {
      expect(fs.readFileSync(journal, 'utf8')).toBe(before);
    }
    storage.update!(next);
    const restored = blueBubblesStateStorage(id).read()!;
    expect(restored.inbox).toEqual({ previous: { receivedAt: 1, state: 'accepted' }, next: next.value });
    expect(restored.cursors).toEqual({ owner: 500 });
  } finally { append.mockRestore(); truncate.mockRestore(); }
});

it('keeps fsynced inbox, stop boundary, pending order and discards failed activateChats when snapshot fails before replace', () => {
  const id = '0123456789ae';
  const file = path.join(h.directory, 'imessage', `${id}.json`);
  const storage = blueBubblesStateStorage(id);
  const receipts = new BlueBubblesReceipts(storage, 1000);
  expect(receipts.receive('msg-a0', 1500)).toBe(true);
  expect(receipts.receive('msg-a', 2000)).toBe(true);
  receipts.rememberStop('msg-a', 'chat-1', 2000);
  const diskFull = Object.assign(new Error('test snapshot replace enospc'), { code: 'ENOSPC' });
  const realRename = fs.renameSync;
  const renameSpy = vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
    if (String(from).startsWith(`${file}.`) && String(to) === file) throw diskFull;
    return realRename(from, to);
  });
  try {
    expect(() => receipts.activateChats(['chat-fail'], 5000)).toThrow(diskFull);
  } finally {
    renameSpy.mockRestore();
  }
  expect(receipts.receive('msg-b', 3000)).toBe(true);
  for (let i = 1; i <= 997; i++) receipts.setCursor('chat-1', 3000 + i);
  const reopened = new BlueBubblesReceipts(blueBubblesStateStorage(id), 9999);
  expect(Object.keys(reopened.snapshot().inbox)).toEqual(['msg-a0', 'msg-a', 'msg-b']);
  expect(reopened.pendingGuids()).toEqual(['msg-a0', 'msg-a', 'msg-b']);
  expect(reopened.wasStopped('msg-a0', 'chat-1', 2000)).toBe(true);
  expect(reopened.wasStopped('msg-a', 'chat-1', 2000)).toBe(false);
  expect(reopened.wasStopped('msg-b', 'chat-1', 2000)).toBe(false);
  expect(reopened.activatedAtFor('chat-fail')).toBe(1000);
  expect(reopened.snapshot().chatActivatedAt?.['chat-fail']).toBeUndefined();
  expect(reopened.cursor('chat-1')).toBe(3997);
});

it('keeps confirmedSend consistent without resending when 1000th auto-checkpoint fails, while direct append ENOSPC still throws and blocks until repair', () => {
  const id = '0123456789af';
  const file = path.join(h.directory, 'imessage', `${id}.json`);
  const storage = blueBubblesStateStorage(id);
  const receipts = new BlueBubblesReceipts(storage, 1000);
  receipts.outgoing('out-1', { chatId: 'chat-1', state: 'sending' });
  for (let i = 1; i <= 998; i++) receipts.setCursor('chat-1', 1000 + i);
  const diskFull = Object.assign(new Error('test auto checkpoint enospc'), { code: 'ENOSPC' });
  const realOpen = fs.openSync;
  let autoCheckpointFailed = false;
  const openSpy = vi.spyOn(fs, 'openSync').mockImplementation((target, flags, mode) => {
    if (String(target).startsWith(`${file}.`) && String(target).endsWith('.tmp')) {
      autoCheckpointFailed = true;
      throw diskFull;
    }
    return realOpen(target, flags, mode);
  });
  try {
    receipts.outgoing('out-1', { chatId: 'chat-1', state: 'sent', messageId: 'bb-msg-1' });
  } finally {
    openSpy.mockRestore();
  }
  expect(autoCheckpointFailed).toBe(true);
  receipts.activateChats(['chat-2'], 5000);
  const reopenedStorage = blueBubblesStateStorage(id);
  const reopened = new BlueBubblesReceipts(reopenedStorage, 9999);
  expect(reopened.confirmedSend('out-1', 'chat-1')).toBe('bb-msg-1');
  expect(reopened.hasSentMessage('chat-1', 'bb-msg-1')).toBe(true);
  expect(reopened.uncertainCounts(new Set(), new Set()).uncertainSends).toBe(0);
  reopened.outgoing('out-1', { chatId: 'chat-1', state: 'sending' });
  expect(reopened.confirmedSend('out-1', 'chat-1')).toBe('bb-msg-1');

  const realWrite = fs.writeFileSync;
  const appendFail = Object.assign(new Error('test append enospc'), { code: 'ENOSPC' });
  const writeSpy = vi.spyOn(fs, 'writeFileSync').mockImplementationOnce((target, data) => {
    realWrite(target, Buffer.from(String(data)).subarray(0, 10));
    throw appendFail;
  });
  const truncateSpy = vi.spyOn(fs, 'ftruncateSync').mockImplementationOnce(() => {
    throw Object.assign(new Error('test truncate failed'), { code: 'EIO' });
  });
  try {
    expect(() => reopenedStorage.update!({ kind: 'inbox', id: 'enospc-fail', value: { receivedAt: 7000, state: 'pending' } })).toThrow(appendFail);
    expect(() => reopenedStorage.update!({ kind: 'inbox', id: 'still-blocked', value: { receivedAt: 7001, state: 'pending' } })).toThrow('BLUEBUBBLES_RECEIPT_JOURNAL_NEEDS_REPAIR');
    expect(reopenedStorage.read()!.inbox['enospc-fail']).toBeUndefined();
    reopenedStorage.update!({ kind: 'inbox', id: 'after-repair', value: { receivedAt: 7002, state: 'accepted' } });
    expect(blueBubblesStateStorage(id).read()!.inbox['after-repair']?.state).toBe('accepted');
  } finally {
    writeSpy.mockRestore();
    truncateSpy.mockRestore();
  }
});

it('ignores stale legacy journal lines after failed journal clear across two restarts while preserving legacy replay and missing-checkpoint rejection', () => {
  const missingId = '0123456789b0';
  fs.mkdirSync(path.join(h.directory, 'imessage'), { recursive: true });
  fs.writeFileSync(path.join(h.directory, 'imessage', `${missingId}.json.journal`), `${JSON.stringify({ kind: 'cursor', id: 'chat-1', value: 10 })}\n`);
  expect(() => blueBubblesStateStorage(missingId).read()).toThrow('BLUEBUBBLES_RECEIPT_CHECKPOINT_MISSING');

  const replayId = '0123456789b1';
  const replayBase: BlueBubblesState = {
    version: 1,
    activatedAt: 1000,
    cursors: { 'chat-1': 100 },
    inbox: {},
    outbox: { 'out-1': { chatId: 'chat-1', state: 'sending' } },
  };
  fs.writeFileSync(path.join(h.directory, 'imessage', `${replayId}.json`), JSON.stringify(replayBase));
  fs.writeFileSync(
    path.join(h.directory, 'imessage', `${replayId}.json.journal`),
    `${JSON.stringify({ kind: 'inbox', id: 'legacy-1', value: { receivedAt: 150, state: 'accepted' } })}\n`
      + `${JSON.stringify({ kind: 'cursor', id: 'chat-1', value: 120 })}\n`
      + '{"kind":"inbox","id":"torn"',
  );
  const firstOpen = blueBubblesStateStorage(replayId).read()!;
  expect(firstOpen.inbox['legacy-1']?.state).toBe('accepted');
  expect(firstOpen.cursors['chat-1']).toBe(120);

  const staleId = '0123456789b2';
  const staleFile = path.join(h.directory, 'imessage', `${staleId}.json`);
  const staleJournal = `${staleFile}.journal`;
  fs.writeFileSync(staleFile, JSON.stringify(replayBase));
  fs.writeFileSync(
    staleJournal,
    `${JSON.stringify({ kind: 'cursor', id: 'chat-1', value: 110 })}\n`
      + `${JSON.stringify({ kind: 'outbox', id: 'out-1', value: { chatId: 'chat-1', state: 'sending' } })}\n`
      + '{"kind":"inbox","id":"torn"',
  );
  const storage = blueBubblesStateStorage(staleId);
  const clearFail = Object.assign(new Error('test journal clear enospc'), { code: 'ENOSPC' });
  const realOpen = fs.openSync;
  let clearAttempts = 0;
  const openSpy = vi.spyOn(fs, 'openSync').mockImplementation((target, flags, mode) => {
    if (String(target).startsWith(`${staleJournal}.`) && String(target).endsWith('.tmp')) {
      clearAttempts += 1;
      throw clearFail;
    }
    return realOpen(target, flags, mode);
  });
  try {
    storage.write({
      version: 1,
      activatedAt: 1000,
      cursors: { 'chat-1': 200 },
      inbox: {},
      outbox: { 'out-1': { chatId: 'chat-1', state: 'sent', messageId: 'bb-sent-1' } },
    });
    expect(clearAttempts).toBeGreaterThan(0);
    expect(fs.readFileSync(staleJournal, 'utf8')).toContain('"state":"sending"');
    storage.update!({ kind: 'inbox', id: 'after-clear-fail', value: { receivedAt: 3000, state: 'accepted' } });
  } finally {
    openSpy.mockRestore();
  }

  for (let restart = 0; restart < 2; restart++) {
    const reopened = new BlueBubblesReceipts(blueBubblesStateStorage(staleId), 9999);
    expect(reopened.confirmedSend('out-1', 'chat-1')).toBe('bb-sent-1');
    expect(reopened.hasSentMessage('chat-1', 'bb-sent-1')).toBe(true);
    expect(reopened.cursor('chat-1')).toBe(200);
    expect(reopened.snapshot().inbox['after-clear-fail']?.state).toBe('accepted');
    expect(reopened.uncertainCounts(new Set(), new Set()).uncertainSends).toBe(0);
  }
});

it.each([
  { epoch: 0, failRepair: false, id: '0123456789b3' },
  { epoch: 7, failRepair: false, id: '0123456789b4' },
  { epoch: 0, failRepair: true, id: '0123456789b6' },
  { epoch: 7, failRepair: true, id: '0123456789b7' },
])('keeps receipts after a torn-tail checkpoint fails (epoch $epoch, first repair fails: $failRepair)', ({ epoch, failRepair, id }) => {
  const file = path.join(h.directory, 'imessage', `${id}.json`);
  const journal = `${file}.journal`;
  const initial: BlueBubblesState = { version: 1, activatedAt: 1000, cursors: {}, inbox: {}, outbox: {} };
  const accepted = { kind: 'inbox', id: '回执-1', value: { receivedAt: 1500, state: 'accepted' } };
  const record = epoch === 0 ? accepted : { epoch, update: accepted };
  const completeLine = `${JSON.stringify(record)}\n`;
  const tornJournal = completeLine + '{"kind":"inbox"';
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(epoch === 0 ? initial : { ...initial, epoch }));
  fs.writeFileSync(journal, tornJournal);

  const storage = blueBubblesStateStorage(id);
  const diskFull = Object.assign(new Error('test torn-tail checkpoint enospc'), { code: 'ENOSPC' });
  const realRename = fs.renameSync;
  let snapshotReplaceAttempts = 0;
  const rename = vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
    if (String(from).startsWith(`${file}.`) && String(to) === file) {
      snapshotReplaceAttempts += 1;
      throw diskFull;
    }
    return realRename(from, to);
  });
  try {
    expect(storage.read()!.inbox).toEqual({ [accepted.id]: accepted.value });
    expect(snapshotReplaceAttempts).toBe(1);
    expect(fs.readFileSync(journal, 'utf8')).toBe(tornJournal);
  } finally {
    rename.mockRestore();
  }

  const appendSent = () => storage.update!({
    kind: 'outbox', id: 'out-1', value: { chatId: 'chat-1', state: 'sent', messageId: 'bb-sent-1' },
  });
  if (failRepair) {
    const repairError = Object.assign(new Error('test tail truncate failed'), { code: 'EIO' });
    const truncate = vi.spyOn(fs, 'ftruncateSync').mockImplementationOnce(() => { throw repairError; });
    try {
      expect(appendSent).toThrow(repairError);
      expect(fs.readFileSync(journal, 'utf8')).toBe(tornJournal);
    } finally {
      truncate.mockRestore();
    }
  }
  appendSent();
  const reopened = new BlueBubblesReceipts(blueBubblesStateStorage(id), 9999);
  expect(reopened.snapshot().inbox).toEqual({ [accepted.id]: accepted.value });
  expect(reopened.confirmedSend('out-1', 'chat-1')).toBe('bb-sent-1');
  expect(reopened.hasSentMessage('chat-1', 'bb-sent-1')).toBe(true);
  expect(fs.readFileSync(journal, 'utf8').split('\n')[0]).toBe(completeLine.trimEnd());
});

it('rejects a malformed complete journal line before the first current-epoch record', () => {
  const id = '0123456789b5';
  const file = path.join(h.directory, 'imessage', `${id}.json`);
  const journal = `${file}.journal`;
  const epoch = 1;
  const current = { epoch, update: { kind: 'cursor', id: 'chat-1', value: 200 } };
  const corruptJournal = '{"kind":"inbox"\n' + JSON.stringify(current) + '\n';
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ version: 1, activatedAt: 1000, cursors: {}, inbox: {}, outbox: {}, epoch }));
  fs.writeFileSync(journal, corruptJournal);
  expect(() => blueBubblesStateStorage(id).read()).toThrow(SyntaxError);
  expect(fs.readFileSync(journal, 'utf8')).toBe(corruptJournal);
});

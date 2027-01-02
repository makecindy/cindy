import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';

import { tx } from '../tx.js';
import { WECHAT_OUTBOX_AGE_LIMIT_MS, WECHAT_OUTBOX_ATTEMPT_LIMIT } from '../../../client/tx/types.js';

const HASH = 'a'.repeat(64);
const HASH_VIDEO = 'b'.repeat(64);
const CONTEXT = {
  nonce: Buffer.alloc(12, 1).toString('base64'),
  ciphertext: Buffer.from('encrypted-context').toString('base64'),
  tag: Buffer.alloc(16, 2).toString('base64'),
};

const databases: Database.Database[] = [];
const tempDirs: string[] = [];

afterEach(() => {
  for (const db of databases.splice(0)) db.close();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('WeChat reliable worker transactions', () => {
  it.each(['delivery pump', 'restart'])('records a queued image expiry once during %s', (sweep) => {
    const db = createDb();
    const bindingEpoch = 'epoch-1';
    activate(db, bindingEpoch, null);
    const queued = message('queued', 'platform-image', 'session-1');
    commitBatch(db, {
      messages: [message('first', 'platform-first', 'session-1'), queued],
      mediaBlobs: [{ hash: HASH, ext: '.png', mimeType: 'image/png', bytes: 4,
        isCache: true, createdAt: 100, lastAccessAt: 100 }],
      mediaRefs: [{ id: 'queued-image', hash: HASH, taskId: 'queued', label: 'image', createdAt: 100 }],
    });
    expect(lease(db, bindingEpoch, 200)).toMatchObject({ id: 'first' });
    runTx(db, 'wechatMarkAccepted', { bindingEpoch, taskId: 'first' });
    db.prepare("UPDATE sessions SET list_preview = 'cached', list_preview_role = 'user', list_message_count = 1").run();
    const now = queued.expiresAt;
    expect(lease(db, bindingEpoch, now - 1)).toBeNull();
    expect(count(db, 'media_refs')).toBe(1);
    const restart = { bindingEpoch, now, errorCode: 'PROCESS_RESTARTED', expiryNotice: 'Please resend.' };
    if (sweep === 'restart') runTx(db, 'wechatStopAll', restart);
    else expect(runTx(db, 'wechatExpirePendingTasks', restart)).toMatchObject({ nextExpiryAt: null });
    expect(lease(db, bindingEpoch, now)).toBeNull();
    expect(readTaskStatus(db, 'queued')).toBe('expired');
    expect(count(db, 'media_refs')).toBe(0);
    const receipt = db.prepare('SELECT id, client_id, task_id, text FROM wechat_outbox').get() as
      { id: string; client_id: string; task_id: string; text: string };
    expect(receipt.task_id).toBe('queued');
    expect(db.prepare('SELECT list_preview, list_preview_role, list_message_count FROM sessions ORDER BY id').raw().all())
      .toEqual([[null, null, null], ['cached', 'user', 1]]);
    expect(db.prepare('SELECT session_id, content FROM messages').all()).toEqual([
      { session_id: 'session-1', content: JSON.stringify(receipt.text) },
    ]);
    if (sweep === 'delivery pump') {
      expect(readTaskStatus(db, 'first')).toBe('accepted_running');
      runTx(db, 'wechatCommitTerminal', { bindingEpoch, taskId: 'first', now,
        outbox: [{ ...outbox('first-error', 'first-client', 0, 'First turn failed'), kind: 'error' }] });
      runTx(db, 'wechatMarkOutboxDelivered', { bindingEpoch, outboxId: 'first-error', deliveredAt: now });
      expect(readTaskStatus(db, 'first')).toBe('completed');
    }
    db.prepare("UPDATE wechat_outbox SET status = 'sending' WHERE id = ?").run(receipt.id);
    runTx(db, 'wechatStopAll', restart);
    expect(db.prepare("SELECT client_id, status FROM wechat_outbox WHERE task_id = 'queued'").all())
      .toEqual([{ client_id: receipt.client_id, status: 'pending' }]);
    runTx(db, 'wechatMarkOutboxDelivered', { bindingEpoch, outboxId: receipt.id, deliveredAt: now });
    expect(lease(db, bindingEpoch, now + 1)).toBeNull();
    expect(readTaskStatus(db, 'queued')).toBe('expired');
    expect(count(db, 'messages')).toBe(1);
  });

  it('does not create expiry notices during stale binding recovery', () => {
    const db = createDb();
    activate(db, 'old', null);
    commitBatch(db, { bindingEpoch: 'old', messages: [message('old-image', 'platform', 'session-1')] });
    activate(db, 'new', 'old');
    runTx(db, 'wechatStopAll', { bindingEpoch: 'old', now: 2_000_000,
      errorCode: 'PROCESS_RESTARTED', expiryNotice: 'Please resend.' });
    expect(lease(db, 'new', 2_000_000)).toBeNull();
    expect(count(db, 'messages')).toBe(0);
    expect(count(db, 'wechat_outbox')).toBe(0);
  });

  it('settles an empty final outbox item without replaying the accepted task', () => {
    const db = createDb();
    activate(db, 'epoch-1', null);
    commitBatch(db, {
      bindingEpoch: 'epoch-1', expectedCursor: '', nextCursor: 'cursor-1',
      messages: [message('task-1', 'platform-1', 'session-1')],
    });
    lease(db, 'epoch-1', 200);
    runTx(db, 'wechatMarkAccepted', { bindingEpoch: 'epoch-1', taskId: 'task-1' });
    const terminal = { bindingEpoch: 'epoch-1', taskId: 'task-1', now: 300,
      outbox: [outbox('empty-final', 'client-empty', 0, '')] };
    expect(runTx(db, 'wechatCommitTerminal', terminal)).toEqual({ committed: true, alreadyCommitted: false });
    expect(runTx(db, 'wechatMarkOutboxDelivered', {
      bindingEpoch: 'epoch-1', outboxId: 'empty-final', deliveredAt: 301,
    })).toEqual({ changed: true, taskId: 'task-1', taskCompleted: true });
    expect(readTaskStatus(db, 'task-1')).toBe('completed');
    expect(runTx(db, 'wechatCommitTerminal', terminal)).toEqual({ committed: true, alreadyCommitted: true });
    expect(count(db, 'wechat_outbox')).toBe(1);
  });
  it('leases messages received together in the order they were sent', () => {
    const db = createDb();
    activate(db, 'epoch-1', null);
    const batch = (cursor: string, receivedAt: number, items: Array<[id: string, seq: number, text?: string]>) =>
      commitBatch(db, {
        expectedCursor: cursor,
        nextCursor: `${cursor}+`,
        messages: items.map(([id, platformSeq, text = id]) => ({
          ...message(id, `platform-${id}`, 'session-1'),
          platformSeq,
          receivedAt,
          payloadJson: JSON.stringify({ text }),
        })),
      });
    batch('', 100, [['c', 501], ['b', 502], ['a', 503], ['0-stop', 504, '/stop']]);
    batch('+', 101, [['later', 1]]);

    const order: string[] = [];
    for (let now = 200; now < 210; now += 1) {
      const task = lease(db, 'epoch-1', now) as { id: string } | null;
      if (!task) break;
      order.push(task.id);
      db.prepare("UPDATE wechat_inbox SET status = 'completed' WHERE id = ?").run(task.id);
    }
    expect(order).toEqual(['0-stop', 'c', 'b', 'a', 'later']);
  });

  it('uses binding epoch and cursor CAS to reject stale callbacks', () => {
    const db = createDb();

    expect(activate(db, 'epoch-1', null)).toEqual({
      activated: true,
      previousActiveEpoch: null,
      activeBindingEpoch: 'epoch-1',
    });
    expect(activate(db, 'epoch-2', null)).toEqual({
      activated: false,
      previousActiveEpoch: 'epoch-1',
      activeBindingEpoch: 'epoch-1',
    });
    expect(activate(db, 'epoch-2', 'epoch-1')).toEqual({
      activated: true,
      previousActiveEpoch: 'epoch-1',
      activeBindingEpoch: 'epoch-2',
    });
    expect(
      runTx(db, 'wechatCloseBindingEpoch', {
        bindingEpoch: 'epoch-1',
        now: 101,
      }),
    ).toEqual({ closed: true });

    expect(
      commitBatch(db, {
        bindingEpoch: 'epoch-1',
        expectedCursor: '',
        nextCursor: 'stale',
        messages: [message('stale-task', 'stale-platform', 'session-1')],
      }),
    ).toEqual({
      committed: false,
      reason: 'stale-epoch',
      activeBindingEpoch: 'epoch-2',
      currentCursor: '',
    });
    expect(count(db, 'wechat_inbox')).toBe(0);
  });

  it('commits inbox, media ledger, overload reply and cursor atomically', () => {
    const db = createDb();
    activate(db, 'epoch-1', null);

    const result = commitBatch(db, {
      bindingEpoch: 'epoch-1',
      expectedCursor: '',
      nextCursor: 'cursor-1',
      maxQueuedTasks: 1,
      messages: [
        message('task-1', 'platform-1', 'session-1'),
        {
          ...message('task-2', 'platform-2', 'session-2'),
          overloadReply: {
            outboxId: 'outbox-overload-2',
            clientId: 'overload-2',
            text: '系统繁忙，请稍后再试。',
          },
        },
      ],
      mediaBlobs: [
        {
          hash: HASH,
          ext: '.png',
          mimeType: 'image/png',
          bytes: 4,
          isCache: true,
          createdAt: 100,
          lastAccessAt: 100,
        },
      ],
      mediaRefs: [
        {
          id: 'media-ref-1',
          hash: HASH,
          taskId: 'task-1',
          label: 'image',
          createdAt: 100,
        },
      ],
    });

    expect(result).toEqual({
      committed: true,
      insertedTaskIds: ['task-1', 'task-2'],
      duplicateTaskIds: [],
      rejectedTaskIds: ['task-2'],
    });
    expect(
      db
        .prepare('SELECT id, status FROM wechat_inbox WHERE binding_epoch = ? ORDER BY id')
        .all('epoch-1'),
    ).toEqual([
      { id: 'task-1', status: 'pending' },
      { id: 'task-2', status: 'rejected_overload' },
    ]);
    expect(
      db
        .prepare('SELECT sync_cursor AS cursor FROM wechat_sync_state WHERE binding_epoch = ?')
        .get('epoch-1'),
    ).toEqual({ cursor: 'cursor-1' });
    expect(count(db, 'media_blobs')).toBe(1);
    expect(count(db, 'media_refs')).toBe(1);
    expect(
      db.prepare('SELECT task_id AS taskId, kind, status FROM wechat_outbox ORDER BY id').all(),
    ).toEqual([{ taskId: 'task-2', kind: 'overload', status: 'pending' }]);

    expect(
      commitBatch(db, {
        bindingEpoch: 'epoch-1',
        expectedCursor: 'cursor-1',
        nextCursor: 'cursor-2',
        messages: [message('different-local-id', 'platform-1', 'session-1')],
      }),
    ).toEqual({
      committed: true,
      insertedTaskIds: [],
      duplicateTaskIds: ['task-1'],
      rejectedTaskIds: [],
    });
    expect(count(db, 'wechat_inbox')).toBe(2);
  });

  it('keeps stop commands pending when the normal inbox queue is full', () => {
    const db = createDb();
    activate(db, 'epoch-1', null);

    expect(
      commitBatch(db, {
        maxQueuedTasks: 1,
        nextCursor: 'cursor-1',
        messages: [message('seed-task', 'platform-seed', 'session-1')],
      }),
    ).toMatchObject({ committed: true });

    const result = commitBatch(db, {
      expectedCursor: 'cursor-1',
      nextCursor: 'cursor-2',
      maxQueuedTasks: 1,
      messages: [
        {
          ...message('stop-task', 'platform-stop', 'session-1'),
          payloadJson: JSON.stringify({ text: '/stop' }),
        },
        {
          ...message('stop-all-task', 'platform-stop-all', 'session-2'),
          payloadJson: JSON.stringify({ text: '/stop all' }),
        },
        {
          ...message('normal-task', 'platform-normal', 'session-2'),
          overloadReply: {
            outboxId: 'outbox-overload-normal',
            clientId: 'overload-normal',
            text: 'overloaded',
          },
        },
      ],
    });

    expect(result).toEqual({
      committed: true,
      insertedTaskIds: ['stop-task', 'stop-all-task', 'normal-task'],
      duplicateTaskIds: [],
      rejectedTaskIds: ['normal-task'],
    });
    expect(db.prepare('SELECT id, status FROM wechat_inbox ORDER BY id').all()).toEqual([
      { id: 'normal-task', status: 'rejected_overload' },
      { id: 'seed-task', status: 'pending' },
      { id: 'stop-all-task', status: 'pending' },
      { id: 'stop-task', status: 'pending' },
    ]);
  });

  it('rolls back the whole poll batch when media accounting is invalid', () => {
    const db = createDb();
    activate(db, 'epoch-1', null);

    expect(() =>
      commitBatch(db, {
        bindingEpoch: 'epoch-1',
        expectedCursor: '',
        nextCursor: 'must-not-commit',
        messages: [message('task-1', 'platform-1', 'session-1')],
        mediaRefs: [
          {
            id: 'missing-ref',
            hash: HASH,
            taskId: 'task-1',
            label: null,
            createdAt: 100,
          },
        ],
      }),
    ).toThrowError(/unknown hash/);
    expect(count(db, 'wechat_inbox')).toBe(0);
    expect(db.prepare('SELECT sync_cursor FROM wechat_sync_state').pluck().get()).toBe('');
  });

  it('promotes accepted task attachments to the session before terminal cleanup', () => {
    const db = createDb();
    activate(db, 'epoch-1', null);
    commitBatch(db, {
      bindingEpoch: 'epoch-1',
      messages: [message('task-1', 'platform-1', 'session-1')],
      mediaBlobs: [
        {
          hash: HASH,
          ext: '.png',
          mimeType: 'image/png',
          bytes: 4,
          isCache: false,
          createdAt: 100,
          lastAccessAt: 100,
        },
      ],
      mediaRefs: [
        {
          id: 'media-ref-1',
          hash: HASH,
          taskId: 'task-1',
          label: 'wechat-image.png',
          createdAt: 100,
        },
      ],
      fileAttachments: [
        {
          id: 'file-1',
          taskId: 'task-1',
          sessionId: 'session-1',
          absPath: 'C:\\safe\\report.pdf',
          originalName: 'report.pdf',
          mimeType: 'application/pdf',
          bytes: 4,
          createdAt: 100,
        },
      ],
    });
    lease(db, 'epoch-1', 200);
    expect(
      runTx(db, 'wechatMarkAccepted', {
        bindingEpoch: 'epoch-1',
        taskId: 'task-1',
      }),
    ).toBe(true);

    expect(
      runTx(db, 'wechatPromoteTaskAttachments', {
        bindingEpoch: 'epoch-1',
        taskId: 'task-1',
        sessionId: 'session-1',
        now: 201,
      }),
    ).toEqual({
      eligible: true,
      promotedMediaRefs: 1,
      promotedFiles: 1,
    });
    expect(db.prepare('SELECT ref_kind AS refKind, ref_id AS refId FROM media_refs').all()).toEqual(
      [{ refKind: 'session-attachment', refId: 'session-1' }],
    );
    expect(
      db.prepare('SELECT status, promoted_at AS promotedAt FROM wechat_file_attachments').get(),
    ).toEqual({ status: 'promoted', promotedAt: 201 });
  });

  it('refreshes pending replies with a newer peer context token and wakes delivery', () => {
    const db = createDb();
    activate(db, 'epoch-1', null);
    commitBatch(db, {
      messages: [message('task-1', 'platform-1', 'session-1')],
    });
    lease(db, 'epoch-1', 200);
    runTx(db, 'wechatMarkAccepted', {
      bindingEpoch: 'epoch-1',
      taskId: 'task-1',
    });
    runTx(db, 'wechatCommitTerminal', {
      bindingEpoch: 'epoch-1',
      taskId: 'task-1',
      now: 201,
      outbox: [outbox('outbox-1', 'client-1', 0, 'reply')],
    });
    db.prepare('UPDATE wechat_outbox SET next_retry_at = 9999').run();
    const replacement = {
      nonce: Buffer.alloc(12, 8).toString('base64'),
      ciphertext: Buffer.from('replacement-context').toString('base64'),
      tag: Buffer.alloc(16, 9).toString('base64'),
    };

    expect(
      runTx(db, 'wechatRefreshOutboxContexts', {
        bindingEpoch: 'epoch-1',
        peerId: 'peer-session-1',
        now: 202,
        contexts: [{ taskId: 'task-1', context: replacement }],
      }),
    ).toEqual({ refreshedTasks: 1, outboxWoken: 1 });
    expect(
      db
        .prepare(
          `SELECT context_nonce AS nonce, context_ciphertext AS ciphertext,
                  context_tag AS tag
           FROM wechat_inbox WHERE id = 'task-1'`,
        )
        .get(),
    ).toEqual(replacement);
    expect(db.prepare('SELECT next_retry_at FROM wechat_outbox').pluck().get()).toBe(202);
  });

  it('repairs accepted attachment ownership conservatively after a process restart', () => {
    const db = createDb();
    activate(db, 'epoch-1', null);
    commitBatch(db, {
      messages: [message('task-1', 'platform-1', 'session-1')],
      mediaBlobs: [
        {
          hash: HASH,
          ext: '.png',
          mimeType: 'image/png',
          bytes: 4,
          isCache: false,
          createdAt: 100,
          lastAccessAt: 100,
        },
      ],
      mediaRefs: [
        {
          id: 'media-ref-1',
          hash: HASH,
          taskId: 'task-1',
          label: 'image',
          createdAt: 100,
        },
      ],
    });
    lease(db, 'epoch-1', 200);
    runTx(db, 'wechatMarkAccepted', {
      bindingEpoch: 'epoch-1',
      taskId: 'task-1',
    });

    runTx(db, 'wechatStopAll', {
      bindingEpoch: 'epoch-1',
      now: 201,
      errorCode: 'PROCESS_RESTARTED',
    });
    expect(readTaskStatus(db, 'task-1')).toBe('interrupted');
    expect(db.prepare('SELECT ref_kind AS refKind, ref_id AS refId FROM media_refs').all()).toEqual(
      [{ refKind: 'session-attachment', refId: 'session-1' }],
    );
  });

  it('cancels deleted companion work without closing authorization or removing final replies', () => {
    const db = createDb();
    activate(db, 'epoch-1', null);
    for (const id of ['pending', 'dispatching', 'accepted', 'reply']) {
      db.prepare('INSERT INTO sessions (id) VALUES (?)').run(`session-${id}`);
    }
    commitBatch(db, {
      messages: ['pending', 'dispatching', 'accepted', 'reply'].map((id) => message(id, id, `session-${id}`)),
      mediaBlobs: [{ hash: HASH, ext: '.png', mimeType: 'image/png', bytes: 4,
        isCache: false, createdAt: 100, lastAccessAt: 100 }],
      mediaRefs: [{ id: 'pending-media', hash: HASH, taskId: 'pending', label: 'image', createdAt: 100 }],
      fileAttachments: [{ id: 'pending-file', taskId: 'pending', sessionId: 'session-pending',
        absPath: '/tmp/wechat-delete-fixture.pdf', originalName: 'fixture.pdf', mimeType: 'application/pdf',
        bytes: 4, createdAt: 100 }],
    });
    db.prepare("UPDATE wechat_inbox SET status = 'dispatching' WHERE id = 'dispatching'").run();
    db.prepare("UPDATE wechat_inbox SET status = 'accepted_running' WHERE id IN ('accepted', 'reply')").run();
    runTx(db, 'wechatCommitTerminal', { bindingEpoch: 'epoch-1', taskId: 'reply', now: 200,
      outbox: [outbox('reply-outbox', 'reply-client', 0, 'already finished')] });
    expect(runTx(db, 'wechatStopAll', { bindingEpoch: 'epoch-1', now: 201,
      errorCode: 'COMPANION_DELETED', cancelPending: true,
    })).toMatchObject({ requeued: 0, cancelled: 2, interrupted: 1 });
    expect(readTaskStatus(db, 'pending')).toBe('cancelled');
    expect(readTaskStatus(db, 'dispatching')).toBe('cancelled');
    expect(readTaskStatus(db, 'accepted')).toBe('interrupted');
    expect(readTaskStatus(db, 'reply')).toBe('delivery_pending');
    expect(count(db, 'media_refs')).toBe(0);
    expect(db.prepare('SELECT status FROM wechat_file_attachments').pluck().get()).toBe('released');
    expect(count(db, 'wechat_outbox')).toBe(1);
    expect(db.prepare('SELECT is_active FROM wechat_sync_state').pluck().get()).toBe(1);
    runTx(db, 'wechatStopAll', { bindingEpoch: 'epoch-1', now: 202, errorCode: 'PROCESS_RESTARTED' });
    expect(lease(db, 'epoch-1', 203)).toBeNull();
    expect(readTaskStatus(db, 'pending')).toBe('cancelled');
  });

  it('replays only pre-accepted work and interrupts accepted work after recovery', () => {
    const db = createDb();
    activate(db, 'epoch-1', null);
    commitBatch(db, {
      bindingEpoch: 'epoch-1',
      expectedCursor: '',
      nextCursor: 'cursor-1',
      messages: [message('task-1', 'platform-1', 'session-1')],
    });

    const firstLease = lease(db, 'epoch-1', 200);
    expect(firstLease).toMatchObject({ id: 'task-1', attempts: 1 });
    expect(
      runTx(db, 'wechatStopAll', {
        bindingEpoch: 'epoch-1',
        now: 201,
        errorCode: 'PROCESS_RESTARTED',
      }),
    ).toMatchObject({ requeued: 1, interrupted: 0 });

    const secondLease = lease(db, 'epoch-1', 202);
    expect(secondLease).toMatchObject({ id: 'task-1', attempts: 2 });
    expect(
      runTx(db, 'wechatMarkAccepted', {
        bindingEpoch: 'epoch-1',
        taskId: 'task-1',
      }),
    ).toBe(true);
    expect(
      runTx(db, 'wechatStopAll', {
        bindingEpoch: 'epoch-1',
        now: 203,
        errorCode: 'PROCESS_RESTARTED',
      }),
    ).toMatchObject({ requeued: 0, interrupted: 1 });
    expect(lease(db, 'epoch-1', 204)).toBeNull();
    expect(readTaskStatus(db, 'task-1')).toBe('interrupted');
    expect(
      runTx(db, 'wechatCommitInterrupted', {
        bindingEpoch: 'epoch-1',
        taskId: 'task-1',
        now: 205,
        errorCode: 'PROCESS_RESTARTED',
        context: {
          nonce: Buffer.alloc(12, 3).toString('base64'),
          ciphertext: Buffer.from('fresh-context').toString('base64'),
          tag: Buffer.alloc(16, 4).toString('base64'),
        },
        outbox: [
          {
            ...outbox('interrupted-outbox', 'interrupted-client', 0, '任务已中断。'),
            kind: 'interrupted',
          },
        ],
      }),
    ).toBe(true);
    expect(readTaskStatus(db, 'task-1')).toBe('delivery_pending');
  });

  it('releases a busy pre-dispatch lease and persists Desktop-waiting state', () => {
    const db = createDb();
    activate(db, 'epoch-1', null);
    commitBatch(db, {
      bindingEpoch: 'epoch-1',
      expectedCursor: '',
      nextCursor: 'cursor-1',
      messages: [message('task-1', 'platform-1', 'session-1')],
    });

    lease(db, 'epoch-1', 200);
    expect(
      runTx(db, 'wechatReleaseDispatch', {
        bindingEpoch: 'epoch-1',
        taskId: 'task-1',
      }),
    ).toBe(true);
    expect(readTaskStatus(db, 'task-1')).toBe('pending');

    lease(db, 'epoch-1', 201);
    expect(
      runTx(db, 'wechatMarkAccepted', {
        bindingEpoch: 'epoch-1',
        taskId: 'task-1',
      }),
    ).toBe(true);
    expect(
      runTx(db, 'wechatSetWaitingDesktop', {
        bindingEpoch: 'epoch-1',
        taskId: 'task-1',
        waiting: true,
      }),
    ).toBe(true);
    expect(readTaskStatus(db, 'task-1')).toBe('waiting_desktop');
    expect(
      runTx(db, 'wechatSetWaitingDesktop', {
        bindingEpoch: 'epoch-1',
        taskId: 'task-1',
        waiting: false,
      }),
    ).toBe(true);
    expect(readTaskStatus(db, 'task-1')).toBe('accepted_running');
  });

  it.each(['dispatching', 'accepted_running', 'waiting_desktop'] as const)(
    'settles a rejected send from %s exactly once and releases the session queue', (status) => {
      const db = createDb();
      activate(db, 'epoch-1', null);
      commitBatch(db, {
        bindingEpoch: 'epoch-1',
        expectedCursor: '',
        nextCursor: 'cursor-1',
        messages: [message('task-1', 'platform-1', 'session-1')],
      });
      lease(db, 'epoch-1', 200);
      if (status !== 'dispatching') {
        runTx(db, 'wechatMarkAccepted', { bindingEpoch: 'epoch-1', taskId: 'task-1' });
      }
      if (status === 'waiting_desktop') {
        runTx(db, 'wechatSetWaitingDesktop', { bindingEpoch: 'epoch-1', taskId: 'task-1', waiting: true });
      }

      expect(
        runTx(db, 'wechatCommitPreDispatchFailure', {
          bindingEpoch: 'epoch-1',
          taskId: 'task-1',
          now: 201,
          errorCode: 'UNSUPPORTED_PERMISSION_MODE',
          outbox: [
            {
              ...outbox('outbox-error', 'client-error', 0, '请修改权限模式。'),
              kind: 'error',
            },
          ],
        }),
      ).toBe(true);
      expect(readTaskStatus(db, 'task-1')).toBe('delivery_pending');
      expect(
        db.prepare('SELECT kind, text FROM wechat_outbox WHERE task_id = ?').get('task-1'),
      ).toEqual({ kind: 'error', text: '请修改权限模式。' });
      expect(runTx(db, 'wechatCommitPreDispatchFailure', {
        bindingEpoch: 'epoch-1', taskId: 'task-1', now: 202,
        errorCode: 'PIIMAGEINPUTUNSUPPORTEDERROR',
        outbox: [{ ...outbox('duplicate-error', 'duplicate-client', 0, 'duplicate'), kind: 'error' }],
      })).toBe(false);
      expect(count(db, 'wechat_outbox')).toBe(1);
      runTx(db, 'wechatMarkOutboxDelivered', {
        bindingEpoch: 'epoch-1', outboxId: 'outbox-error', deliveredAt: 203,
      });
      expect(readTaskStatus(db, 'task-1')).toBe('completed');
      commitBatch(db, {
        bindingEpoch: 'epoch-1', expectedCursor: 'cursor-1', nextCursor: 'cursor-2',
        messages: [message('task-2', 'platform-2', 'session-1')],
      });
      expect(lease(db, 'epoch-1', 204)).toMatchObject({ id: 'task-2' });
    },
  );

  it('does not overwrite an interrupted task with a late send rejection', () => {
    const db = createDb();
    activate(db, 'epoch-1', null);
    commitBatch(db, {
      bindingEpoch: 'epoch-1', expectedCursor: '', nextCursor: 'cursor-1',
      messages: [message('task-1', 'platform-1', 'session-1')],
    });
    lease(db, 'epoch-1', 200);
    runTx(db, 'wechatMarkAccepted', { bindingEpoch: 'epoch-1', taskId: 'task-1' });
    runTx(db, 'wechatCommitInterrupted', {
      bindingEpoch: 'epoch-1', taskId: 'task-1', now: 201, errorCode: 'STOPPED_BY_USER',
    });
    expect(runTx(db, 'wechatCommitPreDispatchFailure', {
      bindingEpoch: 'epoch-1', taskId: 'task-1', now: 202, errorCode: 'SEND_REJECTED',
      outbox: [{ ...outbox('late-error', 'late-client', 0, 'late'), kind: 'error' }],
    })).toBe(false);
    expect(readTaskStatus(db, 'task-1')).toBe('interrupted');
    expect(count(db, 'wechat_outbox')).toBe(0);
  });

  it('lets a stop command interrupt its peer without consuming the command task', () => {
    const db = createDb();
    activate(db, 'epoch-1', null);
    commitBatch(db, {
      bindingEpoch: 'epoch-1',
      expectedCursor: '',
      nextCursor: 'cursor-1',
      messages: [message('active-task', 'platform-1', 'session-1')],
    });
    expect(lease(db, 'epoch-1', 200)).toMatchObject({ id: 'active-task' });
    runTx(db, 'wechatMarkAccepted', {
      bindingEpoch: 'epoch-1',
      taskId: 'active-task',
    });
    commitBatch(db, {
      bindingEpoch: 'epoch-1',
      expectedCursor: 'cursor-1',
      nextCursor: 'cursor-2',
      messages: [
        {
          ...message('stop-command', 'platform-2', 'session-1'),
          payloadJson: JSON.stringify({ text: '/stop' }),
        },
        message('other-peer-task', 'platform-3', 'session-2'),
      ],
    });

    expect(
      runTx(db, 'wechatCancelForCommand', {
        bindingEpoch: 'epoch-1',
        commandTaskId: 'stop-command',
        peerId: 'peer-session-1',
        now: 201,
      }),
    ).toEqual({ cancelled: 0, interrupted: 1 });
    expect(readTaskStatus(db, 'active-task')).toBe('interrupted');
    expect(readTaskStatus(db, 'stop-command')).toBe('pending');
    expect(readTaskStatus(db, 'other-peer-task')).toBe('pending');
    expect(lease(db, 'epoch-1', 202)).toMatchObject({ id: 'stop-command' });
  });

  it('commits every final chunk before delivery_pending and completes after all deliveries', () => {
    const db = createDb();
    activate(db, 'epoch-1', null);
    commitBatch(db, {
      bindingEpoch: 'epoch-1',
      expectedCursor: '',
      nextCursor: 'cursor-1',
      messages: [message('task-1', 'platform-1', 'session-1')],
      mediaBlobs: [
        {
          hash: HASH,
          ext: '.png',
          mimeType: 'image/png',
          bytes: 4,
          isCache: true,
          createdAt: 100,
          lastAccessAt: 100,
        },
      ],
      mediaRefs: [
        {
          id: 'media-ref-1',
          hash: HASH,
          taskId: 'task-1',
          label: null,
          createdAt: 100,
        },
      ],
    });
    lease(db, 'epoch-1', 200);
    runTx(db, 'wechatMarkAccepted', {
      bindingEpoch: 'epoch-1',
      taskId: 'task-1',
    });

    expect(
      runTx(db, 'wechatCommitTerminal', {
        bindingEpoch: 'epoch-1',
        taskId: 'task-1',
        now: 300,
        outbox: [
          outbox('outbox-1', 'client-1', 0, 'part 1'),
          outbox('outbox-2', 'client-2', 1, 'part 2'),
        ],
      }),
    ).toEqual({ committed: true, alreadyCommitted: false });
    expect(readTaskStatus(db, 'task-1')).toBe('delivery_pending');
    expect(count(db, 'wechat_outbox')).toBe(2);

    expect(
      runTx(db, 'wechatMarkOutboxDelivered', {
        bindingEpoch: 'epoch-1',
        outboxId: 'outbox-1',
        deliveredAt: 301,
      }),
    ).toEqual({ changed: true, taskId: 'task-1', taskCompleted: false });
    expect(readTaskStatus(db, 'task-1')).toBe('delivery_pending');
    expect(count(db, 'media_refs')).toBe(1);

    expect(
      runTx(db, 'wechatMarkOutboxDelivered', {
        bindingEpoch: 'epoch-1',
        outboxId: 'outbox-2',
        deliveredAt: 302,
      }),
    ).toEqual({ changed: true, taskId: 'task-1', taskCompleted: true });
    expect(readTaskStatus(db, 'task-1')).toBe('completed');
    expect(count(db, 'media_refs')).toBe(0);
  });

  it('rolls back terminal outbox on a chunk conflict and repairs impossible delivery state', () => {
    const db = createDb();
    activate(db, 'epoch-1', null);
    commitBatch(db, {
      bindingEpoch: 'epoch-1',
      expectedCursor: '',
      nextCursor: 'cursor-1',
      messages: [message('task-1', 'platform-1', 'session-1')],
    });
    lease(db, 'epoch-1', 200);
    runTx(db, 'wechatMarkAccepted', {
      bindingEpoch: 'epoch-1',
      taskId: 'task-1',
    });
    db.prepare(
      `INSERT INTO wechat_outbox
       (id, binding_epoch, task_id, client_id, kind, chunk_index, text,
        media_json, status, attempts, next_retry_at, created_at)
       VALUES ('occupied', 'epoch-1', 'task-1', 'duplicate-client', 'final', 9,
               'occupied', '[]', 'delivered', 0, 0, 0)`,
    ).run();

    expect(() =>
      runTx(db, 'wechatCommitTerminal', {
        bindingEpoch: 'epoch-1',
        taskId: 'task-1',
        now: 300,
        outbox: [
          outbox('new-1', 'new-client', 0, 'part 1'),
          outbox('new-2', 'duplicate-client', 1, 'part 2'),
        ],
      }),
    ).toThrow();
    expect(readTaskStatus(db, 'task-1')).toBe('accepted_running');
    expect(
      db.prepare("SELECT COUNT(*) FROM wechat_outbox WHERE id LIKE 'new-%'").pluck().get(),
    ).toBe(0);

    db.prepare("UPDATE wechat_inbox SET status = 'delivery_pending' WHERE id = 'task-1'").run();
    db.prepare("DELETE FROM wechat_outbox WHERE task_id = 'task-1'").run();
    expect(
      runTx(db, 'wechatStopAll', {
        bindingEpoch: 'epoch-1',
        now: 400,
        errorCode: 'PROCESS_RESTARTED',
      }),
    ).toMatchObject({ repaired: 1 });
    expect(readTaskStatus(db, 'task-1')).toBe('interrupted');
  });

  it('retries transient outbox failures and terminates the task on permanent failure', () => {
    const db = createDb();
    activate(db, 'epoch-1', null);
    commitBatch(db, {
      bindingEpoch: 'epoch-1',
      expectedCursor: '',
      nextCursor: 'cursor-1',
      messages: [message('task-1', 'platform-1', 'session-1')],
    });
    lease(db, 'epoch-1', 200);
    runTx(db, 'wechatMarkAccepted', {
      bindingEpoch: 'epoch-1',
      taskId: 'task-1',
    });
    runTx(db, 'wechatCommitTerminal', {
      bindingEpoch: 'epoch-1',
      taskId: 'task-1',
      now: 300,
      outbox: [outbox('outbox-1', 'client-1', 0, 'result')],
    });
    db.prepare("UPDATE wechat_outbox SET status = 'sending' WHERE id = 'outbox-1'").run();

    expect(
      runTx(db, 'wechatRecordOutboxFailure', {
        bindingEpoch: 'epoch-1',
        outboxId: 'outbox-1',
        nextRetryAt: 400,
        terminal: false,
        errorCode: 'NETWORK_TIMEOUT',
      }),
    ).toEqual({ changed: true, taskId: 'task-1', taskFailed: false });
    expect(db.prepare("SELECT status FROM wechat_outbox WHERE id = 'outbox-1'").pluck().get()).toBe(
      'pending',
    );
    expect(readTaskStatus(db, 'task-1')).toBe('delivery_pending');

    db.prepare("UPDATE wechat_outbox SET status = 'sending' WHERE id = 'outbox-1'").run();
    expect(
      runTx(db, 'wechatRecordOutboxFailure', {
        bindingEpoch: 'epoch-1',
        outboxId: 'outbox-1',
        nextRetryAt: 500,
        terminal: true,
        errorCode: 'AUTH_REPLACED',
      }),
    ).toEqual({ changed: true, taskId: 'task-1', taskFailed: true });
    expect(readTaskStatus(db, 'task-1')).toBe('failed_terminal');
  });

  it('enforces cumulative attempt and age limits for pending and sending outbox rows', () => {
    const db = createDb();
    activate(db, 'epoch-1', null);
    commitBatch(db, {
      bindingEpoch: 'epoch-1', expectedCursor: '', nextCursor: 'cursor-1',
      messages: [message('task-1', 'platform-1', 'session-1')],
    });
    lease(db, 'epoch-1', 200);
    runTx(db, 'wechatMarkAccepted', { bindingEpoch: 'epoch-1', taskId: 'task-1' });
    runTx(db, 'wechatCommitTerminal', {
      bindingEpoch: 'epoch-1', taskId: 'task-1', now: 300,
      outbox: [outbox('outbox-1', 'client-1', 0, 'result')],
    });
    db.prepare("UPDATE wechat_outbox SET status = 'sending', attempts = ? WHERE id = 'outbox-1'")
      .run(WECHAT_OUTBOX_ATTEMPT_LIMIT);
    expect(runTx(db, 'wechatRecordOutboxFailure', {
      bindingEpoch: 'epoch-1', outboxId: 'outbox-1', nextRetryAt: 400, terminal: false,
      errorCode: 'NETWORK_TIMEOUT', now: 310,
    })).toEqual({ changed: true, taskId: 'task-1', taskFailed: true });
    expect(db.prepare("SELECT status, attempts FROM wechat_outbox WHERE id = 'outbox-1'").get())
      .toEqual({ status: 'failed_terminal', attempts: WECHAT_OUTBOX_ATTEMPT_LIMIT });
    expect(db.prepare("SELECT status, last_error_code FROM wechat_inbox WHERE id = 'task-1'").get())
      .toEqual({ status: 'failed_terminal', last_error_code: 'NETWORK_TIMEOUT' });

    commitBatch(db, {
      bindingEpoch: 'epoch-1', expectedCursor: 'cursor-1', nextCursor: 'cursor-2',
      messages: [message('task-2', 'platform-2', 'session-2')],
    });
    lease(db, 'epoch-1', 500);
    runTx(db, 'wechatMarkAccepted', { bindingEpoch: 'epoch-1', taskId: 'task-2' });
    runTx(db, 'wechatCommitTerminal', {
      bindingEpoch: 'epoch-1', taskId: 'task-2', now: 600,
      outbox: [outbox('outbox-2', 'client-2', 0, 'aged result')],
    });
    const expiredAt = 600 + WECHAT_OUTBOX_AGE_LIMIT_MS;
    expect(runTx(db, 'wechatRecordOutboxFailure', {
      bindingEpoch: 'epoch-1', outboxId: 'outbox-2', nextRetryAt: expiredAt, terminal: true,
      fromPending: true, errorCode: 'WECHAT_OUTBOX_EXPIRED', now: expiredAt,
    })).toEqual({ changed: true, taskId: 'task-2', taskFailed: true });
    expect(db.prepare("SELECT status, attempts FROM wechat_outbox WHERE id = 'outbox-2'").get())
      .toEqual({ status: 'failed_terminal', attempts: 0 });
    expect(db.prepare("SELECT status, last_error_code FROM wechat_inbox WHERE id = 'task-2'").get())
      .toEqual({ status: 'failed_terminal', last_error_code: 'WECHAT_OUTBOX_EXPIRED' });
  });

  it('closes an epoch before cleanup and cascades durable rows', () => {
    const db = createDb();
    activate(db, 'epoch-1', null);
    commitBatch(db, {
      bindingEpoch: 'epoch-1',
      expectedCursor: '',
      nextCursor: 'cursor-1',
      messages: [message('task-1', 'platform-1', 'session-1')],
    });

    expect(() => runTx(db, 'wechatUnbindCleanup', { bindingEpoch: 'epoch-1' })).toThrowError(
      /must be closed/,
    );
    expect(
      runTx(db, 'wechatCloseBindingEpoch', {
        bindingEpoch: 'epoch-1',
        now: 200,
      }),
    ).toEqual({ closed: true });
    expect(readTaskStatus(db, 'task-1')).toBe('cancelled');
    expect(runTx(db, 'wechatUnbindCleanup', { bindingEpoch: 'epoch-1' })).toEqual({
      deletedTasks: 1,
      deletedMediaRefs: 0,
      filePaths: [],
    });
    expect(count(db, 'wechat_sync_state')).toBe(0);
    expect(count(db, 'wechat_inbox')).toBe(0);
  });

  it.each([
    {
      label: 'image registered as png but detected as jpeg',
      hash: HASH,
      kind: 'image' as const,
      existingExt: '.png',
      existingMime: 'image/png',
      incomingExt: '.jpg',
      incomingMime: 'image/jpeg',
      fileName: 'wechat-image.jpg',
      content: Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]),
    },
    {
      label: 'video registered as quicktime mov but detected as mp4',
      hash: HASH_VIDEO,
      kind: 'file' as const,
      existingExt: '.mov',
      existingMime: 'video/quicktime',
      incomingExt: '.mp4',
      incomingMime: 'video/mp4',
      fileName: 'clip.mp4',
      content: Buffer.from([0x00, 0x00, 0x00, 0x14, 0x66, 0x74, 0x79, 0x70, 0x71, 0x74, 0x20, 0x20]),
    },
  ])(
    'reuses existing blob format and aligns payload attachment for $label',
    ({ hash, kind, existingExt, existingMime, incomingExt, incomingMime, fileName, content }) => {
      const db = createDb();
      activate(db, 'epoch-1', null);
      const root = mkdtempSync(path.join(os.tmpdir(), 'wechat-tx-media-'));
      tempDirs.push(root);
      const bucketDir = path.join(root, 'cindy-media', 'blobs', hash.slice(0, 2));
      mkdirSync(bucketDir, { recursive: true });
      const existingPath = path.join(bucketDir, `${hash}${existingExt}`);
      const incomingPath = path.join(bucketDir, `${hash}${incomingExt}`);
      writeFileSync(existingPath, content);

      db.prepare(
        `INSERT INTO media_blobs (hash, ext, mime_type, bytes, is_cache, created_at, last_access_at)
         VALUES (?, ?, ?, ?, 1, 50, 50)`,
      ).run(hash, existingExt, existingMime, content.byteLength);

      const result = commitBatch(db, {
        bindingEpoch: 'epoch-1',
        expectedCursor: '',
        nextCursor: 'cursor-1',
        now: 200,
        messages: [
          {
            ...message('task-1', 'platform-1', 'session-1'),
            payloadJson: JSON.stringify({
              text: 'look',
              attachments: [
                {
                  kind,
                  absPath: incomingPath,
                  originalName: fileName,
                  mimeType: incomingMime,
                  url: `cindy-media://blobs/${hash}${incomingExt}`,
                  storage: 'cindy-media',
                },
              ],
              unsupportedMedia: [],
            }),
          },
        ],
        mediaBlobs: [
          {
            hash,
            ext: incomingExt,
            mimeType: incomingMime,
            bytes: content.byteLength,
            isCache: false,
            createdAt: 200,
            lastAccessAt: 200,
          },
        ],
        mediaRefs: [
          {
            id: 'media-ref-1',
            hash,
            taskId: 'task-1',
            label: fileName,
            createdAt: 200,
          },
        ],
      });

      expect(result).toEqual({
        committed: true,
        insertedTaskIds: ['task-1'],
        duplicateTaskIds: [],
        rejectedTaskIds: [],
      });
      expect(
        db
          .prepare('SELECT sync_cursor AS cursor FROM wechat_sync_state WHERE binding_epoch = ?')
          .get('epoch-1'),
      ).toEqual({ cursor: 'cursor-1' });
      expect(
        db
          .prepare(
            'SELECT ext, mime_type AS mimeType, bytes, is_cache AS isCache, last_access_at AS lastAccessAt FROM media_blobs WHERE hash = ?',
          )
          .get(hash),
      ).toEqual({
        ext: existingExt,
        mimeType: existingMime,
        bytes: content.byteLength,
        isCache: 0,
        lastAccessAt: 200,
      });
      expect(
        db.prepare('SELECT hash, ref_kind AS refKind, ref_id AS refId FROM media_refs').all(),
      ).toEqual([{ hash, refKind: 'im-inbox', refId: 'task-1' }]);

      const storedPayload = JSON.parse(
        db.prepare("SELECT payload_json FROM wechat_inbox WHERE id = 'task-1'").pluck().get() as string,
      ) as {
        attachments: Array<{
          kind: string;
          absPath: string;
          originalName: string;
          mimeType: string;
          url: string;
          storage: string;
        }>;
      };
      expect(storedPayload.attachments).toEqual([
        {
          kind,
          absPath: existingPath,
          originalName: fileName,
          mimeType: existingMime,
          url: `cindy-media://blobs/${hash}${existingExt}`,
          storage: 'cindy-media',
        },
      ]);
      expect(readFileSync(storedPayload.attachments[0]!.absPath)).toEqual(content);
    },
  );

  it('rejects poll batch when an existing media blob has a different byte size', () => {
    const db = createDb();
    activate(db, 'epoch-1', null);
    db.prepare(
      `INSERT INTO media_blobs (hash, ext, mime_type, bytes, is_cache, created_at, last_access_at)
       VALUES (?, '.png', 'image/png', 10, 0, 50, 50)`,
    ).run(HASH);

    expect(() =>
      commitBatch(db, {
        bindingEpoch: 'epoch-1',
        expectedCursor: '',
        nextCursor: 'cursor-1',
        now: 200,
        messages: [message('task-1', 'platform-1', 'session-1')],
        mediaBlobs: [
          {
            hash: HASH,
            ext: '.jpg',
            mimeType: 'image/jpeg',
            bytes: 11,
            isCache: false,
            createdAt: 200,
            lastAccessAt: 200,
          },
        ],
        mediaRefs: [
          {
            id: 'media-ref-1',
            hash: HASH,
            taskId: 'task-1',
            label: 'wechat-image.jpg',
            createdAt: 200,
          },
        ],
      }),
    ).toThrowError(/media metadata mismatch/);

    expect(count(db, 'wechat_inbox')).toBe(0);
    expect(count(db, 'media_refs')).toBe(0);
    expect(
      db
        .prepare('SELECT sync_cursor AS cursor FROM wechat_sync_state WHERE binding_epoch = ?')
        .get('epoch-1'),
    ).toEqual({ cursor: '' });
  });
});

function createDb(): Database.Database {
  const db = new Database(':memory:');
  databases.push(db);
  db.pragma('foreign_keys = ON');
  db.exec(`
    CREATE TABLE sessions (id TEXT PRIMARY KEY NOT NULL, status TEXT DEFAULT 'active', cleared_at INTEGER,
      list_preview TEXT, list_preview_role TEXT, list_message_count INTEGER);
    CREATE TABLE messages (id TEXT PRIMARY KEY, client_id TEXT, session_id TEXT, role TEXT, content TEXT, created_at INTEGER);
    CREATE TABLE media_blobs (
      hash TEXT PRIMARY KEY NOT NULL,
      ext TEXT NOT NULL,
      mime_type TEXT NOT NULL,
      bytes INTEGER NOT NULL,
      is_cache INTEGER DEFAULT 0 NOT NULL,
      created_at INTEGER NOT NULL,
      last_access_at INTEGER NOT NULL
    );
    CREATE TABLE media_refs (
      id TEXT PRIMARY KEY NOT NULL,
      hash TEXT NOT NULL REFERENCES media_blobs(hash) ON DELETE CASCADE,
      ref_kind TEXT NOT NULL,
      ref_id TEXT NOT NULL,
      origin_session_id TEXT,
      origin_kind TEXT,
      origin_id TEXT,
      label TEXT,
      created_at INTEGER NOT NULL
    );
    INSERT INTO sessions (id) VALUES ('session-1'), ('session-2');
  `);
  const migrationPath = path.resolve(__dirname, '../../../../../../drizzle/0082_daffy_calypso.sql');
  db.exec(readFileSync(migrationPath, 'utf8').replaceAll('--> statement-breakpoint', ''));
  return db;
}

function activate(db: Database.Database, bindingEpoch: string, expectedActiveEpoch: string | null) {
  return runTx(db, 'wechatActivateBindingEpoch', {
    bindingEpoch,
    expectedActiveEpoch,
    initialCursor: '',
    now: 100,
  });
}

function commitBatch(db: Database.Database, overrides: Record<string, unknown>) {
  return runTx(db, 'wechatCommitPollBatch', {
    bindingEpoch: 'epoch-1',
    expectedCursor: '',
    nextCursor: 'cursor-1',
    now: 100,
    messages: [],
    mediaBlobs: [],
    mediaRefs: [],
    fileAttachments: [],
    ...overrides,
  });
}

function message(id: string, platformMessageId: string, sessionId: string) {
  return {
    id,
    platformMessageId,
    platformSeq: 1,
    peerId: `peer-${sessionId}`,
    receivedAt: 100,
    platformCreatedAt: 99,
    expiresAt: 1_800_100,
    sessionId,
    conversationEpoch: 0,
    payloadJson: JSON.stringify({ text: id }),
    context: CONTEXT,
  };
}

function lease(db: Database.Database, bindingEpoch: string, now: number) {
  return runTx(db, 'wechatLeaseNextTask', {
    bindingEpoch,
    now,
    leaseUntil: now + 60_000,
    expiryNotice: 'This queued WeChat message expired. Please resend it.',
  });
}

function outbox(id: string, clientId: string, chunkIndex: number, text: string) {
  return { id, clientId, kind: 'final', chunkIndex, text };
}

function runTx(db: Database.Database, name: string, args: Record<string, unknown>): unknown {
  return tx(db, { name, args });
}

function count(db: Database.Database, table: string): number {
  if (!/^[a-z_]+$/.test(table)) throw new Error('invalid test table');
  return Number(db.prepare(`SELECT COUNT(*) FROM ${table}`).pluck().get());
}

function readTaskStatus(db: Database.Database, taskId: string): string {
  return String(db.prepare('SELECT status FROM wechat_inbox WHERE id = ?').pluck().get(taskId));
}

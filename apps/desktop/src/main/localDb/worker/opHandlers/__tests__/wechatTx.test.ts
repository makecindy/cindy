import { readFileSync } from 'node:fs';
import { Worker } from 'node:worker_threads';
import { buildSync } from 'esbuild';
import path from 'node:path';

import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';

import { tx } from '../tx.js';

const HASH = 'a'.repeat(64);
const CONTEXT = {
  nonce: Buffer.alloc(12, 1).toString('base64'),
  ciphertext: Buffer.from('encrypted-context').toString('base64'),
  tag: Buffer.alloc(16, 2).toString('base64'),
};

const databases: Database.Database[] = [];

afterEach(() => {
  for (const db of databases.splice(0)) db.close();
});

describe('WeChat reliable worker transactions', () => {
  it.each(
    (['before', 'during', 'after'] as const).flatMap((timing) =>
      (['hello', '/stop', '/stop all'] as const).map((command) => ({ timing, command })),
    ),
  )(
    'linearizes $timing invalidation of $command against a real SQLite worker transaction',
    async ({ timing, command }) => {
      const db = createDb();
      activate(db, 'epoch-1', null);
      commitBatch(db, {
        messages: [
          message('existing', 'existing', 'session-2'),
          message('delivery', 'delivery', 'session-1'),
        ],
      });
      runTx(db, 'wechatLeaseNextTask', { bindingEpoch: 'epoch-1', now: 101, leaseUntil: 1000 });
      db.prepare("UPDATE wechat_inbox SET status = 'accepted_running' WHERE id = 'delivery'").run();
      runTx(db, 'wechatCommitTerminal', {
        bindingEpoch: 'epoch-1',
        taskId: 'delivery',
        now: 102,
        outbox: [
          {
            id: 'pending-reply',
            clientId: 'pending-client',
            kind: 'final',
            chunkIndex: 0,
            text: 'old reply',
          },
        ],
      });
      // Normalize the other row to pending after fixture setup.
      db.prepare(
        "UPDATE wechat_inbox SET status = 'pending', lease_until = NULL WHERE id = 'existing'",
      ).run();
      const fence = new Int32Array(new SharedArrayBuffer(4));
      const gate = new Int32Array(new SharedArrayBuffer(4));
      if (timing === 'before') Atomics.store(fence, 0, 1);
      // The UDF pauses after inbox/media/outbox/cancellation writes, immediately
      // before the cursor write. This is a second JS thread and actual SQLite,
      // not a deferred mock of db.tx or a sleep guessing the race window.
      // Compile the production handler module for the worker thread; its
      // code is executed there, never inspected as text.
      const source = buildSync({
        entryPoints: [path.resolve(__dirname, '../wechatTx.ts')],
        bundle: true,
        write: false,
        format: 'cjs',
        platform: 'node',
        target: 'node22',
        external: ['better-sqlite3'],
      }).outputFiles[0]!.text;
      const worker = new Worker(
        `
          const { parentPort, workerData } = require('node:worker_threads');
          const Database = require(workerData.sqlite);
          const handlers = { exports: {} };
          new Function('module', 'exports', workerData.source)(handlers, handlers.exports);
          const db = new Database(Buffer.from(workerData.database));
          db.pragma('foreign_keys = ON');
          const { fence, gate, timing, batch } = workerData;
          db.function('pause_poll', () => {
            if (timing !== 'during') return 0;
            parentPort.postMessage({ paused: true });
            if (Atomics.wait(gate, 0, 0, 10000) === 'timed-out') throw Error('gate timeout');
            return 0;
          });
          db.exec("CREATE TEMP TRIGGER pause_poll_commit BEFORE UPDATE OF sync_cursor ON wechat_sync_state BEGIN SELECT pause_poll(); END");
          try {
            const result = handlers.exports.wechatCommitPollBatch(db, { ...batch, commitFence: fence });
            const snapshot = () => ({
              cursor: db.prepare('SELECT sync_cursor FROM wechat_sync_state WHERE binding_epoch = ?').pluck().get('epoch-1'),
              inbox: db.prepare('SELECT id, status FROM wechat_inbox ORDER BY id').all(),
              files: db.prepare('SELECT * FROM wechat_file_attachments').all().length,
              refs: db.prepare('SELECT * FROM media_refs').all().length,
              outbox: db.prepare('SELECT * FROM wechat_outbox').all().length,
              context: db.prepare("SELECT context_ciphertext FROM wechat_inbox WHERE id = 'delivery'").pluck().get(),
            });
            const beforeReauth = snapshot();
            // Reauthorization is queued after the old transaction; cleanup still
            // sees the old active binding and deletes only that binding's data.
            handlers.exports.wechatActivateBindingEpoch(db, { bindingEpoch:'epoch-2', expectedActiveEpoch:'epoch-1', initialCursor:'new', now:200 });
            const stale = handlers.exports.wechatCommitPollBatch(db, { ...batch, commitFence:undefined });
            const cleanup = handlers.exports.wechatUnbindCleanup(db, { bindingEpoch:'epoch-1' });
            const active = db.prepare('SELECT binding_epoch, sync_cursor FROM wechat_sync_state WHERE is_active = 1').get();
            parentPort.postMessage({ result, beforeReauth, stale, cleanup, active });
          } catch (e) { parentPort.postMessage({ error: e.stack }); }
          finally { db.close(); }
        `,
        {
          eval: true,
          workerData: {
            sqlite: require.resolve('better-sqlite3'),
            source,
            database: db.serialize(),
            timing,
            fence,
            gate,
            batch: {
              bindingEpoch: 'epoch-1',
              expectedCursor: 'cursor-1',
              nextCursor: 'cursor-2',
              now: 150,
              maxQueuedTasks: 2,
              controlCommands:
                command === 'hello'
                  ? []
                  : [
                      {
                        commandTaskId: 'stop',
                        ...(command === '/stop' ? { peerId: 'peer-session-2' } : {}),
                      },
                    ],
              messages: [
                message('media', 'media', 'session-1'),
                {
                  ...message('overload', 'overload', 'session-2'),
                  overloadReply: {
                    outboxId: 'overload-reply',
                    clientId: 'overload-client',
                    text: 'busy',
                  },
                },
                {
                  ...message('stop', 'stop', 'session-2'),
                  payloadJson: JSON.stringify({ text: command }),
                  overloadReply: {
                    outboxId: 'stop-overload',
                    clientId: 'stop-client',
                    text: 'busy',
                  },
                },
              ],
              outboxContexts: [
                {
                  bindingEpoch: 'epoch-1',
                  peerId: 'peer-session-1',
                  now: 150,
                  contexts: [
                    {
                      taskId: 'delivery',
                      context: {
                        ...CONTEXT,
                        ciphertext: Buffer.from('refreshed').toString('base64'),
                      },
                    },
                  ],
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
              mediaRefs: [{ id: 'ref', hash: HASH, taskId: 'media', createdAt: 100 }],
              fileAttachments: [
                {
                  id: 'file',
                  taskId: 'media',
                  sessionId: 'session-1',
                  absPath: path.join(__dirname, 'synthetic-attachment'),
                  originalName: 'test.txt',
                  mimeType: 'text/plain',
                  bytes: 4,
                  createdAt: 100,
                },
              ],
            },
          },
        },
      );
      try {
        const evidence = await new Promise<{
          error?: string;
          result: { committed: boolean; reason?: string };
          beforeReauth: {
            cursor: string;
            inbox: Array<{ id: string; status: string }>;
            files: number;
            refs: number;
            outbox: number;
            context: string;
          };
          stale: { committed: boolean; reason?: string };
          cleanup: { filePaths: string[] };
          active: { binding_epoch: string; sync_cursor: string };
        }>((resolve, reject) => {
          worker.on('error', reject);
          worker.on('message', (value) => {
            if (value.paused) {
              expect(Atomics.compareExchange(fence, 0, 0, 1)).toBe(0);
              Atomics.store(gate, 0, 1);
              Atomics.notify(gate, 0);
            } else resolve(value);
          });
        });
        expect(evidence.error).toBeUndefined();
        if (timing === 'after') {
          expect(Atomics.compareExchange(fence, 0, 0, 1)).toBe(2);
          expect(evidence.result.committed).toBe(true);
          expect(evidence.beforeReauth).toMatchObject({
            cursor: 'cursor-2',
            files: 1,
            refs: command === '/stop all' ? 0 : 1,
            outbox: command === 'hello' ? 3 : 2,
            context: Buffer.from('refreshed').toString('base64'),
          });
          expect(evidence.beforeReauth.inbox).toHaveLength(5);
          expect(evidence.beforeReauth.inbox).toContainEqual({
            id: 'existing',
            status: command === 'hello' ? 'pending' : 'cancelled',
          });
          expect(evidence.cleanup.filePaths).toHaveLength(1);
        } else {
          expect(evidence.result).toMatchObject({ committed: false, reason: 'invalidated' });
          expect(evidence.beforeReauth).toEqual({
            cursor: 'cursor-1',
            inbox: [
              { id: 'delivery', status: 'delivery_pending' },
              { id: 'existing', status: 'pending' },
            ],
            files: 0,
            refs: 0,
            outbox: 1,
            context: CONTEXT.ciphertext,
          });
          expect(evidence.cleanup.filePaths).toEqual([]);
        }
        expect(evidence.stale).toMatchObject({ committed: false, reason: 'stale-epoch' });
        expect(evidence.active).toEqual({ binding_epoch: 'epoch-2', sync_cursor: 'new' });
      } finally {
        Atomics.store(gate, 0, 1);
        Atomics.notify(gate, 0);
        await worker.terminate();
      }
    },
  );

  // #15765, DB tier: exercise the live lease sweep and the startup sweep against
  // the same accepted turn and queued image. Delivery recovery must replay only the receipt.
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

  // #6492 unit regression through the real worker transaction: deleting a
  // companion cancels pending/dispatching input and releases staged attachments.
  // Restart recovery is covered separately and must continue requeuing input.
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

  // Regression: beforeProviderStart marks accepted before Pi rejects image input.
  // Exercise the real worker transaction (db tier); the old dispatching-only CAS
  // silently left accepted_running blocking all later messages in this session.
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

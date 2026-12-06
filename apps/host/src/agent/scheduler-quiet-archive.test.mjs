/**
 * 测试价值：
 * - 生产入口与可观察结果：createHostQuietRunArchive().deleteUnusedIfUntouched（Host 侧清理未派发的
 *   每轮新建空会话），验证事务写 `unusedOnly: true`、发布 deleted 事件与释放 worktree/runtime，
 *   以及 profileHold 期间零写入与 PRECONDITION_FAILED 静默保留。
 * - 规则依据：archive-pauses-automations.md & architecture-invariants.md §5（Desktop 与 Host 共用主体双端对齐）。
 * - 现有覆盖缺口：Host 此前无 scheduler-quiet-archive 单元测试。
 * - 最小失败输入：profileHold 置位或 `unusedOnly` 竞态抛出 PRECONDITION_FAILED。
 * - tier：unit（内存 DB 替身，无文件 I/O 或子进程）。
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { clearCurrentDbClient, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.ts';
import { createHostQuietRunArchive } from './scheduler-quiet-archive.ts';

function makeFakeDb({ row, used = false, onTx }) {
  return {
    async queryOne(sql) {
      if (sql.includes('active_turn_started_at IS NOT NULL')) return used ? { hit: 1 } : null;
      if (sql.includes('FROM sessions s')) return row;
      return null;
    },
    async tx(name, args) {
      return onTx(name, args);
    },
  };
}

test('createHostQuietRunArchive deletes an unused per-round session, publishes deleted and runs afterDeleteUnused', async () => {
  const events = [];
  const row = { status: 'active', pinnedAt: null, queued: 1, snoozedAt: null };
  const db = makeFakeDb({
    row,
    onTx: (name, args) => {
      events.push(['tx', name, args]);
      return { archivedAt: null };
    },
  });
  setCurrentDbClient(db, 'test-owner');
  try {
    const archive = createHostQuietRunArchive({
      assertOwner: () => {},
      lastUserActionAt: () => 0,
      isBusy: () => false,
      hasPendingInput: () => false,
      flushQueueSnapshots: async (id) => {
        events.push(['flush', id]);
        row.queued = 0;
      },
      publish: () => events.push(['publish-archived']),
      publishDeleted: (id) => events.push(['publish-deleted', id]),
      afterDeleteUnused: async (id) => { events.push(['after-delete', id]); },
    });

    await archive.deleteUnusedIfUntouched('orphan-host', 1000);
    assert.deepEqual(events, [
      ['flush', 'orphan-host'],
      ['tx', 'sessions.setTerminalStatus', { sessionId: 'orphan-host', status: 'deleted', unusedOnly: true }],
      ['publish-deleted', 'orphan-host'],
      ['after-delete', 'orphan-host'],
    ]);
  } finally {
    clearCurrentDbClient(db);
  }
});

test('createHostQuietRunArchive skips DB writes while profileHold is active and treats unusedOnly PRECONDITION_FAILED as no-op', async () => {
  let txCalls = 0;
  let afterDeleteCalls = 0;
  let profileHeld = true;
  let txError = null;
  const db = makeFakeDb({
    row: { status: 'active', pinnedAt: null, queued: 0, snoozedAt: null },
    onTx: () => {
      txCalls += 1;
      if (txError) throw txError;
      return { archivedAt: null };
    },
  });
  setCurrentDbClient(db, 'test-owner');
  try {
    const archive = createHostQuietRunArchive({
      assertOwner: () => {},
      isProfileHeld: () => profileHeld,
      lastUserActionAt: () => 0,
      isBusy: () => false,
      hasPendingInput: () => false,
      publish: () => {},
      publishDeleted: () => {},
      afterDeleteUnused: () => { afterDeleteCalls += 1; },
    });

    await archive.deleteUnusedIfUntouched('held-orphan', 1000);
    assert.equal(txCalls, 0);
    assert.equal(afterDeleteCalls, 0);

    profileHeld = false;
    txError = Object.assign(new Error('Task is no longer unused'), { code: 'PRECONDITION_FAILED' });
    await archive.deleteUnusedIfUntouched('raced-orphan', 1000);
    assert.equal(txCalls, 1);
    assert.equal(afterDeleteCalls, 0);
  } finally {
    clearCurrentDbClient(db);
  }
});

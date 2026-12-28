import assert from 'node:assert/strict';
import test from 'node:test';

import type { DbClient } from '../../../desktop/src/main/localDb/client/DbClient.js';
import { compactHostToolResults } from './toolResultCompactionCore.js';
import { captureHostTaskWriteAdmission } from './provisional-session-commit.js';

function fixture() {
  const state = { held: false, holdGeneration: 0, ownerGeneration: 1, drains: 0, writes: 0 };
  const takeOver = () => { state.holdGeneration += 1; };
  const compact = (ports: { whileDraining?(): void; beforeCommit?(): void; assertCurrent?(): void } = {}) => compactHostToolResults({
    client: {
      async tx(_name: string, _args: unknown, _transfer: unknown, assertCurrent?: () => void) {
        ports.beforeCommit?.();
        assertCurrent?.();
        state.writes += 1;
        return { compactedRows: 0, originalBytes: 0 };
      },
    } as unknown as DbClient,
    sessionId: 'worker',
    async drainWrites() { state.drains += 1; ports.whileDraining?.(); },
    ...(ports.assertCurrent ? { assertCurrent: ports.assertCurrent } : {}),
  }, () => captureHostTaskWriteAdmission({
    readOwnerStamp: () => ({ dataOwnerId: 'account', ownerGeneration: state.ownerGeneration }),
    isOwnerBoundaryPending: () => false,
    profileHoldGeneration: () => state.holdGeneration,
    assertWritable() { if (state.held) throw new Error('held'); },
  }));
  return { state, takeOver, compact };
}

test('Host compacts an archived task only while it still owns the profile, even when the caller brings no check', async () => {
  const { state, takeOver, compact } = fixture();
  await compact();
  assert.equal(state.writes, 1);

  await compact({ whileDraining: takeOver });
  await compact({ beforeCommit: takeOver });
  await compact({ whileDraining: () => { state.ownerGeneration += 1; } });
  assert.deepEqual([state.drains, state.writes], [4, 1]);

  state.held = true;
  await compact();
  assert.deepEqual([state.drains, state.writes], [4, 1]);

  state.held = false;
  await compact();
  assert.deepEqual([state.drains, state.writes], [5, 2]);
});

test('Host keeps the caller check when it compacts an archived task', async () => {
  const { state, compact } = fixture();
  let current = true;
  const assertCurrent = () => { if (!current) throw new Error('operation ended'); };
  await compact({ assertCurrent });
  await compact({ assertCurrent, whileDraining: () => { current = false; } });
  assert.deepEqual([state.drains, state.writes], [2, 1]);
});

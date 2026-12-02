import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  markKnownOrcaWorkerSession,
  clearOrcaManualInterruptTestingState,
} from '../../../desktop/src/main/maker-ipc/orcaManualInterrupt.ts';
import { createHostProductTurn } from './product-turn.ts';

/**
 * 测试价值
 * - 生产入口与可观察结果：Host 的 product turn（apps/host/src/agent/product-turn.ts）在终态被
 *   自动续跑／上下文恢复扣住时调用 OrcaTeamService.revokeOutOfTurnWorkerTarget；可观察结果是
 *   这次终态登记的回合外补发资格被撤销。
 * - Bug 依据：#12206 的补发资格在终态登记时授予；被扣住的终态不是产品终态（这一轮还没结束），
 *   资格不撤销的话，退避期间的迟到文字会被当成这次派活的结果补发，还会让重试路径看到过期身份。
 * - 现有覆盖缺口：Host 的 product turn 没有单测文件，这条撤销路径完全没有覆盖。
 * - 最小失败输入：一个已知 Orca Worker 会话产生终态，capture 登记了补发资格，随后这次终态被扣住。
 * - tier：unit（内存 fake 的 Orca 团队服务，只断言撤销调用）。
 */
function fakeSession(id) {
  return { id, instanceId: 'instance-1', getTurnGeneration: () => 3 };
}

function harness() {
  const revoked = [];
  const restored = [];
  const team = {
    captureWorkerTerminalTurn: (sessionId) => ({
      sessionId,
      manualInterrupt: null,
      autoBridgeIdentity: null,
      outOfTurnTargetIdentity: { target: sessionId },
    }),
    revokeOutOfTurnWorkerTarget: (sessionId, capture) => { revoked.push({ sessionId, capture }); },
    restoreOutOfTurnWorkerTarget: (capture) => { restored.push(capture); },
    noteWorkerProductTerminal: () => {},
    handleWorkerTerminalTurn: async () => {},
  };
  const productTurn = createHostProductTurn({
    getBoundSession: () => undefined,
    getOrcaTeam: () => team,
    log: { warn: () => {} },
  });
  return { productTurn, revoked, restored };
}

test('a held Worker terminal revokes the out-of-turn report target its capture registered', () => {
  clearOrcaManualInterruptTestingState();
  markKnownOrcaWorkerSession('worker-session-1');
  const { productTurn, revoked } = harness();

  const owner = productTurn.capture(fakeSession('worker-session-1'), { type: 'done', data: { result: '好了' } });
  productTurn.revokeOutOfTurnTarget(owner);

  assert.equal(revoked.length, 1);
  assert.equal(revoked[0].sessionId, 'worker-session-1');
  assert.deepEqual(revoked[0].capture.outOfTurnTargetIdentity, { target: 'worker-session-1' });
  clearOrcaManualInterruptTestingState();
});

test('a session that is not an Orca Worker has no out-of-turn target to revoke', () => {
  clearOrcaManualInterruptTestingState();
  const { productTurn, revoked } = harness();

  const owner = productTurn.capture(fakeSession('plain-session'), { type: 'done', data: { result: '好了' } });
  productTurn.revokeOutOfTurnTarget(owner);

  assert.deepEqual(revoked, []);
});
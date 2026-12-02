import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  markKnownOrcaWorkerSession,
  clearOrcaManualInterruptTestingState,
} from '../../../desktop/src/main/maker-ipc/orcaManualInterrupt.ts';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHostProductTurn } from './product-turn.ts';
import { createHostAutoResume } from './auto-resume.ts';

/**
 * 测试价值
 * - 生产入口与可观察结果：Host 的 product turn（apps/host/src/agent/product-turn.ts）在终态被
 *   自动续跑／上下文恢复扣住时调用 OrcaTeamService.revokeOutOfTurnWorkerTarget；可观察结果是
 *   这次终态登记的回合外补发资格被撤销。被扣住的终态最终 surface 成产品终态时，
 *   auto-resume（apps/host/src/agent/auto-resume.ts）用当初那份 capture 调
 *   restoreOutOfTurnWorkerTarget 把资格放回来；只补落历史（flush）不放回。
 * - Bug 依据：#12206 的补发资格在终态登记时授予；被扣住的终态不是产品终态（这一轮还没结束），
 *   资格不撤销的话，退避期间的迟到文字会被当成这次派活的结果补发，还会让重试路径看到过期身份；
 *   撤销之后若不恢复，放弃续跑后子代理写出的最终回答会被默默丢掉。
 * - 现有覆盖缺口：Host 的 product turn 与 auto-resume 的 Orca 终态收口都没有单测文件，撤销与
 *   恢复这两条路径完全没有覆盖。
 * - 最小失败输入：一个已知 Orca Worker 会话产生终态，capture 登记了补发资格，随后这次终态被扣住
 *   （撤销）；以及被扣住的终态在续跑放弃时 surface（恢复）。
 * - tier：unit（内存 fake 的 Orca 团队服务；auto-resume 用临时 profile 目录，不起子进程、不调模型）。
 * - 实测耗时：本机单文件约 0.7 秒。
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

/**
 * The Host's auto-resume over a fake team: the suppressed-error bookkeeping the two tests below
 * drive is the real one (auto-resume.ts), so removing its restore call fails them.
 */
function autoResumeHarness(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-orca-restore-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const calls = { restored: [], handled: [] };
  const team = {
    noteWorkerProductTerminal: () => {},
    restoreOutOfTurnWorkerTarget: (capture) => { calls.restored.push(capture); },
    handleWorkerTerminalTurn: async (params) => { calls.handled.push(params); },
  };
  const autoResume = createHostAutoResume({
    userDataDir: () => home,
    coordinator: () => { throw new Error('no coordinator in this test'); },
    history: () => ({ onTurnErrorEvent: () => {}, markAutoResumeOutcome: async () => true }),
    getSession: () => null,
    createDbMessage: async () => undefined,
    getOrcaTeam: () => team,
    isProfileHeld: () => false,
    log: { debug: () => {}, info: () => {}, warn: () => {} },
  });
  return { autoResume, calls };
}

const SUPPRESSED_CAPTURE = {
  sessionId: 'worker-session-1',
  manualInterrupt: null,
  autoBridgeIdentity: null,
  outOfTurnTargetIdentity: { target: 'worker-session-1' },
};

test('a suppressed Worker terminal puts its out-of-turn report target back when it surfaces', t => {
  const { autoResume, calls } = autoResumeHarness(t);
  autoResume.autoResumeBookkeeping.stashSuppressedError('worker-session-1', { message: 'HTTP 502' }, 7, null);
  assert.equal(autoResume.autoResumeBookkeeping.stashOrcaSuppressedTerminal('worker-session-1', {
    status: 'error', finalText: '', diagnostic: 'HTTP 502', capture: SUPPRESSED_CAPTURE,
  }), true);

  autoResume.autoResumeBookkeeping.surfaceSuppressedError('worker-session-1', { attemptToken: 7 });

  assert.deepEqual(calls.restored, [SUPPRESSED_CAPTURE]);
  // The same held capture reaches the terminal handler: one identity, not a rebuilt one.
  assert.equal(calls.handled.length, 1);
  assert.equal(calls.handled[0].capture, SUPPRESSED_CAPTURE);
});

test('a suppressed Worker terminal that is only flushed into history is not put back', t => {
  const { autoResume, calls } = autoResumeHarness(t);
  autoResume.autoResumeBookkeeping.stashSuppressedError('worker-session-1', { message: 'HTTP 502' }, 7, null);
  autoResume.autoResumeBookkeeping.stashOrcaSuppressedTerminal('worker-session-1', {
    status: 'error', finalText: '', diagnostic: 'HTTP 502', capture: SUPPRESSED_CAPTURE,
  });

  autoResume.autoResumeBookkeeping.flushSuppressedError('worker-session-1', { attemptToken: 7 });

  assert.deepEqual(calls.restored, []);
  assert.deepEqual(calls.handled, []);
});

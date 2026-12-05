/*
 * 测试价值
 * - 生产入口与可观察结果：runPostUninstallSteps（apps/host/src/plugins/runtime.ts 的
 *   卸载后派生视图清理编排）。验证每个实际写入/推送前复核准入、准入丢失时只返回
 *   剩余步骤而不执行、单个步骤失败不阻断后续步骤。
 * - Bug／规则依据：预审 #3——卸载提交后跨 await 依次改写最近使用、推荐、未读，
 *   期间进入 held 仍继续写；要求绑定原 owner/代次，在每个写入与推送前复核，
 *   暂停时按原账号续办。
 * - 现有覆盖缺口：Host 运行时集成测试只覆盖"提交后立即 held"的整体暂停，
 *   没有覆盖"清理进行到一半时准入丢失"的逐步边界。
 * - 最小失败输入：第 3 步开始时准入抛错；第 2 步抛普通错误。
 * - tier：unit（纯函数，零 IO、零 Electron）。实测 < 10 毫秒。
 */

import assert from 'node:assert/strict';
import test from 'node:test';

import { PostUninstallSupersededError, runPostUninstallSteps } from './post-uninstall-cleanup.ts';

function recorder() {
  const ran = [];
  const warnings = [];
  return {
    ran,
    warnings,
    step: (name) => ({ name, run: () => { ran.push(name); } }),
    log: { warn: (message, meta) => warnings.push({ message, meta }) },
  };
}

test('runs every step in order while admission holds', async () => {
  const r = recorder();
  const outcome = await runPostUninstallSteps(
    [r.step('ledger'), r.step('recent'), r.step('unread')],
    { assertCurrent: () => {}, log: r.log },
  );
  assert.deepEqual(r.ran, ['ledger', 'recent', 'unread']);
  assert.deepEqual(outcome.pending, []);
});

test('stops before the write whose admission was withdrawn and returns the rest', async () => {
  const r = recorder();
  let checks = 0;
  const steps = [r.step('ledger'), r.step('recent'), r.step('unread'), r.step('library')];
  const outcome = await runPostUninstallSteps(steps, {
    // Admitted for the first two writes; the hold lands before the third.
    assertCurrent: () => { checks += 1; if (checks > 2) throw new Error('HOST_PROFILE_IN_USE_BY_DESKTOP'); },
    log: r.log,
  });
  assert.deepEqual(r.ran, ['ledger', 'recent']);
  assert.deepEqual(outcome.pending.map((step) => step.name), ['unread', 'library']);
});

test('a failing step is logged and does not block the remaining writes', async () => {
  const r = recorder();
  const outcome = await runPostUninstallSteps([
    r.step('ledger'),
    { name: 'recent', run: () => { throw new Error('store unavailable'); } },
    r.step('unread'),
  ], { assertCurrent: () => {}, log: r.log });
  assert.deepEqual(r.ran, ['ledger', 'unread']);
  assert.deepEqual(outcome.pending, []);
  assert.equal(r.warnings.length, 1);
  assert.equal(r.warnings[0].meta.step, 'recent');
  assert.match(r.warnings[0].meta.error, /store unavailable/);
});

test('pending steps resume exactly once admission returns', async () => {
  const r = recorder();
  const steps = [r.step('recent'), r.step('unread')];
  const first = await runPostUninstallSteps(steps, {
    assertCurrent: () => { throw new Error('HOST_PROFILE_IN_USE_BY_DESKTOP'); }, log: r.log,
  });
  assert.deepEqual(r.ran, []);
  assert.deepEqual(first.pending.map((step) => step.name), ['recent', 'unread']);

  const second = await runPostUninstallSteps(first.pending, { assertCurrent: () => {}, log: r.log });
  assert.deepEqual(r.ran, ['recent', 'unread']);
  assert.deepEqual(second.pending, []);
  assert.equal(second.superseded, false);
});

test('permanent supersession discards remaining steps immediately without deferring', async () => {
  const r = recorder();
  let checks = 0;
  const steps = [r.step('ledger'), r.step('recent'), r.step('unread'), r.step('library')];
  const outcome = await runPostUninstallSteps(steps, {
    assertCurrent: () => {
      checks += 1;
      if (checks > 1) throw new PostUninstallSupersededError('PLUGIN_REINSTALLED');
    },
    log: r.log,
  });
  assert.deepEqual(r.ran, ['ledger']);
  assert.deepEqual(outcome.pending, []);
  assert.equal(outcome.superseded, true);
  assert.deepEqual(r.warnings, []);
});

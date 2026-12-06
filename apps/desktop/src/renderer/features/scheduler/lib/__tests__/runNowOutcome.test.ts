/**
 * 测试价值
 * - 生产入口与可观察结果：isUnknownRunNowOutcome 对 renderer 实际收到的错误分类。
 * - 依据：Host 代理在 run-now 已送达但没拿到回执时返回 RESULT_UNKNOWN；其它错误码（含
 *   协商/发送前失败、业务拒绝）一律不是「结果未知」（reviewer-2 第 9 轮 P2）。
 * - 现有覆盖缺口：页面/toast 的集成路径；本测只锁定分类契约。
 * - 最小失败输入：正文里含 [CONNECTION_FAILED] 的 NOT_FOUND 被误判为 unknown。
 * - tier：unit。
 */
import { describe, expect, it } from 'vitest';

import { isUnknownRunNowOutcome } from '../runNowOutcome';

describe('run-now outcome classification', () => {
  it('treats only the Host result-unknown code as unknown', () => {
    expect(isUnknownRunNowOutcome(new Error(
      "Error invoking remote method 'maker:schedule:run-now': Error: [RESULT_UNKNOWN] The Host took the request; its answer never arrived",
    ))).toBe(true);
    expect(isUnknownRunNowOutcome(Object.assign(new Error('[RESULT_UNKNOWN] accepted'), {
      code: 'RESULT_UNKNOWN',
    }))).toBe(true);
  });

  it('keeps pre-send failures and typed rejections as failures', () => {
    // Negotiation or attach failed before the request was sent.
    expect(isUnknownRunNowOutcome(new Error(
      '[CONNECTION_FAILED] Lost the connection to the Host; try again',
    ))).toBe(false);
    // A definite answer whose text merely mentions another code.
    expect(isUnknownRunNowOutcome(new Error(
      '[NOT_FOUND] no schedule named [CONNECTION_FAILED]',
    ))).toBe(false);
    expect(isUnknownRunNowOutcome(Object.assign(new Error('[PRECONDITION_FAILED] held'), {
      code: 'PRECONDITION_FAILED',
    }))).toBe(false);
    expect(isUnknownRunNowOutcome(new Error('boom'))).toBe(false);
    expect(isUnknownRunNowOutcome(undefined)).toBe(false);
  });
});

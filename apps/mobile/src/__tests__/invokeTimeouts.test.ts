import { describe, expect, it } from 'vitest';
import { INVOKE_TIMEOUT_OVERRIDES_MS } from '@cindy/device-link';
import {
  MOBILE_INVOKE_TIMEOUT_OVERRIDES_MS,
  MOBILE_SCHEDULE_CHANNEL_TIMEOUT_MS,
  resolveMobileInvokeTimeoutMs,
} from '@/device-link/invokeTimeouts';

describe("resolveMobileInvokeTimeoutMs", () => {
  it("allows remote desktop capture and ICE to finish without widening other device reads", () => {
    expect(resolveMobileInvokeTimeoutMs("device-link:remote-desktop:v1")).toBe(
      59_000,
    );
    expect(resolveMobileInvokeTimeoutMs("device-link:state")).toBeUndefined();
    expect(resolveMobileInvokeTimeoutMs("device-link:remote-desktop:v1", [{ op: "heartbeat" }])).toBe(5_000);
    expect(resolveMobileInvokeTimeoutMs("device-link:remote-desktop:v1", [{ op: "offer" }])).toBe(59_000);
  });
  it("allows a large history row to finish on a slow link without widening small status reads", () => {
    expect(resolveMobileInvokeTimeoutMs("local-db:messages:list")).toBe(30_000);
    expect(resolveMobileInvokeTimeoutMs("maker:list-active")).toBeUndefined();
  });
  it("mobile 精确表优先:media / 文件搜索 / 词典学习保住收紧前的 30s 窗口", () => {
    expect(resolveMobileInvokeTimeoutMs("device-link:media:fetch")).toBe(
      30_000,
    );
    expect(resolveMobileInvokeTimeoutMs("file-browser:remote-op")).toBe(30_000);
    expect(resolveMobileInvokeTimeoutMs('device-link:voice:dictionary-learning')).toBe(30_000);
    expect(resolveMobileInvokeTimeoutMs('device-link:voice:transcribe')).toBe(30_000);
    expect(resolveMobileInvokeTimeoutMs('maker:fork')).toBe(30_000);
    expect(resolveMobileInvokeTimeoutMs('maker:fork-strip-encrypted')).toBe(30_000);
    expect(resolveMobileInvokeTimeoutMs('maker:rewind:commit')).toBe(30_000);
    expect(resolveMobileInvokeTimeoutMs('maker:get-context-usage')).toBe(30_000);
    expect(resolveMobileInvokeTimeoutMs('maker:usage:codex-rate-limits')).toBe(30_000);
    expect(resolveMobileInvokeTimeoutMs('maker:usage:codex-rate-limit-reset')).toBe(30_000);
    expect(resolveMobileInvokeTimeoutMs('maker:send')).toBe(30_000);
    expect(resolveMobileInvokeTimeoutMs('maker:regenerate-title')).toBe(30_000);
    expect(resolveMobileInvokeTimeoutMs('maker:create-session'))
      .toBe(INVOKE_TIMEOUT_OVERRIDES_MS['maker:create-session']);
    expect(resolveMobileInvokeTimeoutMs('maker:goal:set')).toBe(30_000);
    expect(resolveMobileInvokeTimeoutMs('maker:goal:resume')).toBe(30_000);
    expect(resolveMobileInvokeTimeoutMs('maker:message:delete')).toBe(30_000);
    expect(MOBILE_INVOKE_TIMEOUT_OVERRIDES_MS['device-link:media:fetch']).toBe(30_000);
    for (const channel of [
      'maker:session:enable-orca',
      'maker:session:disable-orca',
      'maker:worker:create',
      'maker:worker:dispatch-ui-assignment',
      'maker:worker:idle',
      'maker:worker:archive',
      'maker:worker:acknowledge-done',
      'maker:worker:switch-focus',
    ]) {
      expect(resolveMobileInvokeTimeoutMs(channel)).toBe(65_000);
    }
  });

  it('maker:schedule:* 前缀整类放宽:桌面 handler 会等 scheduler 就绪(30s 上限)', () => {
    expect(resolveMobileInvokeTimeoutMs('maker:schedule:list')).toBe(MOBILE_SCHEDULE_CHANNEL_TIMEOUT_MS);
    expect(resolveMobileInvokeTimeoutMs('maker:schedule:list-runs')).toBe(MOBILE_SCHEDULE_CHANNEL_TIMEOUT_MS);
    expect(resolveMobileInvokeTimeoutMs('maker:schedule:mark-run-read')).toBe(MOBILE_SCHEDULE_CHANNEL_TIMEOUT_MS);
    expect(MOBILE_SCHEDULE_CHANNEL_TIMEOUT_MS).toBeGreaterThan(30_000);
  });

  it('其余通道回退协议契约表;无登记则 undefined(client 默认 15s)', () => {
    for (const [channel, ms] of Object.entries(INVOKE_TIMEOUT_OVERRIDES_MS)) {
      expect(resolveMobileInvokeTimeoutMs(channel)).toBe(MOBILE_INVOKE_TIMEOUT_OVERRIDES_MS[channel] ?? ms);
    }
    expect(resolveMobileInvokeTimeoutMs('maker:get-capabilities')).toBe(
      INVOKE_TIMEOUT_OVERRIDES_MS['maker:get-capabilities'],
    );
  });
});

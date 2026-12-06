import { expect, it } from 'vitest';

import { resolveRunningIndicatorPhase } from '../features/cc-agent/lib/runningIndicatorPhase';

// Unit: 状态文案 → 动画阶段。Pi 推送 `Running <tool>…`（动词在前），其余引擎是 `<tool> running…`，
// 两种都必须落在 tool，否则超过阶段停留时间后像素猫会从奔跑退回坐姿。
it.each([
  ['Running bash…', 'tool'],
  ['Bash running…', 'tool'],
  ['Thinking…', 'thinking'],
])('maps %j to the %s phase', (status, phase) => {
  expect(resolveRunningIndicatorPhase({ status })).toBe(phase);
});

import { describe, expect, it } from 'vitest';

import { aggregateDeviceLamps } from '../deviceChips';

// 依据:「按设备查看」的标签要提示没在看的设备上有没有任务在跑、有没有未读
// (2026-12-06 用户定稿)。覆盖缺口:按设备分桶此前不存在;聚合口径本身由
// sessionLampAggregation.test.ts 覆盖,这里只验证分桶。最小失败输入:本机与两台
// 远程设备各一条任务。tier: unit。
describe('aggregateDeviceLamps', () => {
  it('reports each device from its own tasks only', () => {
    const lamps = aggregateDeviceLamps(
      [
        { id: 'local-running' },
        { id: 'mbp-error', deviceLinkDeviceId: 'mbp' },
        { id: 'mbp-done', deviceLinkDeviceId: 'mbp' },
        { id: 'studio-idle', deviceLinkDeviceId: 'studio' },
      ],
      {
        runningSessionIds: new Set(['local-running']),
        notifications: new Set(['mbp-error', 'mbp-done']),
        attentionKinds: new Map([
          ['mbp-error', 'error'],
          ['mbp-done', 'done'],
        ]),
        urgentSessionIds: new Set(),
      },
    );
    expect(Object.fromEntries(lamps)).toEqual({
      local: { running: true, dotTone: null },
      mbp: { running: false, dotTone: 'error' },
      studio: { running: false, dotTone: null },
    });
  });
});

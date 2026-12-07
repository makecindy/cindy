import { createContext } from 'react';

import type { SessionLampAggregate } from '../lib/sessionLampAggregation';

/**
 * 每台设备的聚合灯语（键：MACHINE_LOCAL / deviceId），供「按设备查看」的标签显示
 * 没在看的设备上有没有任务在跑、有没有未读。侧栏展开态提供；未提供时标签不带灯。
 */
export const DeviceLampsContext = createContext<ReadonlyMap<string, SessionLampAggregate> | null>(
  null,
);

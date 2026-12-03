/**
 * 模型选择器来源页里「其他电脑上的供应商」格(远程 Agent)。纯函数,不依赖设备与 i18n,
 * 供选择器的数据层与 iOS / Android 两套视图共用。
 */

/** 远程供应商格的稳定 id(与本机格的 'all' / 'favorites' / providerId 不会撞)。 */
export function remoteFilterId(deviceId: string, providerId: string): string {
  return `remote:${JSON.stringify([deviceId, providerId])}`;
}

/**
 * 来源页分块(块与块内顺序保持传入顺序)：
 * - `pinned`：最上面的「全部」「收藏」；
 * - `routes`：「智能路由」那一块——模型组和各个合并后的供应商(2026-11-30 用户裁决：合并后的供应商收在智能路由里)；
 * - `local`：被控电脑自己的插件引擎与各供应商(合并进路由的成员照常列在这里)；
 * - `devices`：其他电脑每台一块(块标题 = 电脑名)。
 */
export function groupSourceFilters<T extends { id: string; routeBlock?: true; remote?: { deviceId: string; deviceName: string } }>(
  filters: readonly T[],
): { pinned: T[]; routes: T[]; local: T[]; devices: { deviceId: string; name: string; filters: T[] }[] } {
  const pinned: T[] = [];
  const routes: T[] = [];
  const local: T[] = [];
  const devices: { deviceId: string; name: string; filters: T[] }[] = [];
  for (const filter of filters) {
    const remote = filter.remote;
    if (!remote) {
      (filter.routeBlock ? routes : filter.id === 'all' || filter.id === 'favorites' ? pinned : local).push(filter);
      continue;
    }
    const device = devices.find((item) => item.deviceId === remote.deviceId);
    if (device) device.filters.push(filter);
    else devices.push({ deviceId: remote.deviceId, name: remote.deviceName, filters: [filter] });
  }
  return { pinned, routes, local, devices };
}

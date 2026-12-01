import { deviceDisplayName } from '@/device-link/deviceName';
/**
 * 手机端语音词典展示模型(纯函数,不碰 UI 与网络)。
 *
 * 手机上的词典是**只读投影**:正本在电脑上,电脑之间用 CRDT 对等同步,手机拉一份
 * 快照用于润色。这里只负责「拿哪些电脑的词典」和「怎么排列词条」,让设置页那一层
 * 只剩渲染。
 */

import type { DeviceView, PresenceSnapshot } from '@cindy/device-link';

/** 桌面平台白名单:词典只存在于电脑上,手机之间不互相同步。 */
const DESKTOP_PLATFORMS = new Set(['darwin', 'win32', 'linux']);

export interface MobileVoiceDictionaryHost {
  deviceId: string;
  name: string;
  online: boolean;
}

/**
 * 从设备清单里筛出可能持有词典的电脑。
 *
 * 排除自己(手机没有词典正本)与非桌面平台;在线的排前面,便于用户先看到当前
 * 能拉到最新内容的那台。同名设备按 deviceId 兜底排序,保证顺序稳定。
 */
export function collectMobileVoiceDictionaryHosts(
  devices: readonly DeviceView[],
): MobileVoiceDictionaryHost[] {
  const mapped = devices
    .filter((device) => !device.isSelf && isDesktopDevice(device.platform))
    .map((device) => ({
      deviceId: device.deviceId,
      name: deviceDisplayName(device.deviceId, device.name),
      online: Boolean(device.online),
    }))
  ;
  return sortHosts(mapped);
}

/** 在线优先,其次按名称,最后用 deviceId 兜底 —— 顺序必须在多次渲染间稳定。 */
function sortHosts(hosts: MobileVoiceDictionaryHost[]): MobileVoiceDictionaryHost[] {
  return [...hosts].sort((a, b) => {
    if (a.online !== b.online) return a.online ? -1 : 1;
    return a.name.localeCompare(b.name) || (a.deviceId < b.deviceId ? -1 : 1);
  });
}

/**
 * 用一条 presence 事件修正电脑清单。
 *
 * 设备清单来自打开页面那一刻的 REST 快照;presence 是之后的增量真相。没见过的
 * 电脑要补进来(上线后才注册的),已知设备只更新在线状态与名字。返回原数组表示
 * 没有变化,避免无谓重渲染。
 */
export function patchMobileVoiceDictionaryHosts(
  hosts: readonly MobileVoiceDictionaryHost[],
  snapshot: PresenceSnapshot,
): readonly MobileVoiceDictionaryHost[] {
  // 无变化时返回原引用:presence 事件很密集(手机、其它电脑的上下线都会来),
  // 每次都造新数组会让设置页无谓重渲染。
  if (!snapshot?.deviceId || !isDesktopDevice(snapshot.platform)) return hosts;
  const name = deviceDisplayName(snapshot.deviceId, snapshot.deviceName || hosts.find((host) => host.deviceId === snapshot.deviceId)?.name);
  const index = hosts.findIndex((host) => host.deviceId === snapshot.deviceId);
  if (index < 0) {
    return sortHosts([...hosts, { deviceId: snapshot.deviceId, name, online: Boolean(snapshot.online) }]);
  }
  const previous = hosts[index];
  if (previous.online === Boolean(snapshot.online) && previous.name === name) return hosts;
  const next = [...hosts];
  next[index] = { ...previous, name, online: Boolean(snapshot.online) };
  return sortHosts(next);
}

export function isDesktopDevice(platform: string | null | undefined): boolean {
  return typeof platform === 'string' && DESKTOP_PLATFORMS.has(platform);
}

export * from './mobileVoiceDictionarySnapshot';

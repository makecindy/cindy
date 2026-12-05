/**
 * MenubarDeviceIconSync —— 把当前账号的设备图标偏好同步给菜单栏 / 托盘设备页。
 * ---------------------------------------------------------------------------
 * 自定义图标与已知官方云主机只存在 Renderer 的 localStorage 里，而设备页由 main 画
 * （macOS 原生菜单栏面板、Windows 托盘卡）。主窗口常驻挂载本组件：启动时推一次，之后
 * 任一窗口改了图标（storage 事件会同步到主窗口的 store）或切换账号时再推。
 * main 按同一套规则解析图标（menubar/deviceIcons.ts），这里只传用户的选择。
 */

import { useEffect, useRef, useSyncExternalStore } from 'react';

import { getDataOwnerGeneration, subscribeDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { createLogger } from '@/lib/logger';

import { useDeviceIconPreferences } from './deviceIconStore';

const log = createLogger('MenubarDeviceIconSync');

export function MenubarDeviceIconSync() {
  const preferences = useDeviceIconPreferences();
  const owner = useSyncExternalStore(subscribeDataOwnerGeneration, getDataOwnerGeneration);
  const pushed = useRef<{ preferences: typeof preferences; owner: typeof owner } | null>(null);
  useEffect(() => {
    if (!owner.dataOwnerId) return;
    if (pushed.current?.preferences === preferences && pushed.current.owner === owner) return;
    const attempt = { preferences, owner };
    pushed.current = attempt;
    void Promise.resolve(
      window.electronAPI.menubarSetDeviceIconPrefs({
        dataOwnerId: owner.dataOwnerId,
        ownerGeneration: owner.generation,
        icons: { ...preferences.icons },
        cloudIds: [...preferences.cloudIds],
      }),
    ).catch((error: unknown) => {
      // Let the next change retry instead of believing main has this snapshot.
      if (pushed.current === attempt) pushed.current = null;
      log.warn('failed to sync device icons to the menu bar panel', error);
    });
  }, [preferences, owner]);
  return null;
}

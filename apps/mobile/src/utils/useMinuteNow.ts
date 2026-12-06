import { useSyncExternalStore } from 'react';
import { AppState } from 'react-native';
import { createMinuteClock, type MinuteClockActivity } from '@cindy/maker-shared/minute-clock';

const appStateActivity: MinuteClockActivity = {
  // 启动初期 currentState 可能仍是 'unknown':只有明确在后台 / 即将切走时才暂停,未知按前台算。
  isActive: () => {
    const state = AppState.currentState;
    return state !== 'background' && state !== 'inactive';
  },
  watch(onChange) {
    const subscription = AppState.addEventListener('change', onChange);
    return () => subscription.remove();
  },
};

const minuteClock = createMinuteClock({ activity: appStateActivity });

/** 返回最近一次分钟心跳的墙钟毫秒;格式化时可直接用它,也可用实时 Date.now()。 */
export function useMinuteNow(): number {
  return useSyncExternalStore(minuteClock.subscribe, minuteClock.getSnapshot, minuteClock.getSnapshot);
}

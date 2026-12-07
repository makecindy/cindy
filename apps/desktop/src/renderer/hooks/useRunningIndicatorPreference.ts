/**
 * useRunningIndicatorPreference — 运行状态栏左侧动画的样式偏好(Settings → 外观 → 回复动效)。
 * ---------------------------------------------------------------------------
 * 四选一，默认 'sparkle'(2026-11-18 裁决：默认体验不变，其余为用户主动选用):闪光 / 点阵光球 /
 * 点阵(2026-12-03)/ 像素猫,都随运行阶段换动作。光球、闪光(2026-12-01)与点阵(2026-12-03)的颜色
 * 各存一项:预设 id 或自选 `#rrggbb`,默认分别是 'crimson'(绯红)、'orange' 与 'orange'(思考橙,即状态栏强调色)。
 *
 * 存储与 useStreamFadePreference 同一套落法(configuration-and-overrides §2/§4):
 * localStorage 只存 override，选回默认即删除 key；模块级内存值做跨实例 SoT，
 * `storage` 事件做跨窗口同步。系统 reduced-motion 不在这里处理——渲染侧改画静态帧。
 */

import { useCallback, useEffect, useState } from 'react';

import {
  MATRIX_PRESET_IDS,
  ORB_PRESET_IDS,
  SPARKLE_PRESET_IDS,
  parseColorChoice,
  type MatrixColorChoice,
  type OrbColorChoice,
  type SparkleColorChoice,
} from '@/features/cc-agent/lib/runningIndicatorPalette';

export type RunningIndicatorStyle = 'sparkle' | 'orb' | 'matrix' | 'cat';

interface PreferenceStore<T> {
  read: () => T;
  write: (next: T) => void;
  subscribe: (listener: () => void) => () => void;
}

/**
 * 一个 localStorage 偏好:只存 override,写回默认即删 key;模块级内存值是 SoT,
 * `storage` 事件同步其它窗口。persistDelayMs > 0 时落盘去抖(取色器拖动时连续触发),
 * 内存值与订阅者立即更新,界面不等落盘。
 */
function createPreferenceStore<T extends string>(
  key: string,
  defaultValue: T,
  parse: (raw: string | null) => T | null,
  persistDelayMs = 0,
): PreferenceStore<T> {
  let memoryValue: T | null = null;
  let persistTimer: ReturnType<typeof setTimeout> | null = null;
  const listeners = new Set<() => void>();
  let storageSubscribed = false;

  const read = (): T => {
    if (memoryValue !== null) return memoryValue;
    try {
      const parsed = parse(localStorage.getItem(key));
      if (parsed !== null) return (memoryValue = parsed);
    } catch {
      // localStorage 不可用——退回默认(不落定内存,留待后续写入)。
    }
    return defaultValue;
  };

  const persist = (next: T) => {
    try {
      if (next === defaultValue) {
        // 选回默认 = 清除 override(而非写入默认值快照)。
        localStorage.removeItem(key);
      } else {
        localStorage.setItem(key, next);
      }
    } catch {
      // localStorage 不可用——内存 SoT 已生效;仅跨窗口同步缺失。
    }
  };

  const write = (next: T) => {
    memoryValue = next;
    listeners.forEach((fn) => fn());
    if (persistDelayMs <= 0) {
      persist(next);
      return;
    }
    if (persistTimer) clearTimeout(persistTimer);
    persistTimer = setTimeout(() => {
      persistTimer = null;
      persist(next);
    }, persistDelayMs);
  };

  const onStorage = (e: StorageEvent) => {
    if (e.key !== key) return;
    memoryValue = parse(e.newValue) ?? defaultValue;
    listeners.forEach((fn) => fn());
  };

  const subscribe = (listener: () => void) => {
    listeners.add(listener);
    if (!storageSubscribed) {
      // 无订阅期间错过了其它窗口的 storage 事件:重新订阅时从存储刷新缓存。
      if (persistTimer === null) {
        try {
          memoryValue = parse(localStorage.getItem(key));
        } catch {
          // localStorage 不可用——保留现有内存值。
        }
      }
      window.addEventListener('storage', onStorage);
      storageSubscribed = true;
    }
    return () => {
      listeners.delete(listener);
      if (listeners.size === 0 && storageSubscribed) {
        window.removeEventListener('storage', onStorage);
        storageSubscribed = false;
      }
    };
  };

  return { read, write, subscribe };
}

function usePreference<T extends string>(store: PreferenceStore<T>): [T, (next: T) => void] {
  const [value, setValue] = useState<T>(store.read);
  const set = useCallback((next: T) => store.write(next), [store]);
  useEffect(() => {
    const sync = () => setValue(store.read());
    const unsubscribe = store.subscribe(sync);
    sync();
    return unsubscribe;
  }, [store]);
  return [value, set];
}

const styleStore = createPreferenceStore<RunningIndicatorStyle>('chat.runningIndicatorStyle', 'sparkle', (raw) =>
  raw === 'sparkle' || raw === 'orb' || raw === 'matrix' || raw === 'cat' ? raw : null,
);

// 颜色:取色器拖动时连续触发,界面立即跟随,落盘去抖 300ms。
const orbColorStore = createPreferenceStore<OrbColorChoice>('chat.runningIndicatorOrbColor', 'crimson', (raw) =>
  parseColorChoice(ORB_PRESET_IDS, raw), 300);
const sparkleColorStore = createPreferenceStore<SparkleColorChoice>('chat.runningIndicatorSparkleColor', 'orange', (raw) =>
  parseColorChoice(SPARKLE_PRESET_IDS, raw), 300);
const matrixColorStore = createPreferenceStore<MatrixColorChoice>('chat.runningIndicatorMatrixColor', 'orange', (raw) =>
  parseColorChoice(MATRIX_PRESET_IDS, raw), 300);

export function useRunningIndicatorPreference(): {
  style: RunningIndicatorStyle;
  setStyle: (next: RunningIndicatorStyle) => void;
} {
  const [style, setStyle] = usePreference(styleStore);
  return { style, setStyle };
}

export function useOrbColorPreference(): {
  color: OrbColorChoice;
  setColor: (next: OrbColorChoice) => void;
} {
  const [color, setColor] = usePreference(orbColorStore);
  return { color, setColor };
}

export function useSparkleColorPreference(): {
  color: SparkleColorChoice;
  setColor: (next: SparkleColorChoice) => void;
} {
  const [color, setColor] = usePreference(sparkleColorStore);
  return { color, setColor };
}

export function useMatrixColorPreference(): {
  color: MatrixColorChoice;
  setColor: (next: MatrixColorChoice) => void;
} {
  const [color, setColor] = usePreference(matrixColorStore);
  return { color, setColor };
}

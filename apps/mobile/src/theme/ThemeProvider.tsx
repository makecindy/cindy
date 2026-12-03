import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Appearance, StyleSheet, useColorScheme, type ViewStyle, type TextStyle, type ImageStyle } from 'react-native';
import { palettes, resolveThemeColors, DEFAULT_READING_SCALE, type ReadingScale, type ThemeColors, type ThemeMode } from './tokens';
import { ReadingScaleContext } from './ReadingScaleContext';
import { readReadingAppearance, saveReadingScale, saveColorBlindFriendly } from './readingAppearanceStore';
import {
  readThemePreference,
  resolveThemeMode,
  saveThemePreference,
  type ThemePreference,
} from './themePreferenceStore';

interface ThemeValue {
  mode: ThemeMode;
  colors: ThemeColors;
  /** 用户的显示模式偏好(含 'system');子树覆盖(ThemeOverrideProvider)不改变它。 */
  preference: ThemePreference;
  /** 已保存的偏好是否已读回;启动遮罩等它就绪后再释放,避免先按系统外观闪一下。 */
  preferenceReady: boolean;
  /**
   * 设置显示模式偏好:立即切换并同步原生外观,返回的 Promise 在持久化失败时 reject,
   * 调用方据此提示「未保存」(本次会话仍按新选择显示)。
   */
  setPreference: (next: ThemePreference) => Promise<void>;
  colorBlindFriendly: boolean;
  setReadingScale: (next: ReadingScale) => Promise<void>;
  setColorBlindFriendly: (next: boolean) => Promise<void>;
}

const ThemeContext = createContext<ThemeValue>({
  mode: 'light',
  colors: palettes.light,
  preference: 'system',
  preferenceReady: true,
  setPreference: async () => undefined,
  colorBlindFriendly: false,
  setReadingScale: async () => undefined,
  setColorBlindFriendly: async () => undefined,
});

/**
 * 让系统绘制的部分(原生菜单 / 面板 / 键盘 / 状态栏 / 玻璃材质)与 Cindy 色板同一模式:
 * 'system' 还原为 unspecified,浅色 / 深色强制对应外观。只改 JS 调用,不动原生配置。
 * 强制期间 useColorScheme 读到的是被强制的外观;还原后下一次渲染即读回系统值。
 */
function applyNativeScheme(preference: ThemePreference): void {
  Appearance.setColorScheme(preference === 'system' ? 'unspecified' : preference);
}

/**
 * 按显示模式偏好(默认跟随系统)向下提供当前主题色板。挂在 SafeAreaProvider 内、其它业务
 * Provider 之上。偏好读出是异步的:读回前按系统外观渲染,StartupSplashOverlay 以
 * `preferenceReady` 为释放条件之一,保证遮罩淡出时已是用户选择的模式。
 */
export function ThemeProvider({ children }: { children: ReactNode }) {
  const systemScheme = useColorScheme();
  const [preference, setPreferenceState] = useState<ThemePreference>('system');
  const [preferenceReady, setPreferenceReady] = useState(false);
  // 用户已手动选择过时置位:挂载期的异步读回不得覆盖更晚的手动选择。
  const [readingScale, setScale] = useState<ReadingScale>(DEFAULT_READING_SCALE);
  const [colorBlindFriendly, setFriendly] = useState(false);
  const chosen = useRef({ mode: false, scale: false, status: false });

  useEffect(() => {
    let cancelled = false;
    void Promise.all([readThemePreference(), readReadingAppearance()]).then(([stored, reading]) => {
      if (cancelled) return;
      if (!chosen.current.mode && stored !== 'system') {
        applyNativeScheme(stored);
        setPreferenceState(stored);
      }
      if (!chosen.current.scale) setScale(reading.scale);
      if (!chosen.current.status) setFriendly(reading.colorBlindFriendly);
      setPreferenceReady(true);
    });
    return () => {
      cancelled = true;
    };
  }, []);

  const setPreference = useCallback((next: ThemePreference) => {
    chosen.current.mode = true;
    applyNativeScheme(next);
    setPreferenceState(next);
    return saveThemePreference(next);
  }, []);

  const setReadingScale = useCallback((next: ReadingScale) => {
    chosen.current.scale = true;
    setScale(next);
    return saveReadingScale(next);
  }, []);
  const setColorBlindFriendly = useCallback((next: boolean) => {
    chosen.current.status = true;
    setFriendly(next);
    return saveColorBlindFriendly(next);
  }, []);
  const mode = resolveThemeMode(preference, systemScheme);
  const value = useMemo<ThemeValue>(
    () => ({ mode, colors: resolveThemeColors(mode, colorBlindFriendly), preference, preferenceReady,
      setPreference, colorBlindFriendly, setReadingScale, setColorBlindFriendly }),
    [mode, preference, preferenceReady, setPreference, colorBlindFriendly, setReadingScale, setColorBlindFriendly],
  );
  return <ThemeContext.Provider value={value}>
    <ReadingScaleContext.Provider value={readingScale}>{children}</ReadingScaleContext.Provider>
  </ThemeContext.Provider>;
}

/** 读取当前主题(mode + 色板)。用于 JSX 内联色:lucide `color=`、ActivityIndicator、placeholderTextColor 等。 */
export function useTheme(): ThemeValue {
  return useContext(ThemeContext);
}

/**
 * 子树级主题覆盖。为「登录首启亮色门」(DESIGN.md §16.5 主题跟随:首次打开
 * Cindy → 亮色登录;第二次起跟随)提供作用域强制 mode 的通道——只覆盖包裹的
 * 子树(登录界面),不影响全局 ThemeProvider 与其它界面。mode 传 null 时透传
 * 外层主题(等价不覆盖)。
 */
export function ThemeOverrideProvider({
  mode,
  children,
}: {
  mode: ThemeMode | null;
  children: ReactNode;
}) {
  const parent = useContext(ThemeContext);
  const value = useMemo<ThemeValue>(
    () => (mode == null ? parent : { ...parent, mode, colors: resolveThemeColors(mode, parent.colorBlindFriendly) }),
    [mode, parent],
  );
  return <ThemeContext.Provider value={value}>{children}</ThemeContext.Provider>;
}

type StyleFactory<T> = (colors: ThemeColors) => T;

/** Each stable palette (mode and status preference) owns its compiled styles. */
const sheetCache = new WeakMap<StyleFactory<unknown>, WeakMap<ThemeColors, unknown>>();

/**
 * 把"随主题变化的 StyleSheet"接入组件。
 *
 * @param make 一个 `(colors) => StyleSheet.create({...})` 工厂。
 *   ⚠️ **必须是模块级常量**(身份稳定),不要在组件体内内联定义——否则 WeakMap 缓存每次都 miss,
 *   退化成每帧新建 sheet,拖垮热路径。
 */
export function useThemedStyles<T extends { [K in keyof T]: ViewStyle | TextStyle | ImageStyle }>(make: StyleFactory<T>): T {
  const { colors } = useTheme();
  return useMemo(() => {
    const factory = make as StyleFactory<unknown>;
    let byPalette = sheetCache.get(factory);
    if (!byPalette) {
      byPalette = new WeakMap();
      sheetCache.set(factory, byPalette);
    }
    const cached = byPalette.get(colors);
    if (cached) return cached as T;
    const sheet = StyleSheet.create(make(colors));
    byPalette.set(colors, sheet);
    return sheet;
  }, [make, colors]);
}

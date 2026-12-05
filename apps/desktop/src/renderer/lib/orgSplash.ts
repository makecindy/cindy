import type { DesktopActiveOrgSplash } from '../../shared/orgSplash';

let cachedSplash: DesktopActiveOrgSplash | null | undefined;

/**
 * 首帧同步读取主进程落盘的企业启动图元数据（同进程单次读取缓存，冷启动零闪烁）。
 * 测试或未配置环境静默返回 null。
 */
export function readInitialDesktopOrgSplash(): DesktopActiveOrgSplash | null {
  if (cachedSplash !== undefined) return cachedSplash;
  try {
    cachedSplash = window.electronAPI?.authGetOrgSplashSync?.() ?? null;
  } catch {
    cachedSplash = null;
  }
  return cachedSplash;
}

export function resetDesktopOrgSplashCacheForTest(): void {
  cachedSplash = undefined;
}

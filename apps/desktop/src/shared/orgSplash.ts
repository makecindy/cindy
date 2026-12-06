/**
 * Desktop 端企业自定义启动图的共享跨进程契约（main ↔ preload ↔ renderer）。
 * 仅承载已落盘缓存的本地协议地址与基础展示参数，不含任何凭证或用户隐私。
 */
export type DesktopOrgSplashFitMode = 'cover' | 'contain';

export const AUTH_STARTUP_HINTS_SYNC_CHANNEL = 'auth:has-persisted-session-hint-sync';

export interface DesktopAuthStartupHints {
  hasPersistedSession: boolean;
  orgSplash: DesktopActiveOrgSplash | null;
}

export interface DesktopActiveOrgSplash {
  orgId: string;
  version: number;
  fitMode: DesktopOrgSplashFitMode;
  /** `cindy-media://org-splash/<sha256>.<ext>`，缺失为 null。 */
  lightSrc: string | null;
  /** `cindy-media://org-splash/<sha256>.<ext>`，缺失时 renderer 回退 lightSrc。 */
  darkSrc: string | null;
  bgLight: string | null;
  bgDark: string | null;
}

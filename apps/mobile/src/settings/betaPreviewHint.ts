/**
 * 手机端「设置 → 版本」下方的素雅尝鲜提示判定与区域链接。
 *
 * 采用纯 JS 方案：不声明 `itms-beta` URL scheme，不触碰原生 `Info.plist` /
 * runtime fingerprint，由官网下载页（`#ios`）统一承接正式版与 TestFlight Beta 入口。
 * 区域分流与 `legalLinks.ts` 同口径：global 走 `cindy.app`，cn / dev 走 `cindy.cn`。
 */
import { AUTH_REGION } from '@/config/env';

const CN_MOBILE_DOWNLOAD_URL = 'https://cindy.cn/download#ios';
const GLOBAL_MOBILE_DOWNLOAD_URL = 'https://cindy.app/download#ios';

/** 解析当前构建区域对应的官网 iOS 下载页入口。 */
export function resolveMobileDownloadPageUrl(authRegion: string = AUTH_REGION): string {
  return authRegion === 'global' ? GLOBAL_MOBILE_DOWNLOAD_URL : CN_MOBILE_DOWNLOAD_URL;
}

/**
 * 仅在 iOS 正式包且非审核模式时展示版本号下方的素雅尝鲜提示：
 * - Android 无 TestFlight 入口，不显示；
 * - 已是 TestFlight 构建时不重复提示；
 * - 审核模式下隐藏，避免触碰 App Store 审核边界。
 */
export function shouldShowIosBetaWebsiteHint(params: {
  platform: string;
  isReviewMode: boolean;
  isTestFlightBuild: boolean;
}): boolean {
  return params.platform === 'ios' && !params.isReviewMode && !params.isTestFlightBuild;
}

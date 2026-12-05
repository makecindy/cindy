/**
 * providerUpstreamErrorToast — 自定义供应商上游错误(main proxy 观察器分类广播)的 toast 呈现。
 *
 * 设计要点(对齐 systemNetworkErrorToast 模式):
 * - main 侧已按 (sessionId, providerId, code) 30s 节流,这里不再二次节流;
 * - 可重试 5xx(500/502/503/504/529 等)不弹全局 toast:CLI/proxy 会自动退避重试,
 *   重试耗尽后的真实失败由会话内 ErrorBanner 承载,避免瞬时网关超时/过载反复打扰;
 * - 只对当前可见窗口内处于前台可见状态的会话弹 toast:后台 Worker、定时任务、未打开会话、
 *   已折叠的 rail/侧栏或隐藏窗口一律静默,避免串台打扰用户正在看的会话;
 * - 文案走 i18n `providerError.<code>`(分类人话 + 行动建议),外层包
 *   `providerError.upstreamToast` 标明是哪个供应商;
 * - 其余可重试错误(如 429 限流)用 warning 级,不可重试错误(key 无效/模型不存在/wire 不兼容)
 *   用 error 级——需要用户去设置页修配置。
 */

import { i18n } from '@/i18n';

import { isWindowHidden } from './hiddenAnimationGate';
import { toast } from './toast';

import {
  isRetryableUpstream5xx,
  type ProviderErrorCode,
} from '../../shared/providerErrors';

export { isRetryableUpstream5xx };

export interface ProviderUpstreamErrorPayload {
  agent: 'claude-code' | 'codex' | 'pi';
  providerId: string;
  providerName?: string;
  sessionId?: string;
  code: ProviderErrorCode;
  retryable: boolean;
  status: number;
  detail?: string;
}

/** 当前窗口内处于前台可见状态的会话引用计数表(支持分屏/切换过渡期重叠挂载)。 */
const foregroundSessionCounts = new Map<string, number>();

/** 登记当前窗口可见前台会话；返回幂等注销函数供 useEffect cleanup 调用。 */
export function registerForegroundSession(sessionId: string): () => void {
  const normalized = sessionId.trim();
  if (!normalized) return () => {};
  foregroundSessionCounts.set(normalized, (foregroundSessionCounts.get(normalized) ?? 0) + 1);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const next = (foregroundSessionCounts.get(normalized) ?? 0) - 1;
    if (next <= 0) foregroundSessionCounts.delete(normalized);
    else foregroundSessionCounts.set(normalized, next);
  };
}

export function isForegroundSession(sessionId: string | undefined): boolean {
  const normalized = sessionId?.trim();
  return Boolean(normalized && (foregroundSessionCounts.get(normalized) ?? 0) > 0);
}

function isWindowVisibleToUser(): boolean {
  if (typeof document === 'undefined' || typeof window === 'undefined') return true;
  return document.visibilityState === 'visible' && !isWindowHidden();
}

/** exported for testing;正常订阅路径在 installProviderUpstreamErrorToastListener()。 */
export function handleProviderUpstreamError(payload: ProviderUpstreamErrorPayload): void {
  if (isRetryableUpstream5xx(payload)) return;
  if (!isForegroundSession(payload.sessionId)) return;
  if (!isWindowVisibleToUser()) return;
  const message = i18n.t(`providerError.${payload.code}`, {
    defaultValue: i18n.t('providerError.UNKNOWN'),
  });
  const text = i18n.t('providerError.upstreamToast', {
    provider: payload.providerName ?? payload.providerId,
    message,
  });
  if (payload.retryable) toast.warning(text);
  else toast.error(text);
}

/** 在 renderer 启动期挂一次(App.tsx);返回 unsubscribe 供 useEffect cleanup。 */
export function installProviderUpstreamErrorToastListener(): () => void {
  return window.electronAPI.maker.onProviderUpstreamError(handleProviderUpstreamError);
}

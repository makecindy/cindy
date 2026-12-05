/**
 * 智能路由里出现的供应商可以点进它在「模型供应商」里的详情(2026-11-28 用户裁决)：账号、登录、用量与账号的先后都在那一页管，
 * 智能路由只管选法与路由。由供应商页给出「这个来源有没有详情可看、怎么打开」(ProvidersSection 的 providerOpener)：
 * 本机的供应商与插件引擎、自己其他电脑上的、别人分享来的各有各的详情；没有详情的(对方离线读不到、不在供应商页里)不可点。
 * 打开后那一页上方有「返回智能路由」，回到原来的位置。
 */
import { createContext, useContext } from 'react';
import { ChevronRight } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { cn } from '@/lib/utils';

export interface ProviderSourceRef { providerId: string; agentDeviceId?: string | null }
export type ProviderOpener = (source: { providerId: string; agentDeviceId?: string }) => (() => void) | null;

/** 不在供应商页里(测试、别的窗口)时为 null：名字照常显示，只是不可点。 */
export const ProviderOpenerContext = createContext<ProviderOpener | null>(null);

/** 打开这个来源的供应商详情的函数；没有详情可看时为 null。 */
export function useProviderOpen(source: ProviderSourceRef | null | undefined): (() => void) | null {
  const opener = useContext(ProviderOpenerContext);
  if (!opener || !source) return null;
  return opener({ providerId: source.providerId, ...(source.agentDeviceId ? { agentDeviceId: source.agentDeviceId } : {}) });
}

/**
 * 一行说明里的名字，带箭头、可以点进它的详情：供应商(ProviderLink)与路由里引用的合并的供应商共用这一个写法。
 * `marker` 是给测试认的 data 属性。
 */
export function RowDetailLink({ name, label, onOpen, marker, className }: {
  name: string;
  /** 读屏名称，如「打开供应商：OpenAI」。 */
  label: string;
  onOpen(): void;
  marker?: Record<`data-${string}`, string>;
  className?: string;
}) {
  return (
    <button
      type="button"
      {...marker}
      data-settings-search-action="Opens the source details from a routing row without changing a setting"
      aria-label={label}
      onClick={onOpen}
      className={cn(
        // 左右各 4px 的悬停底色靠负外边距伸出去，名字不因此挪位；最大宽度把这 8px 算回来，否则名字会被挤得提前换行。
        'group/provider-link -mx-1 inline-flex min-w-0 max-w-[calc(100%+0.5rem)] items-center gap-0.5 rounded px-1 text-left outline-none',
        'transition-colors duration-[var(--motion-fast)] ease-[var(--motion-ease-out)] hover:bg-[var(--surface-hover)] focus-visible:ring-2 focus-visible:ring-[var(--focus-ring-soft)]',
        className,
      )}
    >
      <span className="min-w-0 [overflow-wrap:anywhere]">{name}</span>
      <ChevronRight size={12} aria-hidden className="shrink-0 text-[var(--text-tertiary)] transition-colors duration-[var(--motion-fast)] group-hover/provider-link:text-[var(--text-secondary)]" />
    </button>
  );
}

/** 一行里的供应商名字：有详情时是一个带箭头的文字按钮，没有时就是名字本身。 */
export function ProviderLink({ source, name, ariaName, className }: {
  source: ProviderSourceRef;
  name: string;
  /** 可选：读屏用的完整来源名称（当视觉标题已省略同路由品牌前缀时补全上下文）。 */
  ariaName?: string;
  className?: string;
}) {
  const { t } = useTranslation();
  const open = useProviderOpen(source);
  if (!open) return <>{name}</>;
  return (
    <RowDetailLink name={name} label={t('modelGroups.overview.openProvider', { name: ariaName ?? name })} onOpen={open} className={className}
      marker={{ 'data-provider-link': source.providerId }} />
  );
}

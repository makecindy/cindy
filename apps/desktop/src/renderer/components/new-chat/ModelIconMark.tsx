import { Sparkles } from 'lucide-react';
import { AnthropicMark } from '@/components/icons/AnthropicMark';
import { OpenAIMark } from '@/components/icons/OpenAIMark';
import { CindyMark } from '@/components/icons/CindyMark';
import { CustomProviderIcon } from '@/components/icons/CustomProviderIcon';
import { hasProviderLogo, ProviderLogoMark } from '@/components/icons/ProviderLogoMark';
import { isSourceRouteProviderId } from '@/features/model-groups/sourceRouteProviders';
import { providerMonogram } from '@/lib/providerModels';
import { resolveModelIconKind, type ProviderView } from '@cindy/model-providers';
import { isProviderLogoKind } from '@cindy/model-providers/branding';
import { cn } from '@/lib/utils';

// 来源供应商 → 单色官方 mark(fill=currentColor)。trigger 默认右间距 + trigger 文字色;
// 列表行前缀通过 colorClass / withMargin 改用 secondary 色 + 由 flex gap 控间距。
export function ProviderMark(props: Parameters<typeof DefaultProviderMark>[0] & {
  customIcon?: string;
}) {
  return (
    <CustomProviderIcon svg={props.customIcon} size={props.dense ? 12.3 : 13}
      className={cn(props.withMargin !== false && 'mr-1.5', 'shrink-0')}>
      <DefaultProviderMark {...props} />
    </CustomProviderIcon>
  );
}

function DefaultProviderMark({
  providerId,
  name,
  routing,
  logoKind,
  colorClass = 'text-[var(--model-trigger-text)]',
  withMargin = true,
  dense = false,
}: {
  providerId: string;
  name?: string;
  routing?: ProviderView['routing'];
  logoKind?: ProviderView['logoKind'];
  colorClass?: string;
  withMargin?: boolean;
  /** 列表行前缀用 dense:比 trigger 小一档(约 -10%)。两套静态尺寸,JIT 友好。 */
  dense?: boolean;
}) {
  const common = cn(withMargin && 'mr-1.5', 'shrink-0', colorClass);
  const markSize = dense ? 12.3 : 13;
  if (isProviderLogoKind(logoKind) || hasProviderLogo(providerId, routing)) {
    return (
      <ProviderLogoMark
        providerId={providerId}
        routing={routing}
        logoKind={logoKind}
        size={markSize}
        className={
          logoKind === 'xd'
            ? cn(dense ? 'h-[8.4px] w-[14.2px]' : 'h-[9px] w-[15px]', common)
            : common
        }
      />
    );
  }
  // 智能路由(合并了整个供应商、或自己排的那几条)没有品牌标时画路由图形，不画名字的第一个字(「智」)。
  if (isSourceRouteProviderId(providerId)) {
    return <Sparkles size={markSize} strokeWidth={2.2} aria-hidden className={common} />;
  }
  if (!name) return null;
  // 未知自定义供应商:首字母描边方盒(border 跟随 currentColor = colorClass 设定的文字色)。
  return (
    <span
      className={cn(
        withMargin && 'mr-1.5',
        'flex shrink-0 items-center justify-center rounded-[4px] border border-current font-semibold leading-none',
        dense ? 'h-[14.2px] w-[14.2px] text-10' : 'h-[15px] w-[15px] text-10',
        colorClass,
      )}
      aria-hidden
    >
      {providerMonogram(name)}
    </span>
  );
}

/**
 * 模型行 / trigger 的图标 —— 统一规则(桌面与手机同源,见 resolveModelIconKind):
 * 已选的连接图标优先，否则使用模型厂牌 `icon`，缺省时回落来源供应商标。
 * 禁止在客户端按 model id 猜厂牌。
 */
export function ModelIconMark({
  icon,
  customIcon,
  providerId,
  name,
  routing,
  logoKind,
  colorClass = 'text-[var(--model-trigger-text)]',
  withMargin = true,
  dense = false,
}: {
  /** 模型条目的展示图标 id(CatalogModel.icon);undefined = 未设定。 */
  icon?: string;
  customIcon?: string;
  /** 回落用的来源供应商 id / 展示名(与 ProviderMark 同语义)。 */
  providerId: string;
  name?: string;
  routing?: ProviderView['routing'];
  logoKind?: ProviderView['logoKind'];
  colorClass?: string;
  withMargin?: boolean;
  dense?: boolean;
}) {
  const kind = resolveModelIconKind(icon, logoKind, customIcon);
  if (kind) {
    const common = cn(withMargin && 'mr-1.5', 'shrink-0', colorClass);
    const markSize = dense ? 12.3 : 13;
    const Mark = kind === 'claude' ? AnthropicMark : kind === 'codex' ? OpenAIMark : CindyMark;
    return <Mark size={markSize} className={common} />;
  }
  return (
    <ProviderMark
      providerId={providerId}
      name={name}
      routing={routing}
      logoKind={logoKind}
      customIcon={customIcon}
      colorClass={colorClass}
      withMargin={withMargin}
      dense={dense}
    />
  );
}

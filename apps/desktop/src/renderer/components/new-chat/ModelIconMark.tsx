import { Box, Sparkles } from 'lucide-react';
import { AnthropicMark } from '@/components/icons/AnthropicMark';
import { OpenAIMark } from '@/components/icons/OpenAIMark';
import { RouteSourceMark } from '@/components/icons/RouteSourceMark';
import { modelBrand } from '@/lib/modelDisplayNames';
import { CindyMark } from '@/components/icons/CindyMark';
import { CustomProviderIcon } from '@/components/icons/CustomProviderIcon';
import { hasProviderLogo, ProviderLogoMark } from '@/components/icons/ProviderLogoMark';
import { isSourceRouteProviderId, sourceRouteCatalogModel } from '@/features/model-groups/sourceRouteProviders';
import { providerMonogram } from '@/lib/providerModels';
import { resolveModelIconKind, type ProviderView } from '@cindy/model-providers';
import { isProviderLogoKind } from '@cindy/model-providers/branding';
import { cn } from '@/lib/utils';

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
  if (isSourceRouteProviderId(providerId)) {
    return <Sparkles size={markSize} strokeWidth={2.2} aria-hidden className={common} />;
  }
  if (!name) return null;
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
  icon?: string;
  customIcon?: string;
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

export function SourceRouteModelMark({ modelId, className, size = 14 }: {
  modelId: string;
  className?: string;
  size?: number;
}) {
  const catalogModel = sourceRouteCatalogModel(modelId);
  const logoKind = (catalogModel && modelBrand(catalogModel)?.logoKind)
    ?? modelBrand({ id: modelId })?.logoKind
    ?? modelBrand({ id: modelId.slice(modelId.lastIndexOf('/') + 1) })?.logoKind;
  return (
    <RouteSourceMark markSize={size} className={className}>
      {logoKind ? <ProviderLogoMark providerId={logoKind} logoKind={logoKind} size={size} /> : <Box size={size} />}
    </RouteSourceMark>
  );
}

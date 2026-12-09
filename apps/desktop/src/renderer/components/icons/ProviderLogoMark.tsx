import {
  hasProviderLogo,
  CONNECTION_BRANDS, isConnectionBrand,
  isProviderLogoKind,
  PROVIDER_LOGO_PATHS,
  resolveProviderLogoKind,
  type ProviderLogoKind,
  type ProviderLogoRouting,
} from '@cindy/model-providers/branding';

import { AnthropicMark } from './AnthropicMark';
import { OpenAISpectrumMark } from './OpenAISpectrumMark';
import { OpenAIMark } from './OpenAIMark';
import { XDIncMark } from './XDIncMark';
import { CindyMark } from './CindyMark';

export { hasProviderLogo, resolveProviderLogoKind };
export type { ProviderLogoRouting };

interface ProviderLogoMarkProps {
  providerId: string;
  routing?: ProviderLogoRouting;
  logoKind?: ProviderLogoKind;
  size?: number;
  className?: string;
}

export function ProviderLogoMark({
  providerId,
  routing,
  logoKind,
  size = 14,
  className,
}: ProviderLogoMarkProps) {
  const selected = isProviderLogoKind(logoKind)
    ? logoKind
    : resolveProviderLogoKind(providerId, routing);
  const kind = isConnectionBrand(selected) ? CONNECTION_BRANDS[selected] : selected;
  if (!kind) return null;
  if (kind === 'anthropic') return <AnthropicMark size={size} className={className} />;
  if (kind === 'openai-spectrum') return <OpenAISpectrumMark size={size} className={className} />;
  if (kind === 'openai') return <OpenAIMark size={size} className={className} />;
  if (kind === 'cindy') return <CindyMark size={size} className={className} />;
  if (kind === 'xd') return <XDIncMark size={size} className={className} />;

  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      xmlns="http://www.w3.org/2000/svg"
      className={className}
      aria-hidden
    >
      <path d={PROVIDER_LOGO_PATHS[kind]} fill="currentColor" />
    </svg>
  );
}

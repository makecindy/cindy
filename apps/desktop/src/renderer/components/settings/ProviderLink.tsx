import { createContext, useContext } from 'react';
import { ChevronRight } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { cn } from '@/lib/utils';

export interface ProviderSourceRef { providerId: string; agentDeviceId?: string | null }
export type ProviderOpener = (source: { providerId: string; agentDeviceId?: string }) => (() => void) | null;

export const ProviderOpenerContext = createContext<ProviderOpener | null>(null);

export function useProviderOpen(source: ProviderSourceRef | null | undefined): (() => void) | null {
  const opener = useContext(ProviderOpenerContext);
  if (!opener || !source) return null;
  return opener({ providerId: source.providerId, ...(source.agentDeviceId ? { agentDeviceId: source.agentDeviceId } : {}) });
}

export function RowDetailLink({ name, label, onOpen, marker, className }: {
  name: string;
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

export function ProviderLink({ source, name, ariaName, className }: {
  source: ProviderSourceRef;
  name: string;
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

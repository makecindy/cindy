import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { RefreshCw, SlidersHorizontal } from 'lucide-react';

import type { AgentKind, ProviderView } from '@cindy/model-providers';

import { Spinner } from '@/components/ui/spinner';
import { Tip } from '@/components/ui/tooltip';
import { isDeviceModelVisible } from '@/lib/providerModels';
import { cn } from '@/lib/utils';

export interface ReadOnlyProviderModel {
  id: string;
  name: string;
}

const AGENT_ORDER: readonly AgentKind[] = ['claude-code', 'codex', 'pi'];

export function readOnlyProviderModels(
  provider: ProviderView | null,
  overrides: Record<string, boolean> | undefined,
): ReadOnlyProviderModel[] {
  if (!provider) return [];
  const seen = new Set<string>();
  const rows: ReadOnlyProviderModel[] = [];
  for (const agent of AGENT_ORDER) {
    for (const model of provider.models[agent] ?? []) {
      if (model.disabled || seen.has(model.id)) continue;
      if (!isDeviceModelVisible(overrides, agent, provider.id, model)) continue;
      seen.add(model.id);
      rows.push({ id: model.id, name: model.name || model.id });
    }
  }
  return rows;
}

export function ReadOnlyProviderModelSection({
  title,
  models,
  note,
  action,
  onRefresh,
  refreshing = false,
  onConfigure,
  configureLabel,
  testId,
}: {
  title: string;
  models: readonly ReadOnlyProviderModel[];
  note: string | null;
  action?: ReactNode;
  onRefresh?: () => void;
  refreshing?: boolean;
  onConfigure?: (model: ReadOnlyProviderModel) => void;
  configureLabel?: string;
  testId?: string;
}) {
  const { t } = useTranslation();
  const refreshLabel = t(refreshing
    ? 'settings.providers.models.refreshingAria'
    : 'settings.providers.models.refreshBuiltinAria');
  return (
    <div
      className="flex min-h-0 flex-1 flex-col border-t"
      style={{ borderColor: 'var(--settings-theme-card-border)' }}
    >
      <div className="flex shrink-0 items-baseline gap-2 px-5 pb-2 pt-3">
        <span className="text-13 font-medium" style={{ color: 'var(--settings-section-title)' }}>
          {title}
        </span>
        {note === null && (
          <span className="text-12 tabular-nums" style={{ color: 'var(--text-tertiary)' }}>
            {t('settings.providers.models.modelCount', { count: models.length })}
          </span>
        )}
        {onRefresh && (
          <Tip text={refreshLabel}>
            <button
              type="button"
              onClick={onRefresh}
              disabled={refreshing}
              aria-busy={refreshing}
              aria-label={refreshLabel}
              className={cn(
                'ml-auto flex h-7 w-7 shrink-0 select-none items-center justify-center self-center rounded-full transition-colors hover:bg-[var(--surface-hover)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring-soft)]',
                refreshing && 'cursor-not-allowed opacity-60',
              )}
              style={{ color: 'var(--text-secondary)' }}
            >
              <Spinner icon={RefreshCw} size={14} spinning={refreshing} />
            </button>
          </Tip>
        )}
      </div>
      {note !== null ? (
        <div className="flex flex-col items-start gap-2 px-5 pb-4">
          <p className="text-13 leading-[1.5]" style={{ color: 'var(--text-tertiary)' }}>
            {note}
          </p>
          {action}
        </div>
      ) : (
        <ul data-testid={testId} className="min-h-0 flex-1 overflow-y-auto px-2 pb-3">
          {models.map((model) => (
            <li
              key={model.id}
              className={cn(
                'flex items-center gap-3 rounded-lg px-3 py-2 text-13',
                onConfigure && 'transition-colors hover:bg-[var(--surface-hover)]',
              )}
              style={{ color: 'var(--text-primary)' }}
            >
              <span className="min-w-0 flex-1">
                <span className="block break-words">{model.name}</span>
                {model.id !== model.name && (
                  <span className="block break-all text-12 font-normal" style={{ color: 'var(--text-tertiary)' }}>
                    {model.id}
                  </span>
                )}
              </span>
              {onConfigure && (
                <Tip text={configureLabel ?? t('providerShare.received.modelSettings.configureAction')}>
                  <button
                    type="button"
                    data-testid="provider-share-model-configure"
                    data-settings-search-action="Open local context window and auto-compaction settings for this shared model"
                    onClick={() => onConfigure(model)}
                    aria-label={`${model.name} · ${configureLabel ?? t('providerShare.received.modelSettings.configureAction')}`}
                    className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-[var(--text-secondary)] transition-colors hover:bg-[var(--settings-menu-bg-hover)] hover:text-[var(--text-primary)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring-soft)]"
                  >
                    <SlidersHorizontal size={14} aria-hidden />
                  </button>
                </Tip>
              )}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

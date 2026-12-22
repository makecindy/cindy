import { ChevronDown } from 'lucide-react';
import { useEffect, useState, type Dispatch, type ReactNode, type SetStateAction } from 'react';

import { Collapse } from '@/components/ui/collapse';
import { cn } from '@/lib/utils';
import {
  activeImDefaultAgentSettings,
  type ImDefaultSettingsChannel,
} from '../../../shared/imDefaultSettings';
import { PLUGIN_ENGINE_DEFAULT_MODEL } from '../../../shared/pluginEngines';
import type { ImDefaultSettingsSummary } from './ImDefaultSettingsSection';

export function formatImDefaultRouteSummary(
  summary: ImDefaultSettingsSummary | null,
  t: (key: string) => string,
): string | null {
  if (!summary) return null;
  const agentLabel =
    summary.agentKind === 'acp'
      ? t('newChat.pluginEngines.genericName')
      : t(`settings.imBot.defaults.agents.${summary.agentKind}`);
  const modelLabel =
    summary.agentKind === 'acp' && summary.model === PLUGIN_ENGINE_DEFAULT_MODEL
      ? t('newChat.pluginEngines.defaultModel')
      : summary.model;
  return `${agentLabel} · ${modelLabel}`;
}

export function useImChannelSettingsSummary(
  channel: ImDefaultSettingsChannel,
): [ImDefaultSettingsSummary | null, Dispatch<SetStateAction<ImDefaultSettingsSummary | null>>] {
  const [summary, setSummary] = useState<ImDefaultSettingsSummary | null>(null);

  useEffect(() => {
    let cancelled = false;
    void window.electronAPI.maker
      .imDefaultSettingsGet(channel)
      .then((settings) => {
        if (cancelled) return;
        const active = activeImDefaultAgentSettings(settings);
        setSummary({
          agentKind: settings.agentKind,
          model: active.model,
          providerId: active.providerId,
          agentDeviceId: active.agentDeviceId ?? null,
        });
      })
      .catch(() => {
      });
    return () => {
      cancelled = true;
    };
  }, [channel]);

  return [summary, setSummary];
}

export function ImChannelSettingsCard({
  id,
  ariaLabel,
  title,
  description,
  status,
  routeSummary,
  headerAction,
  expanded,
  onToggle,
  staticOpen = false,
  children,
}: {
  id: string;
  ariaLabel?: string;
  title: string;
  description: string;
  status: ReactNode;
  routeSummary: ReactNode;
  headerAction?: ReactNode;
  expanded: boolean;
  onToggle: () => void;
  staticOpen?: boolean;
  children: ReactNode;
}) {
  const triggerId = `${id}-trigger`;
  const panelId = `${id}-panel`;

  return (
    <section
      id={id}
      aria-label={ariaLabel}
      className={cn(
        'overflow-hidden rounded-xl [container-type:inline-size]',
        'border border-[var(--settings-theme-card-border)]',
        'bg-[var(--settings-theme-card-bg)]',
      )}
    >
      {staticOpen ? (
        <div className="flex items-center">
          <div id={triggerId} className="flex min-h-[76px] min-w-0 flex-1 flex-wrap items-center gap-x-4 gap-y-2 px-4 py-3">
            <span className="min-w-0 flex-[1_1_12rem] [overflow-wrap:anywhere]">
              <span className="block text-14 font-medium leading-[1.3] text-[var(--settings-section-title)]">{title}</span>
              <span className="mt-1 block text-12 leading-[1.45] text-[var(--settings-section-desc)]">{description}</span>
            </span>
            <span className="ml-auto flex min-w-0 max-w-full items-center justify-end gap-3">
              {routeSummary ? (
                <span className="min-w-0 max-w-[220px] flex-1 text-right text-12 text-[var(--text-secondary)] [overflow-wrap:anywhere]">{routeSummary}</span>
              ) : null}
              <span className="inline-flex shrink-0 whitespace-nowrap">{status}</span>
            </span>
          </div>
          {headerAction ? <span className="flex shrink-0 items-center pr-4">{headerAction}</span> : null}
        </div>
      ) : (
      <div className="flex items-center transition-colors hover:bg-[var(--surface-hover-soft)]">
        <button
          type="button"
          id={triggerId}
          aria-expanded={expanded}
          aria-controls={panelId}
          onClick={onToggle}
          className={cn(
            'flex min-h-[76px] min-w-0 flex-1 select-none flex-wrap items-center gap-x-4 gap-y-2 px-4 py-3 text-left',
            'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--focus-ring)]',
          )}
        >
          <span className="min-w-0 flex-[1_1_12rem] [overflow-wrap:anywhere]">
            <span className="block text-14 font-medium leading-[1.3] text-[var(--settings-section-title)]">
              {title}
            </span>
            <span className="mt-1 block text-12 leading-[1.45] text-[var(--settings-section-desc)]">
              {description}
            </span>
          </span>

          <span className={cn(
            'ml-auto flex min-w-0 max-w-full items-center justify-end gap-3',
            routeSummary ? 'flex-[1_1_18rem]' : 'shrink-0',
          )}>
            {routeSummary ? (
              <span className="min-w-0 max-w-[220px] flex-1 text-right text-12 text-[var(--text-secondary)] [overflow-wrap:anywhere]">
                {routeSummary}
              </span>
            ) : null}
            <span className="inline-flex shrink-0 whitespace-nowrap">{status}</span>
            <ChevronDown
              size={17}
              aria-hidden
              className={cn(
                'shrink-0 text-[var(--settings-section-desc)]',
                'transition-transform duration-[var(--motion-base,200ms)] ease-[var(--motion-ease-move,cubic-bezier(0.4,0,0.2,1))] motion-reduce:duration-0',
                expanded && 'rotate-180',
              )}
            />
          </span>
        </button>
        {headerAction ? (
          <span className="flex shrink-0 items-center pr-4">{headerAction}</span>
        ) : null}
      </div>
      )}

      <Collapse
        open={staticOpen || expanded}
        id={panelId}
        role="region"
        aria-labelledby={triggerId}
        innerClassName="border-t border-[var(--settings-theme-card-border)]"
      >
        <div className="flex flex-col gap-5 p-4">{children}</div>
      </Collapse>
    </section>
  );
}

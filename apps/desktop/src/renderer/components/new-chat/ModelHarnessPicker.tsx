import { Check } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import type { UnifiedModelEntry } from '@cindy/model-providers';

import { PluginEngineIcon } from '@/components/icons/PluginEngineIcon';
import { cn } from '@/lib/utils';
import { MODEL_HARNESS_COLOR } from '@/lib/modelHarnessPresentation';
import { MODEL_PROTOCOL_LABEL } from '@/lib/modelProtocolLabel';
import type { PluginEngineChoice } from '@/lib/pluginEngineSelection';
import { ModelCompatibilityNotice } from './ModelCompatibilityNotice';
import { agentOptionOf } from './agentOptions';
import { agentKindOfEngine, engineOfAgentKind, type UnifiedEngine } from './unifiedModelSelection';

export interface HostRoutedPluginHarnessOption {
  engine: PluginEngineChoice;
  active: boolean;
  onSelect: () => void;
}

/**
 * Harness choices for one model row, recommended first, then native protocols, then
 * compatibility routes. Shared by the configuration flyout and the panel's quick-config
 * footer so both list the same engines in the same order.
 * Candidate membership already reflects the executing device's settings and availability:
 * never restore compatibility routes the user has turned off.
 */
export function harnessChoicesOf(
  entry: UnifiedModelEntry,
  value: UnifiedEngine,
  locked = false,
): UnifiedEngine[] {
  if (locked) return [value];
  const rank = (agent: UnifiedModelEntry['recommended']) =>
    agent === entry.recommended
      ? 0
      : entry.capabilities[agent]?.protocolMode === 'matching'
        ? 1
        : 2;
  return [...entry.candidates].sort((a, b) => rank(a) - rank(b)).map(engineOfAgentKind);
}

/** All available harnesses stay visible; protocol details do not compete with the choices. */
export function ModelHarnessPicker({
  entry,
  value,
  disabled = false,
  locked = false,
  selectOnClick = false,
  pluginHarnesses,
  onChange,
}: {
  entry: UnifiedModelEntry;
  value: UnifiedEngine;
  disabled?: boolean;
  locked?: boolean;
  /** An explicit choice also submits a model with a single available Harness. */
  selectOnClick?: boolean;
  /** Host-routed plugin harnesses compatible with this model row. */
  pluginHarnesses?: readonly HostRoutedPluginHarnessOption[];
  onChange: (engine: UnifiedEngine) => void;
}) {
  const { t } = useTranslation();
  const engines = harnessChoicesOf(entry, value, locked);
  const visiblePlugins = locked ? [] : (pluginHarnesses ?? []);
  const pluginActive = visiblePlugins.some((item) => item.active);
  const current = entry.capabilities[agentKindOfEngine(value)];
  const nativeApi = current?.nativeApi;
  const labelOf = (engine: UnifiedEngine) =>
    engine === 'cc' ? 'Claude Code' : agentOptionOf(engine).label;
  const detailOf = (engine: UnifiedEngine) => {
    const agent = agentKindOfEngine(engine);
    const capability = entry.capabilities[agent];
    const api = capability?.outboundApi && MODEL_PROTOCOL_LABEL[capability.outboundApi];
    return [
      labelOf(engine),
      api,
      // A served interface needs no label; only Cindy's local conversion or missing metadata is named.
      capability?.protocolMode !== 'matching' &&
        t(`settings.providers.models.advanced.protocol.${capability?.protocolMode ?? 'unknown'}`),
      agent === entry.recommended && t('newChat.modelSelector.unified.recommended'),
    ]
      .filter(Boolean)
      .join(' · ');
  };
  const interactive = !disabled && !locked && (selectOnClick || engines.length + visiblePlugins.length > 1);

  return (
    <div role="group" aria-label={t('settings.providers.models.advanced.engines')} className="pt-2">
      {engines.map((engine) => {
        const capability = entry.capabilities[agentKindOfEngine(engine)];
        const mode = capability?.protocolMode ?? 'unknown';
        const option = agentOptionOf(engine);
        const active = !pluginActive && value === engine;
        return (
          <div
            key={engine}
            className={cn(
              // 8px 行高亮档;悬停与共享菜单同一灰。模型菜单是「选中 = 勾 + 500」的例外:
              // 选中行保留整行底色和勾(DESIGN §4 Composer dropdown rows)。
              'relative flex min-h-7 items-center gap-1 rounded-lg pr-1',
              active && 'bg-sidebar-item-hover',
              interactive && 'hover:bg-sidebar-item-hover',
            )}
          >
            <button
              type="button"
              disabled={!interactive}
              onClick={() => interactive && onChange(engine)}
              aria-pressed={active}
              aria-label={detailOf(engine)}
              title={`${t('settings.providers.models.advanced.protocol.reference')}: ${
                (nativeApi && MODEL_PROTOCOL_LABEL[nativeApi]) ||
                t('settings.providers.models.advanced.undeclared')
              } · ${detailOf(engine)}`}
              data-engine-capsule={engine}
              data-engine-active={active ? 'true' : undefined}
              data-engine-support={mode}
              className={cn(
                'flex min-h-7 min-w-0 flex-1 items-center gap-1.5 rounded-lg px-1 text-left text-[var(--model-item-text)]',
                interactive && 'cursor-pointer after:absolute after:inset-0 after:rounded-lg',
                'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--model-dropdown-border)]',
                !interactive && 'cursor-default',
                disabled && 'opacity-50',
              )}
            >
              <span
                className="inline-flex h-4 w-4 shrink-0 items-center justify-center"
                style={{ color: MODEL_HARNESS_COLOR[agentKindOfEngine(engine)] }}
                aria-hidden
              >
                <option.Mark size={12} />
              </span>
              <span className="min-w-0 text-12 leading-4">{labelOf(engine)}</span>
            </button>
            {mode === 'compatibility' && (
              <span className="relative z-raised text-10 leading-4">
                <ModelCompatibilityNotice />
              </span>
            )}
            <Check size={12} aria-hidden className={cn('shrink-0', !active && 'invisible')} />
          </div>
        );
      })}
      {visiblePlugins.map(({ engine, active, onSelect }) => (
        <div
          key={`plugin:${engine.key}`}
          className={cn(
            'relative flex min-h-7 items-center gap-1 rounded-lg pr-1',
            active && 'bg-sidebar-item-hover',
            !disabled && 'hover:bg-sidebar-item-hover',
          )}
        >
          <button
            type="button"
            disabled={disabled}
            onClick={() => !disabled && onSelect()}
            aria-pressed={active}
            aria-label={engine.name}
            title={engine.description || engine.name}
            data-engine-capsule={`acp:${engine.key}`}
            data-engine-active={active ? 'true' : undefined}
            className={cn(
              'flex min-h-7 min-w-0 flex-1 items-center gap-1.5 rounded-lg px-1 text-left text-[var(--model-item-text)]',
              !disabled && 'cursor-pointer after:absolute after:inset-0 after:rounded-lg',
              'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--model-dropdown-border)]',
              disabled && 'cursor-default opacity-50',
            )}
          >
            <span className="inline-flex h-4 w-4 shrink-0 items-center justify-center" aria-hidden>
              <PluginEngineIcon iconDataUrl={engine.iconDataUrl} size={12} />
            </span>
            <span className="min-w-0 truncate text-12">{engine.name}</span>
          </button>
          <Check size={12} aria-hidden className={cn('shrink-0', !active && 'invisible')} />
        </div>
      ))}
    </div>
  );
}

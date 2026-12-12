import { useMemo } from 'react';

import { formatTokenCount } from '@/components/status/ContextWindowBudgetChip';
import { Select } from '@/components/ui/select';
import { SettingsRow } from '@/components/ui/settings-rows';
import { useModelContextLimit } from '@/hooks/useModelContextLimit';
import { useProviders } from '@/hooks/useProviders';
import type { BotModelRoute } from '../../../shared/botModelChain';
import {
  buildContextWindowBudgetOptions,
  contextWindowBudgetTierPercent,
  normalizeContextWindowBudget,
  resolveContextWindowBudgetBase,
} from '../../../shared/sessionContextWindowBudget';
import { resolveRouteContextWindowBounds } from '../../../shared/sessionContextWindow';
import { useBotTranslation } from './botPronounContext';

const FOLLOW_DEFAULT_VALUE = 'default';

function positive(value: number | null | undefined): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? Math.round(value)
    : null;
}

function routeMakerAgent(route: BotModelRoute | null) {
  if (!route || route.harness === 'acp' || route.agentDeviceId) return null;
  return route.harness === 'claude' ? 'claude-code' : route.harness;
}

export function botContextWindowDefaultWindow(
  catalog: Parameters<typeof resolveRouteContextWindowBounds>[0],
  route: BotModelRoute | null,
): number | null {
  const makerAgent = routeMakerAgent(route);
  if (!makerAgent || !route?.model) return null;
  const bounds = resolveRouteContextWindowBounds(catalog, makerAgent, route.providerId ?? null, route.model);
  return positive(bounds?.defaultWindow);
}

export function botContextWindowBudgetRowVisible(
  catalog: Parameters<typeof resolveRouteContextWindowBounds>[0],
  route: BotModelRoute | null,
  value: number | null | undefined,
): boolean {
  if (normalizeContextWindowBudget(value) !== null) return true;
  return botContextWindowDefaultWindow(catalog, route) !== null;
}

export function BotContextWindowBudgetSetting({
  title,
  hint,
  route,
  value,
  followedWindow = null,
  onChange,
  searchAction = "Sets this buddy's default context window; indexed by the buddy models section entry",
  disabled = false,
}: {
  title?: string;
  hint?: string;
  route: BotModelRoute | null;
  value: number | null | undefined;
  followedWindow?: number | null;
  onChange(next: number | null): void;
  searchAction?: string;
  disabled?: boolean;
}) {
  const { t } = useBotTranslation();
  const { providers } = useProviders();
  const makerAgent = routeMakerAgent(route);
  const providerId = route?.providerId ?? null;
  const model = route?.model ?? null;
  const bounds = useMemo(
    () =>
      makerAgent && model
        ? resolveRouteContextWindowBounds({ providers }, makerAgent, providerId, model)
        : null,
    [providers, makerAgent, providerId, model],
  );
  const limitProviderId = bounds?.providerId ?? providerId;
  const modelLimitView = useModelContextLimit(
    makerAgent && model && limitProviderId
      ? { agent: makerAgent, providerId: limitProviderId, modelId: model }
      : null,
  );
  const modelLimit = positive(modelLimitView.limit);
  const defaultWindow = positive(bounds?.defaultWindow);
  const maxWindow = positive(bounds?.maxWindow);
  const ceiling = [maxWindow, modelLimit]
    .filter((entry): entry is number => entry !== null)
    .reduce<number | null>((min, entry) => (min === null || entry < min ? entry : min), null);
  const effective = (tokens: number): number =>
    ceiling === null ? tokens : Math.min(tokens, ceiling);

  const options = useMemo(
    () =>
      defaultWindow === null
        ? []
        : buildContextWindowBudgetOptions({ defaultWindow, maxWindow, modelLimit }),
    [defaultWindow, maxWindow, modelLimit],
  );
  const stored = normalizeContextWindowBudget(value);
  const followed = positive(followedWindow) ?? defaultWindow;
  const boundsAvailable = defaultWindow !== null && options.length > 0;
  if (!boundsAvailable && stored === null) return null;

  let cardOptions: { value: string; label: string }[] = [];
  let cardValue = FOLLOW_DEFAULT_VALUE;
  if (boundsAvailable) {
    const tierBase = resolveContextWindowBudgetBase({ defaultWindow, maxWindow, modelLimit });
    const selectedTokens = stored ?? followed ?? defaultWindow;
    const selectOptions = options.map((option) => {
      if (option.kind === 'default') {
        return {
          value: FOLLOW_DEFAULT_VALUE,
          label: `${t('bots.model.contextWindow.followDefault')} · ${formatTokenCount(effective(followed ?? option.tokens))}`,
        };
      }
      const tokens = formatTokenCount(effective(option.tokens));
      const percent = contextWindowBudgetTierPercent(option.tokens, tierBase);
      return {
        value: String(option.tokens),
        label:
          percent === null
            ? tokens
            : `${t('ccAgent.contextWindowBudget.optionPercent', { percent })} · ${tokens}`,
      };
    });
    const selectedValue = stored === null ? FOLLOW_DEFAULT_VALUE : String(stored);
    if (!selectOptions.some((option) => option.value === selectedValue)) {
      selectOptions.push({
        value: selectedValue,
        label: formatTokenCount(effective(selectedTokens)),
      });
    }
    const uniqueOptions = selectOptions.filter(
      (option, index) => selectOptions.findIndex((entry) => entry.value === option.value) === index,
    );
    cardOptions = uniqueOptions;
    cardValue = selectedValue;
  } else if (stored !== null) {
    cardValue = String(stored);
    cardOptions = [
      { value: FOLLOW_DEFAULT_VALUE, label: t('bots.model.contextWindow.followDefault') },
      { value: String(stored), label: formatTokenCount(stored) },
    ];
  }

  return (
    <SettingsRow
      title={title ?? t('bots.model.contextWindow.title')}
      hint={hint ?? t('bots.model.contextWindow.hint')}
      wrap
      trailing={
        <Select
          data-settings-search-action={searchAction}
          label={t('bots.model.contextWindow.title')}
          value={cardValue}
          options={cardOptions}
          disabled={disabled}
          width="sm"
          onValueChange={(next) => {
            onChange(
              next === FOLLOW_DEFAULT_VALUE ? null : normalizeContextWindowBudget(Number(next)),
            );
          }}
        />
      }
    />
  );
}

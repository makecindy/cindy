import { Plug, Star } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { COMPOSER_MENU_ROW, menuRowAttrs } from '@/components/ui/menu-row';
import {
  pluginModelFavoriteKey,
  togglePluginModelFavorite,
  usePluginModelFavorites,
} from '@/features/cc-agent/pluginModelFavorites';
import { cn } from '@/lib/utils';
import type { GhostPickerModel } from '../../../shared/ghost';

export interface PluginModelsPickerProps {
  models: readonly GhostPickerModel[];
  active: GhostPickerModel | null;
  onSelect(model: GhostPickerModel): void;
}

export function matchPluginModels(models: readonly GhostPickerModel[], query: string): readonly GhostPickerModel[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return models;
  return models.filter((model) =>
    [model.name, model.description, model.pluginName].some((text) => text?.toLowerCase().includes(needle)));
}

export function PluginModelIcon({ model, size }: { model: GhostPickerModel; size: number }) {
  if (!model.pluginIcon) return <Plug size={size} aria-hidden className="shrink-0 text-[var(--text-secondary)]" />;
  return (
    <img
      src={model.pluginIcon}
      alt=""
      aria-hidden
      draggable={false}
      style={{ width: size, height: size }}
      className="shrink-0 rounded-[4px]"
    />
  );
}

export function PluginModelsSection({
  picker,
  query,
  onPicked,
  variant = 'all',
  allowFavorites = true,
}: {
  picker: PluginModelsPickerProps;
  query: string;
  onPicked(): void;
  variant?: 'all' | 'favorites';
  allowFavorites?: boolean;
}) {
  const { t } = useTranslation();
  const favorites = usePluginModelFavorites();
  const starEnabled = allowFavorites;
  const visible = variant === 'favorites'
    ? (starEnabled
        ? favorites.flatMap((key) => picker.models.filter((model) => pluginModelFavoriteKey(model) === key))
        : [])
    : matchPluginModels(picker.models, query);
  const groups = new Map<string, GhostPickerModel[]>();
  for (const model of visible) groups.set(model.pluginId, [...(groups.get(model.pluginId) ?? []), model]);
  if (groups.size === 0) return null;
  const translate = typeof t === 'function' ? t : ((key: string) => key);
  return (
    <>
      {[...groups.entries()].map(([pluginId, models]) => (
        <div key={pluginId} role="group" aria-label={models[0]!.pluginName}>
          <div className="flex items-center gap-1.5 px-2.5 pb-1 pt-2 text-12 font-medium leading-[1.33] text-[var(--cmd-palette-item-meta,var(--text-tertiary))]">
            <span className="truncate">{models[0]!.pluginName}</span>
          </div>
          {models.map((model) => {
            const selected = picker.active?.pluginId === pluginId && picker.active.id === model.id;
            const favKey = pluginModelFavoriteKey(model);
            const favorite = starEnabled && favorites.includes(favKey);
            const starLabel = favorite
              ? translate('newChat.modelSelector.unified.removeFavorite')
              : translate('newChat.modelSelector.unified.addFavorite');
            const choose = () => {
              picker.onSelect(model);
              onPicked();
            };
            return (
              <div
                key={model.id}
                role="option"
                aria-selected={selected}
                tabIndex={0}
                data-plugin-model={`${pluginId}:${model.id}`}
                data-state={selected ? 'checked' : undefined}
                {...menuRowAttrs()}
                onClick={choose}
                onKeyDown={(event) => {
                  if (event.key !== 'Enter' && event.key !== ' ') return;
                  event.preventDefault();
                  choose();
                }}
                className={cn(
                  COMPOSER_MENU_ROW,
                  'group/row flex w-full cursor-pointer flex-col px-3 py-2',
                  selected && 'bg-sidebar-item-hover data-[menu-active]:bg-transparent',
                )}
              >
                <div className="flex items-center gap-2">
                  <span className="flex h-[18px] w-[18px] shrink-0 items-center justify-center">
                    <PluginModelIcon model={model} size={16} />
                  </span>
                  <span className="min-w-0 truncate font-medium leading-5">{model.name}</span>
                  {starEnabled && (
                    <button
                      type="button"
                      data-plugin-model-favorite={`${pluginId}:${model.id}`}
                      aria-pressed={favorite}
                      title={starLabel}
                      aria-label={starLabel}
                      onClick={(event) => {
                        event.stopPropagation();
                        togglePluginModelFavorite(model);
                      }}
                      onKeyDown={(event) => event.stopPropagation()}
                      className={cn(
                        'ml-auto flex h-5 w-5 shrink-0 items-center justify-center rounded-lg transition-opacity duration-[var(--motion-fast)] ease-[var(--motion-ease-out)]',
                        favorite
                          ? 'text-[var(--favorite-star)] opacity-100'
                          : 'text-[var(--text-tertiary)] opacity-0 group-hover/row:opacity-100 focus-visible:opacity-100 hover:text-[var(--favorite-star)]',
                      )}
                    >
                      <Star size={14} fill={favorite ? 'currentColor' : 'none'} aria-hidden />
                    </button>
                  )}
                </div>
                {model.description && (
                  <div
                    title={model.description}
                    className="min-w-0 max-w-[36ch] truncate pl-[26px] pt-px text-12 font-normal leading-[1.4] text-[var(--text-secondary)]"
                  >
                    {model.description}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      ))}
    </>
  );
}

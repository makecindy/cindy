import { additionalSettings } from './AdditionalSettings.settings-search';
import { useSettingDefinition } from './useSettingDefinition';
import { useTranslation } from 'react-i18next';
import { GitBranch } from 'lucide-react';

import { SettingsRow } from '@/components/ui/settings-rows';
import { Switch } from '@/components/ui/switch';
import { useWorktreeModelNamingPreference } from '@/hooks/useWorktreeModelNamingPreference';
import { cn } from '@/lib/utils';
import { DefaultOverrideControls } from './DefaultOverrideControls';

export function WorktreeModelNamingCell() {
  const setting = useSettingDefinition(additionalSettings.worktreeModelNaming);
  const { t } = useTranslation();
  const { enabled, isCustomized, setEnabled } = useWorktreeModelNamingPreference();

  return (
    <SettingsRow
      {...setting.anchorProps}
      lead={
        <span
          className={cn(
            'flex h-9 w-9 shrink-0 items-center justify-center rounded-lg',
            'bg-[var(--settings-input-bg)]',
          )}
        >
          <GitBranch size={18} className="text-[var(--settings-section-title)]" />
        </span>
      }
      title={setting.title}
      hint={setting.description}
      trailing={
        <div className="flex items-center gap-2">
          <DefaultOverrideControls isCustomized={isCustomized} onReset={() => setEnabled(false)} />
          <Switch
            {...setting.controlProps}
            checked={enabled}
            onCheckedChange={setEnabled}
            aria-label={t('settings.worktreeModelNaming.toggleAria')}
          />
        </div>
      }
    />
  );
}

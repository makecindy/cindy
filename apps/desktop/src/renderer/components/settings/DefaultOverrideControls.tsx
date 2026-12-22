import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

import { Badge } from '@/components/ui/badge';
import { RestoreDefaultButton } from '@/components/ui/reset-buttons';

export function DefaultOverrideControls({
  isCustomized,
  disabled,
  alwaysVisible = false,
  showCustomizedBadge = isCustomized,
  label,
  onReset,
}: {
  isCustomized: boolean;
  disabled?: boolean;
  alwaysVisible?: boolean;
  showCustomizedBadge?: boolean;
  label?: string;
  onReset: () => void;
}) {
  const { t } = useTranslation();
  if (!isCustomized && !alwaysVisible) return null;

  const resetDisabled = disabled || !isCustomized;

  return (
    <div className="flex shrink-0 items-center gap-2">
      {isCustomized && showCustomizedBadge ? (
        <Badge>
          {t('settings.defaults.customizedBadge')}
        </Badge>
      ) : null}
      <RestoreDefaultButton
        data-settings-search-action="Restore this setting to its default value"
        label={label}
        onClick={onReset}
        disabled={resetDisabled}
      />
    </div>
  );
}

export interface DefaultOverrideReset {
  customized: boolean;
  disabled?: boolean;
  onReset(): void;
}

export function withDefaultOverride(control: ReactNode, reset?: DefaultOverrideReset) {
  if (!reset) return control;
  return (
    <div className="flex shrink-0 items-center gap-2">
      <DefaultOverrideControls
        isCustomized={reset.customized}
        disabled={reset.disabled}
        onReset={reset.onReset}
      />
      {control}
    </div>
  );
}

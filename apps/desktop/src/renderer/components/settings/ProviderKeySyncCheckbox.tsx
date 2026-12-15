import type { ChangeEventHandler } from 'react';
import { Checkbox } from '@/components/ui/checkbox';
import { providersSettings } from './ProvidersSection.settings-search';

export function ProviderKeySyncCheckbox({ checked, disabled, onChange }: {
  checked: boolean;
  disabled: boolean;
  onChange: ChangeEventHandler<HTMLInputElement>;
}) {
  return (
    <Checkbox
      data-setting-id={providersSettings.connectionKeys.id}
      checked={checked}
      disabled={disabled}
      onChange={onChange}
    />
  );
}

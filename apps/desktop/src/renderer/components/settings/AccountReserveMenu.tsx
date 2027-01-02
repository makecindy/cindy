import { ShieldCheck } from 'lucide-react';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useConfirmDialog } from '@/components/ui/confirm-dialog-provider';
import {
  DropdownMenuCheckboxItem,
  DropdownMenuItem,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
} from '@/components/ui/dropdown-menu';
import { ACCOUNT_RESERVE_PRESETS, MAX_ACCOUNT_RESERVE_PERCENT } from '../../../shared/accountReserve';
import { providersSettings } from './ProvidersSection.settings-search';
import { SettingsTextInput } from './SettingsTextInput';

const CUSTOM = 'custom';
const MENUS_SIDE_BY_SIDE_PX = 600;

function ReserveInput({ initial, onChange }: { initial: number; onChange: (percent: number) => void }) {
  const { t } = useTranslation();
  const [draft, setDraft] = useState(initial > 0 ? String(initial) : '');
  return (
    <SettingsTextInput
      data-setting-id={providersSettings.subscriptionAccounts.id}
      aria-label={t('subscriptionAccounts.reserve.menu')}
      value={draft}
      inputMode="numeric"
      maxLength={2}
      autoFocus
      inputClassName="tabular-nums"
      onChange={(value) => {
        const digits = value.replace(/[^0-9]/g, '');
        setDraft(digits);
        onChange(Math.min(MAX_ACCOUNT_RESERVE_PERCENT, Number(digits)));
      }}
    />
  );
}

export function AccountReserveMenu({ name, percent, untilReset, disabled, onChange, onApplyToAll }: {
  name: string;
  percent: number;
  untilReset: boolean;
  disabled?: boolean;
  onChange: (change: { reservePercent?: number; reserveUntilReset?: boolean }) => void;
  onApplyToAll?: () => void;
}) {
  const { t } = useTranslation();
  const { confirm } = useConfirmDialog();
  const isPreset = (ACCOUNT_RESERVE_PRESETS as readonly number[]).includes(percent);
  const choose = async () => {
    let next = percent;
    const ok = await confirm({
      title: t('subscriptionAccounts.reserve.customTitle', { name }),
      description: t('subscriptionAccounts.reserve.customHint'),
      content: <ReserveInput initial={percent} onChange={(value) => { next = value; }} />,
      confirmText: t('settings.providers.custom.save'),
      cancelText: t('settings.providers.custom.cancel'),
    });
    if (ok && next !== percent) onChange({ reservePercent: next });
  };
  return (
    <DropdownMenuSub>
      <DropdownMenuSubTrigger disabled={disabled}>
        <ShieldCheck size={18} className="mr-2.5" />
        {t('subscriptionAccounts.reserve.menu')}
      </DropdownMenuSubTrigger>
      <DropdownMenuSubContent className="max-w-64" sideOffset={Math.min(0, window.innerWidth - MENUS_SIDE_BY_SIDE_PX)}>
        <DropdownMenuRadioGroup
          value={isPreset ? String(percent) : CUSTOM}
          onValueChange={(value) => { if (value !== CUSTOM) onChange({ reservePercent: Number(value) }); }}
        >
          {ACCOUNT_RESERVE_PRESETS.map((preset) => (
            <DropdownMenuRadioItem key={preset} value={String(preset)} className="tabular-nums">
              {preset === 0 ? t('subscriptionAccounts.reserve.none') : `${preset}%`}
            </DropdownMenuRadioItem>
          ))}
          <DropdownMenuRadioItem value={CUSTOM} className="tabular-nums" onSelect={() => void choose()}>
            {isPreset ? t('subscriptionAccounts.reserve.custom') : t('subscriptionAccounts.reserve.customValue', { percent })}
          </DropdownMenuRadioItem>
        </DropdownMenuRadioGroup>
        <DropdownMenuSeparator />
        <DropdownMenuCheckboxItem
          checked={!untilReset}
          disabled={percent === 0}
          onCheckedChange={(release) => onChange({ reserveUntilReset: release !== true })}
        >
          {t('subscriptionAccounts.reserve.autoRelease')}
        </DropdownMenuCheckboxItem>
        {onApplyToAll && (
          <DropdownMenuItem className="pl-8" onSelect={onApplyToAll}>
            {t('subscriptionAccounts.reserve.applyAll')}
          </DropdownMenuItem>
        )}
      </DropdownMenuSubContent>
    </DropdownMenuSub>
  );
}

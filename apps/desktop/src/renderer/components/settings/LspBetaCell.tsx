import { additionalSettings } from './AdditionalSettings.settings-search';
import { useSettingDefinition } from './useSettingDefinition';
import { useCallback, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { Switch } from '@/components/ui/switch';
import { SettingsRow } from '@/components/ui/settings-rows';
import { toast } from '@/lib/toast';
import { createLogger } from '@/lib/logger';
import { useLspMode } from '@/hooks/useLspMode';
import { saveLspMode } from '@/lib/lspModeStore';
import { withDefaultOverride, type DefaultOverrideReset } from './DefaultOverrideControls';

const log = createLogger('LspBetaCell');

export function LspBetaCell() {
  const { t } = useTranslation();
  const { enabled, setEnabled } = useLspMode();
  const [pending, setPending] = useState(false);

  const handleToggle = useCallback(
    async (next: boolean) => {
      const prev = enabled;
      setEnabled(next);
      setPending(true);
      try {
        await saveLspMode(next);
        toast.success(
          next
            ? t('settings.lspMode.toast.enabled')
            : t('settings.lspMode.toast.disabled'),
        );
      } catch (err) {
        log.warn('lspModeSet failed', err);
        toast.error(err instanceof Error ? err.message : t('settings.lspMode.toast.toggleFailed'));
        setEnabled(prev);
      } finally {
        setPending(false);
      }
    },
    [enabled, setEnabled, t],
  );

  return <LspBetaCellView enabled={enabled} pending={pending} handleToggle={handleToggle} />;
}

export function LspBetaCellView({
  enabled,
  pending,
  handleToggle,
  reset,
}: {
  enabled: boolean;
  pending: boolean;
  handleToggle: (next: boolean) => Promise<void>;
  reset?: DefaultOverrideReset;
}) {
  const { t } = useTranslation();
  const setting = useSettingDefinition(additionalSettings.lsp);
  const title = setting.title;
  const description = setting.description;

  return (
    <SettingsRow
      {...setting.anchorProps}
      title={title}
      hint={description}
      trailing={withDefaultOverride(
        <Switch
          {...setting.controlProps}
          checked={enabled}
          disabled={pending}
          onCheckedChange={(v) => void handleToggle(v)}
          aria-label={t('settings.lspMode.toggleAria')}
        />,
        reset,
      )}
    />
  );
}

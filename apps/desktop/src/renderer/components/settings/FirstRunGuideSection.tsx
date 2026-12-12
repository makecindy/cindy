import { useTranslation } from 'react-i18next';

import { Button } from '@/components/ui/button';
import { SettingsCard, SettingsRow, SettingsSection } from '@/components/ui/settings-rows';
import { openFirstRunGuide } from '@/features/first-run-guide/firstRunGuideStore';

export function FirstRunGuideSection() {
  const { t } = useTranslation();
  return (
    <SettingsSection title={t('firstRunGuide.settings.title')}>
      <SettingsCard>
        <SettingsRow
          title={t('firstRunGuide.settings.description')}
          trailing={
            <Button
              data-settings-search-action="Reopen the get-started guide"
              variant="secondary"
              size="md"
              className="shrink-0"
              onClick={() => openFirstRunGuide({ manual: true, migration: false, legacyMigrated: false })}
            >
              {t('firstRunGuide.settings.open')}
            </Button>
          }
        />
      </SettingsCard>
    </SettingsSection>
  );
}

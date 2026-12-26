import { personalizationDetailsSettings } from './PersonalizationDetails.settings-search';
import { tipsSettings } from './TipsSection.settings-search';

import { useCallback } from 'react';
import { useTranslation } from 'react-i18next';
import { Sparkles } from 'lucide-react';

import { cn } from '@/lib/utils';
import { useAuth } from '@/contexts/AuthContext';
import { Switch } from '@/components/ui/switch';
import { SettingsCard, SettingsRow, SettingsSection } from '@/components/ui/settings-rows';
import { usePromptRecommendationPreference } from '@/hooks/usePromptRecommendationPreference';

import { ChatEmbeddingCell } from './ChatEmbeddingCell';
import { MessageNavRailCell } from './MessageNavRailCell';
import { SessionRecapCell } from './SessionRecapCell';
import { SilentEncryptedRetryCell } from './SilentEncryptedRetryCell';
import { WorktreeModelNamingCell } from './WorktreeModelNamingCell';
import { additionalSettings } from './AdditionalSettings.settings-search';

export function TipsSection() {
  const { t } = useTranslation();
  const { mode } = useAuth();
  const { enabled: recommendationEnabled, setEnabled: setRecommendationEnabled } =
    usePromptRecommendationPreference();

  const handleRecommendationToggle = useCallback(
    (next: boolean) => {
      setRecommendationEnabled(next);
    },
    [setRecommendationEnabled],
  );

  return (
    <SettingsSection
      title={t(personalizationDetailsSettings.compatModeTitle.titleKey)}
      description={t('settings.compatMode.description')}
    >
      <SettingsCard>
        <SettingsRow
          lead={
            <span
              className={cn(
                'flex h-9 w-9 shrink-0 items-center justify-center rounded-lg',
                'bg-[var(--settings-input-bg)]',
              )}
            >
              <Sparkles size={18} className="text-[var(--settings-section-title)]" />
            </span>
          }
          title={<span id={tipsSettings.promptRecommendationLabel.targetId}>{t(tipsSettings.promptRecommendationLabel.titleKey)}</span>}
          hint={t(tipsSettings.promptRecommendationLabel.descriptionKey)}
          trailing={
            <Switch data-setting-id={tipsSettings.promptRecommendationLabel.id}
              checked={recommendationEnabled}
              onCheckedChange={handleRecommendationToggle}
              aria-label={t('settings.promptRecommendation.toggleAria')}
            />
          }
        />
        <SilentEncryptedRetryCell />
        {additionalSettings.chatEmbedding.isVisible({ mode }) ? <ChatEmbeddingCell /> : null}
        <MessageNavRailCell />
        <SessionRecapCell />
        <WorktreeModelNamingCell />
      </SettingsCard>
    </SettingsSection>
  );
}

export function TipsSectionView({
  children,
  headingStatus,
}: {
  children: React.ReactNode;
  headingStatus?: React.ReactNode;
}) {
  const { t } = useTranslation();
  return (
    <SettingsSection
      title={t(personalizationDetailsSettings.compatModeTitle.titleKey)}
      description={t('settings.compatMode.description')}
      action={headingStatus}
    >
      <SettingsCard>{children}</SettingsCard>
    </SettingsSection>
  );
}

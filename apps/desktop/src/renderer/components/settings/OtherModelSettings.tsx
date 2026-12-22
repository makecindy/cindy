import { useTranslation } from 'react-i18next';

import { useAuth } from '@/contexts/AuthContext';

import { AuxiliaryModelSection } from './AuxiliaryModelSection';
import { BuddyModelSettings } from './BuddyModelSettings';
import { personalizationDetailsSettings } from './PersonalizationDetails.settings-search';
import { personalizationSettings } from './PersonalizationSettings.settings-search';
import { SubagentModelSection } from './SubagentModelSection';
import { TranslationRelaySection } from './TranslationRelaySection';

export function OtherModelSettings({ onOpenBuddyDevice }: { onOpenBuddyDevice?(deviceId: string): void } = {}) {
  const { t } = useTranslation();
  const { mode, dataOwnerId } = useAuth();
  return (
    <>
      <section id={personalizationSettings.subagents.targetId} aria-label={t(personalizationSettings.subagents.titleKey)}>
        <SubagentModelSection key={`subagent-models:${mode}:${dataOwnerId ?? 'none'}`} />
      </section>
      <section id={personalizationDetailsSettings.auxiliaryModelsTitle.targetId} aria-label={t(personalizationSettings.auxiliaryModels.titleKey)}>
        <AuxiliaryModelSection key={`auxiliary-models:${mode}:${dataOwnerId ?? 'none'}`} />
      </section>
      <section
        id={personalizationDetailsSettings.translationRelayTitle.targetId}
        aria-label={t(personalizationDetailsSettings.translationRelayTitle.titleKey)}
      >
        <TranslationRelaySection key={`translation-relay:${mode}:${dataOwnerId ?? 'none'}`} />
      </section>
      <BuddyModelSettings key={`buddy-models:${mode}:${dataOwnerId ?? 'none'}`} {...(onOpenBuddyDevice ? { onOpenDevice: onOpenBuddyDevice } : {})} />
    </>
  );
}

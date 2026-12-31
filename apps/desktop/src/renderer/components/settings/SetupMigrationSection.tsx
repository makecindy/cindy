import { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { Button } from '@/components/ui/button';
import { SettingsCard, SettingsRow, SettingsSection } from '@/components/ui/settings-rows';
import {
  SetupMigrationChecklist,
  startChecklistWalkthrough,
} from '@/features/setup-migration/SetupMigrationChecklist';
import { openChecklistRoute } from '@/features/setup-migration/checklistTargets';
import { toast } from '@/lib/toast';
import {
  notifySetupMigrationStateChanged,
  openSetupMigration,
  subscribeSetupMigrationStateChanged,
} from '@/features/setup-migration/setupMigrationStore';
import type {
  SetupMigrationChecklistItem,
  SetupMigrationDismissRequest,
  SetupMigrationState,
} from '../../../shared/setupMigration';

export function SetupMigrationSection() {
  const { t } = useTranslation();
  const [state, setState] = useState<SetupMigrationState | null>(null);

  const refresh = useCallback(() => {
    const api = window.electronAPI?.setupMigration;
    if (!api) return;
    api
      .state()
      .then(setState)
      .catch(() => setState(null));
  }, []);

  useEffect(() => {
    refresh();
    return subscribeSetupMigrationStateChanged(refresh);
  }, [refresh]);

  const dismiss = (request: SetupMigrationDismissRequest) => {
    window.electronAPI?.setupMigration
      ?.dismiss(request)
      .then(() => notifySetupMigrationStateChanged())
      .catch(() => toast.error(t('settings.agentResource.saveFailed')));
  };

  const pending = state?.lastRun?.checklist.filter((item) => !item.done) ?? [];
  const checklist = state?.lastRun?.checklist ?? [];

  return (
    <SettingsSection title={t('setupMigration.settings.title')}>
      <SettingsCard>
        <SettingsRow
          title={t('setupMigration.settings.description')}
          trailing={
            <Button variant="secondary" size="md" className="shrink-0" onClick={() => openSetupMigration()}>
              {t('setupMigration.settings.start')}
            </Button>
          }
        />
        {state?.lastRun && checklist.length > 0 ? (
          <>
            <SettingsRow
              className="pb-0"
              title={
                pending.length > 0
                  ? t('setupMigration.settings.pending', { count: pending.length })
                  : t('setupMigration.settings.allDone')
              }
              hint={t('setupMigration.settings.from', { name: state.lastRun.sourceName })}
              trailing={
                <Button
                  variant="secondary"
                  size="sm"
                  tone="quiet"
                  compact
                  className="shrink-0"
                  onClick={() => dismiss({ kind: 'checklist' })}
                >
                  {t('setupMigration.settings.closeChecklist')}
                </Button>
              }
            />
            <div className="pb-2">
              <SetupMigrationChecklist
                items={checklist}
                variant="settings"
                onOpen={(item: SetupMigrationChecklistItem) => openChecklistRoute(item)}
                onMarkDone={(item) => dismiss({ kind: 'checklist-item', id: item.id })}
                onStartAll={() => startChecklistWalkthrough(checklist, openChecklistRoute)}
              />
            </div>
          </>
        ) : null}
      </SettingsCard>
    </SettingsSection>
  );
}

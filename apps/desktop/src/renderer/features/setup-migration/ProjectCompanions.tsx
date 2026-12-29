import { useEffect, useState } from 'react';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent } from '@/contexts/dataOwnerGeneration';
import { useTranslation } from 'react-i18next';
import type { CompanionRestoreReport } from '../../../shared/companionCloud';
import { Button } from '@/components/ui/button';
import { CompanionShadowBanner } from '../bots/CompanionShadowBanner';
import { BotHomeComputerSetting } from '../bots/BotHomeComputerSetting';
import { BotProjectsSettings } from '../bots/BotProjectsSettings';
import { refreshCompanionCloudSettled, useCompanionCloud } from '../bots/companionCloudStore';

function CompanionIntegrity({ report }: { report: CompanionRestoreReport }) {
  const { t } = useTranslation();
  return (
    <div role="status" className="space-y-1 rounded-lg border border-[var(--border-default)] p-2">
      <strong className="text-[var(--text-primary)]">
        {t('setupMigration.projects.integrity.arrival', {
          time: new Date(report.completedAt).toLocaleString(),
        })}
      </strong>
      <p>
        {t(
          report.profile
            ? 'setupMigration.projects.integrity.profile'
            : 'setupMigration.projects.integrity.noProfile',
        )}
      </p>
      <p>{t('setupMigration.projects.integrity.companion', { ...report })}</p>
      {report.missingModelAtArrival && <p>{t('setupMigration.projects.integrity.missingModelAtArrival')}</p>}
      {report.hasMoreOlder && <p>{t('setupMigration.projects.integrity.older')}</p>}
      {report.missingAttachments > 0 && (
        <p>
          {t('setupMigration.projects.integrity.attachments', {
            missing: report.missingAttachments,
          })}
        </p>
      )}
    </div>
  );
}

export default function ProjectCompanions({ source }: { source: string }) {
  const { t } = useTranslation();
  const cloud = useCompanionCloud();
  const [busy, setBusy] = useState(false);
  const [arrival, setArrival] = useState<{ cloud: typeof cloud; actors: typeof cloud.actors }>();
  useEffect(() => {
    if (!cloud.enabled || !cloud.selfDeviceId || !cloud.actors.some(a => a.homeDeviceId === cloud.selfDeviceId)) return;
    const owner = getDataOwnerGeneration();
    let current = true;
    void window.electronAPI?.maker?.getCompanionMigrationState?.().then(state => {
      if (current && isDataOwnerGenerationCurrent(owner) && state.enabled && state.selfDeviceId === cloud.selfDeviceId)
        setArrival({ cloud, actors: state.actors });
    }).catch(() => {});
    return () => { current = false; };
  }, [cloud]);
  const actors = cloud.actors.filter(
    (actor) =>
      actor.homeDeviceId === source ||
      (!!cloud.selfDeviceId && actor.homeDeviceId === cloud.selfDeviceId),
  );
  return (
    <div className="space-y-2">
      <div className="flex items-center justify-between">
        <strong>{t('setupMigration.projects.companions')}</strong>
        <Button
          compact
          variant="secondary"
          disabled={busy}
          onClick={async () => {
            setBusy(true);
            try {
              await refreshCompanionCloudSettled();
            } finally {
              setBusy(false);
            }
          }}
        >
          {t('setupMigration.projects.refresh')}
        </Button>
      </div>
      <p>{t('setupMigration.projects.dependencies')}</p>
      {!actors.length && <p>{t('setupMigration.projects.noCompanions')}</p>}
      {actors.map((actor) => {
        const here = !!cloud.selfDeviceId && actor.homeDeviceId === cloud.selfDeviceId;
        const pending = here && cloud.demotedBotIds.includes(actor.externalId);
        const report = here && !pending && arrival?.cloud === cloud
          ? arrival.actors.find(row => row.id === actor.id && row.externalId === actor.externalId &&
            row.homeDeviceId === cloud.selfDeviceId)?.restoreReport
          : actor.restoreReport;
        return (
          <details key={actor.externalId}>
            <summary className="cursor-pointer py-1 text-13 text-[var(--text-primary)]">
              {actor.name} ·{' '}
              {actor.homeDevice?.name ||
                (here ? t('bots.cloud.thisComputer') : t('bots.cloud.unknownDevice'))}
            </summary>
            {actor.homeDevice &&
              !actor.homeDevice.isSelf &&
              (!actor.homeDevice.online || actor.homeDevice.remoteControlEnabled === false) && (
                <p role="status">
                  {t('setupMigration.projects.offline', { name: actor.homeDevice.name })}
                </p>
              )}
            {pending ? (
              <CompanionShadowBanner botId={actor.externalId} name={actor.name} />
            ) : (
              <>
                {here && report && <CompanionIntegrity report={report} />}
                {actor.profileFailure ||
                actor.needsModelSetup ||
                actor.arrivalNotices?.length ||
                (here && report?.incomplete) ? (
                  <p>{t('setupMigration.projects.needsSetup')}</p>
                ) : null}
                <BotHomeComputerSetting bot={{ id: actor.externalId, name: actor.name }} />
                {here && <BotProjectsSettings botId={actor.externalId} />}
              </>
            )}
          </details>
        );
      })}
    </div>
  );
}

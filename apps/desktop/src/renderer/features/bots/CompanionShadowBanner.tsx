/**
 * 已降级的本机副本（docs/product-rules/cloud-companions.md §3.1）：伙伴在主力电脑上运行，这里的
 * 主任务只读；横幅提供「打开主力电脑上的伙伴」与「在这台电脑继续」。
 */
import { useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useTranslation } from 'react-i18next';

import { CompanionCindyConflictAction } from './CompanionCindyConflictAction';
import { Button } from '@/components/ui/button';
import { toast } from '@/lib/toast';
import { CompanionContinueHereDialogs, useCompanionContinueHere } from './BotHomeComputerSetting';
import { useCompanionCloud } from './companionCloudStore';

export function CompanionShadowBanner({ botId, name }: { botId: string; name: string }) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const cloud = useCompanionCloud();
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    setError(null);
  }, [botId]);
  const actor = cloud.actors.find((candidate) => candidate.externalId === botId);
  useEffect(() => {
    if (actor?.needsModelSetup) setError(null);
  }, [actor?.needsModelSetup]);
  const home = actor?.homeDeviceId && actor.homeDeviceId !== cloud.selfDeviceId ? actor.homeDeviceId : null;
  const localRecovery = !!cloud.selfDeviceId && actor?.homeDeviceId === cloud.selfDeviceId;
  const checkingHomeName = home ? actor?.homeDevice?.name?.trim() || null : null;
  const device = actor?.homeDevice?.name?.trim() || t('bots.cloud.unknownDevice');

  const continueHere = useCompanionContinueHere({
    botId,
    name,
    localRecovery,
    checkingHomeName,
    onStart: () => setError(null),
    onConflict: (result) => toast.info(t('bots.cloud.takeOverConflict', { name, device: result.homeName?.trim() || device })),
    onProfileFailure: (failure) => setError(t(failure.field === 'identitySource'
      ? 'bots.cloud.profileIdentityTooLong' : 'bots.cloud.profileUserTooLong', { limit: failure.maxLength })),
    onError: (message) => setError(message),
  });

  const runningText = continueHere.phase === 'checking'
    ? t('bots.cloud.checkingHome', continueHere.homeText(checkingHomeName))
    : continueHere.phase === 'arriving' ? t('bots.cloud.takingOver', { name }) : null;

  return (
    <>
    <CompanionContinueHereDialogs name={name} state={continueHere} />
    <section
      role="status"
      data-testid="companion-shadow-banner"
      className="mx-4 mt-3 flex flex-wrap items-center gap-3 rounded-xl border border-[var(--border-default)] bg-[var(--surface-elevated)] px-4 py-3"
    >
      <div className={`min-w-0 flex-1${continueHere.conflictAction ? ' basis-full' : ''}`}>
        <p className="text-14 font-medium text-[var(--text-primary)]">{actor?.needsModelSetup ? t('bots.cloud.takeOverFailed', { name }) : t('bots.cloud.shadowTitle', { device })}</p>
        <p className="mt-0.5 text-12 text-[var(--text-secondary)]">
          {runningText ?? error ?? t(actor?.needsModelSetup ? 'bots.cloud.modelSetupHint' : 'bots.cloud.shadowHint')}
        </p>
      </div>
      <CompanionCindyConflictAction action={continueHere.conflictAction} />
      {home ? (
        <Button variant="secondary" size="md" type="button" disabled={continueHere.busy}
          onClick={() => navigate(`/bots/remote/${encodeURIComponent(home)}/${encodeURIComponent(botId)}`)}>
          {t('bots.cloud.openOnHome', { device })}
        </Button>
      ) : null}
      <Button variant="primary" size="md" type="button" loading={continueHere.busy} disabled={continueHere.busy} onClick={() => void continueHere.run()}>
        {t('bots.cloud.continueHere')}
      </Button>
    </section>
    </>
  );
}

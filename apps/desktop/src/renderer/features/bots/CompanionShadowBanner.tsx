import { useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useTranslation } from 'react-i18next';

import { CompanionCindyConflictAction, useCompanionCindyConflictAction } from './CompanionCindyConflictAction';
import { Button } from '@/components/ui/button';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent } from '@/contexts/dataOwnerGeneration';
import { toast } from '@/lib/toast';
import type { CompanionTakeOverOptions } from '../../../shared/companionCloud';
import { ensureBotProfilesLoaded, useBotProfiles } from './botStore';
import { canonicalBotSession } from './botSessionOwners';
import { companionCopyIsReadOnly } from '../../../shared/companionCloud';
import { isCompanionOutcomeUnknown, companionCloudApi, getCompanionCloudSnapshot, refreshCompanionCloud, useCompanionCloud } from './companionCloudStore';

function useLocalChatId(botId: string) {
  const profile = useBotProfiles().find(candidate => candidate.id === botId);
  return profile && canonicalBotSession(profile)?.id;
}

export function OpenLocalCompanionChat({ botId, openSessionId, disabled }: { botId: string; openSessionId?: string; disabled?: boolean }) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const sessionId = useLocalChatId(botId);
  if (!sessionId || sessionId === openSessionId) return null;
  return <Button variant="primary" size="md" type="button" disabled={disabled}
    onClick={() => navigate(`/bots/${encodeURIComponent(botId)}/session/${encodeURIComponent(sessionId)}`)}>
    {t('bots.cloud.openLocalChat')}
  </Button>;
}

export function CompanionShadowBanner({ botId, name, openSessionId }: { botId: string; name: string; openSessionId?: string }) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const cloud = useCompanionCloud();
  const conflict = useCompanionCindyConflictAction();
  const localChatId = useLocalChatId(botId);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [modelUnavailable, setModelUnavailable] = useState(false);
  const [missingProfileOpen, setMissingProfileOpen] = useState(false);
  const [queuedInput, setQueuedInput] = useState(false);
  useEffect(() => {
    setMissingProfileOpen(false);
    setError(null);
    setQueuedInput(false);
    setModelUnavailable(false);
  }, [botId]);
  const actor = cloud.actors.find((candidate) => candidate.externalId === botId);
  useEffect(() => {
    setModelUnavailable(false);
    if (actor?.needsModelSetup) setError(null);
  }, [actor?.id, actor?.needsModelSetup, actor?.homeDeviceId]);
  const needsModelSetup = Boolean(actor?.needsModelSetup || modelUnavailable);
  const isSelfHome = Boolean(
    (actor?.homeDeviceId && cloud.selfDeviceId && actor.homeDeviceId === cloud.selfDeviceId)
    || actor?.homeDevice?.isSelf,
  );
  const home = actor?.homeDeviceId && !isSelfHome ? actor.homeDeviceId : null;
  const device = actor?.homeDevice?.name?.trim() || t('bots.cloud.unknownDevice');

  const takeOver = async (options?: CompanionTakeOverOptions) => {
    const api = companionCloudApi();
    if (!api || busy) return;
    setBusy(true);
    setError(null);
    setQueuedInput(false);
    setModelUnavailable(false);
    setMissingProfileOpen(false);
    conflict.clear();
    const owner = getDataOwnerGeneration();
    try {
      const result = options ? await api.takeOverCompanion(botId, options) : await api.takeOverCompanion(botId);
      if (!isDataOwnerGenerationCurrent(owner)) return;
      refreshCompanionCloud();
      if (result.ok) { await ensureBotProfilesLoaded(true).catch(() => undefined); return; }
      conflict.report(result);
      if (result.code === 'PROFILE_SNAPSHOT_MISSING' && !options?.allowMissingProfile) {
        setMissingProfileOpen(true);
      } else if (result.code === 'HOME_CONFLICT') toast.info(t('bots.cloud.takeOverConflict', { name, device }));
      else if (result.code === 'MODEL_UNAVAILABLE') {
        const currentCloud = getCompanionCloudSnapshot();
        const currentActor = currentCloud.actors.find(candidate => candidate.externalId === botId);
        if (actor && currentActor?.id === actor.id
          && (currentActor.homeDeviceId === actor.homeDeviceId
            || (currentCloud.selfDeviceId && currentActor.homeDeviceId === currentCloud.selfDeviceId))) {
          setModelUnavailable(true);
        }
      } else if (result.code === 'LOCAL_QUEUED_INPUT') {
        setQueuedInput(true);
        setError(t('bots.cloud.localQueuedInput'));
      } else setError(t(result.code === 'OFFLINE' ? 'bots.cloud.takeOverOffline'
        : result.code === 'NOT_ENABLED' ? 'bots.cloud.notEnabled'
        : result.code === 'LOCAL_CINDY_CONFLICT' ? 'bots.cloud.localCindyConflict'
        : result.code === 'PROFILE_SNAPSHOT_MISSING' ? 'bots.cloud.missingProfileFailed'
        : result.code === 'REMOTE_RESULT_UNKNOWN' ? 'bots.cloud.operationResultUnknown'
        : 'bots.cloud.takeOverFailed', { name }));
    } catch (error) {
      if (isDataOwnerGenerationCurrent(owner)) setError(t(isCompanionOutcomeUnknown(error)
        ? 'bots.cloud.operationResultUnknown' : 'bots.cloud.takeOverFailed', { name }));
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
    <ConfirmDialog
      open={missingProfileOpen}
      onOpenChange={(open) => { if (!open && !busy) setMissingProfileOpen(false); }}
      title={t('bots.cloud.missingProfileTitle', { name })}
      description={t('bots.cloud.missingProfileDescription', { name })}
      confirmText={t('bots.cloud.missingProfileConfirm')}
      cancelText={t('bots.cancel')}
      loading={busy}
      onConfirm={() => void takeOver({ allowMissingProfile: true })}
    />
    <section
      role="status"
      data-testid="companion-shadow-banner"
      className="mx-4 mt-3 flex flex-wrap items-center gap-3 rounded-xl border border-[var(--border-default)] bg-[var(--surface-elevated)] px-4 py-3"
    >
      <div className={`min-w-0 flex-1${conflict.action || queuedInput ? ' basis-full' : ''}`}>
        <p className="text-14 font-medium text-[var(--text-primary)]">
          {needsModelSetup
            ? t('bots.cloud.takeOverFailed', { name })
            : isSelfHome
              ? t('bots.cloud.localRestorePendingTitle')
              : t('bots.cloud.shadowTitle', { device })}
        </p>
        <p className="mt-0.5 text-12 text-[var(--text-secondary)]">
          {busy
            ? t('bots.cloud.takingOver', { name })
            : error ?? t(needsModelSetup
              ? 'bots.cloud.modelSetupHint'
              : isSelfHome
                ? 'bots.cloud.localRestorePendingHint'
                : 'bots.cloud.shadowHint')}
        </p>
      </div>
      <CompanionCindyConflictAction action={conflict.action} />
      {home ? (
        <Button variant="secondary" size="md" type="button" disabled={busy}
          onClick={() => navigate(`/bots/remote/${encodeURIComponent(home)}/${encodeURIComponent(botId)}`)}>
          {t('bots.cloud.openOnHome', { device })}
        </Button>
      ) : null}
      {needsModelSetup ? (
        <Button variant="primary" size="md" type="button" disabled={busy}
          onClick={() => navigate('/settings?tab=model-groups&section=buddies')}>
          {t('bots.model.openSettings')}
        </Button>
      ) : null}
      {queuedInput ? <OpenLocalCompanionChat botId={botId} openSessionId={openSessionId} disabled={busy} /> : null}
      <Button variant={needsModelSetup || (queuedInput && localChatId && localChatId !== openSessionId) ? 'secondary' : 'primary'} size="md" type="button"
        loading={busy} disabled={busy} onClick={() => void takeOver()}>
        {t('bots.cloud.continueHere')}
      </Button>
    </section>
    </>
  );
}

export function RejectedCompanionSessionBanner({ sessionId }: { sessionId: string }) {
  const profiles = useBotProfiles();
  const cloud = useCompanionCloud();
  useEffect(() => { void ensureBotProfilesLoaded(true).catch(() => undefined); }, [sessionId]);
  const bot = profiles.find(profile => canonicalBotSession(profile)?.id === sessionId
    || profile.sessions.some(session => session.id === sessionId && session.role === 'routine'));
  if (!bot || !companionCopyIsReadOnly(cloud, bot.id)) return null;
  const actor = cloud.actors.find(candidate => candidate.externalId === bot.id);
  return <CompanionShadowBanner botId={bot.id} name={actor?.name || bot.name} openSessionId={sessionId} />;
}

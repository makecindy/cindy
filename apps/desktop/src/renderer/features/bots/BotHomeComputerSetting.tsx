import { useRef, useState } from 'react';
import { ChevronRight, Monitor } from 'lucide-react';
import { useNavigate } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { isCloudDeviceId } from '@cindy/device-link';

import { useCompanionCindyConflictAction } from './CompanionCindyConflictAction';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { Button } from '@/components/ui/button';
import { CompanionProfileRepairDialog } from './CompanionProfileRepairDialog';
import { BotCloudSyncRow } from './BotCloudSyncRow';
import { showCompanionHomeChange } from './companionHomeNotice';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent } from '@/contexts/dataOwnerGeneration';
import { toast, type ToastAction } from '@/lib/toast';
import type {
  CompanionCloudFailureCode,
  CompanionCloudSnapshot,
  CompanionHomeChoices,
  CompanionSwitchOptions,
  CompanionTransferTarget,
} from '../../../shared/companionCloud';
import { ensureBotProfilesLoaded, useBotProfiles } from './botStore';
import { isCompanionOutcomeUnknown,
  companionCloudApi,
  getCompanionCloudSnapshot,
  refreshCompanionCloud,
  useCompanionCloud,
} from './companionCloudStore';

const SWITCH_ERROR_KEYS: Record<CompanionCloudFailureCode, string> = {
  REMOTE_RESULT_UNKNOWN: 'bots.cloud.operationResultUnknown',
  HOME_CONFLICT: 'bots.cloud.switchConflict',
  LOCAL_CINDY_CONFLICT: 'bots.cloud.localCindyConflict',
  OFFLINE: 'bots.cloud.switchOffline',
  NOT_ENABLED: 'bots.cloud.notEnabled',
  TARGET_UNAVAILABLE: 'bots.cloud.targetUnavailable',
  FAILED: 'bots.cloud.switchFailed',
  BUSY: 'bots.cloud.transferBusy',
  HOME_OUTDATED: 'bots.cloud.homeOutdated',
  PAUSED: 'bots.cloud.resumeToMove',
  TARGET_OUTDATED: 'bots.cloud.projectMoveRefused',
  SKILL_TARGET_OUTDATED: 'bots.cloud.skillTargetOutdated',
  PROFILE_SNAPSHOT_MISSING: 'bots.cloud.missingProfileFailed',
  MODEL_UNAVAILABLE: 'bots.cloud.modelSetupHint',
};

const DESKTOP_TARGET_ERROR_KEYS: Partial<Record<CompanionCloudFailureCode, string>> = {
  TARGET_OUTDATED: 'bots.cloud.targetOutdated',
  SKILL_TARGET_OUTDATED: 'bots.cloud.desktopSkillTargetOutdated',
};

const ARRIVAL_TIMEOUT_MS = 2 * 60_000;
const ARRIVAL_POLL_MS = 1_500;

export interface CompanionHomeBot {
  id: string;
  name: string;
  status?: string;
}

export function companionArrivedHere(cloud: CompanionCloudSnapshot, botId: string, localBotIds: readonly string[]): boolean {
  if (!cloud.enabled || !cloud.selfDeviceId || cloud.demotedBotIds.includes(botId)) return false;
  const actor = cloud.actors.find((candidate) => candidate.externalId === botId);
  return actor?.homeDeviceId === cloud.selfDeviceId && localBotIds.includes(botId);
}

async function waitForArrival(botId: string, isCurrent: () => boolean): Promise<boolean | 'MODEL_UNAVAILABLE' | NonNullable<CompanionCloudSnapshot['actors'][number]['profileFailure']>> {
  const deadline = Date.now() + ARRIVAL_TIMEOUT_MS;
  while (isCurrent() && Date.now() < deadline) {
    const profiles = await ensureBotProfilesLoaded(true).catch(() => []);
    const local = profiles.filter((profile) => profile.status === 'active').map((profile) => profile.id);
    const cloud = getCompanionCloudSnapshot();
    const actor = cloud.actors.find(actor => actor.externalId === botId);
    if (actor?.profileFailure) return actor.profileFailure;
    if (cloud.enabled && cloud.selfDeviceId && actor?.homeDeviceId === cloud.selfDeviceId
      && cloud.demotedBotIds.includes(botId) && actor.needsModelSetup) return 'MODEL_UNAVAILABLE';
    if (companionArrivedHere(cloud, botId, local)) return true;
    refreshCompanionCloud();
    await new Promise((resolve) => setTimeout(resolve, ARRIVAL_POLL_MS));
  }
  return false;
}

export function useCompanionHomeSwitch(bot: CompanionHomeBot, failures: 'inline' | 'toast') {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const cloud = useCompanionCloud();
  const conflict = useCompanionCindyConflictAction();
  const [choices, setChoices] = useState<CompanionHomeChoices | null>(null);
  const [choicesFailed, setChoicesFailed] = useState(false);
  const [pending, setPending] = useState<CompanionTransferTarget | null>(null);
  const [busyTarget, setBusyTarget] = useState<CompanionTransferTarget | null>(null);
  const [missingProfileTarget, setMissingProfileTarget] = useState<CompanionTransferTarget | null>(null);
  const [busy, setBusy] = useState(false);
  const [inlineError, setError] = useState<{ message: string; action: ToastAction | undefined } | null>(null);
  const [repairOpen, setRepairOpen] = useState(false);
  const inFlight = useRef(false);
  const report = (message: string, action?: ToastAction) => {
    if (failures === 'toast') toast.error(message, { action });
    else setError({ message, action });
  };
  const actor = cloud.enabled ? cloud.actors.find((candidate) => candidate.externalId === bot.id) : undefined;
  const home = actor?.homeDeviceId ?? null;
  const homeHere = !!home && home === cloud.selfDeviceId;
  const localStatus = useBotProfiles().find((profile) => profile.id === bot.id)?.status;
  const status = bot.status ?? (homeHere ? localStatus : undefined);
  const movable = status === undefined || status === 'active';
  const targetName = (target: CompanionTransferTarget) =>
    target.isSelf ? t('bots.cloud.thisComputer') : target.name.trim() || t('bots.cloud.unknownDevice');

  const load = () => {
    if (!movable) return;
    setChoices(null);
    setChoicesFailed(false);
    const api = companionCloudApi();
    if (!api) { setChoicesFailed(true); return; }
    const owner = getDataOwnerGeneration();
    void api.getCompanionHomeChoices(bot.id).then(
      (next) => { if (isDataOwnerGenerationCurrent(owner)) setChoices(next); },
      () => { if (isDataOwnerGenerationCurrent(owner)) setChoicesFailed(true); },
    );
  };

  const confirm = async (target: CompanionTransferTarget | null = pending, options?: CompanionSwitchOptions) => {
    if (!target || inFlight.current) return;
    const api = companionCloudApi();
    if (!api) return;
    inFlight.current = true;
    setBusy(true);
    setError(null);
    conflict.clear();
    const device = targetName(target);
    const owner = getDataOwnerGeneration();
    const current = () => isDataOwnerGenerationCurrent(owner);
    const modelSettingsAction = () => ({
      label: t('bots.model.openSettings'),
      onClick: () => {
        if (current()) navigate('/settings?tab=model-groups&section=buddies');
      },
    });
    try {
      if (options?.whenBusy === 'wait') toast.info(t('bots.cloud.waitingForTurn', { name: bot.name, device }));
      const result = await api.switchCompanionHome(bot.id, target.deviceId, options);
      if (!current()) return;
      setPending(null);
      setBusyTarget(null);
      setMissingProfileTarget(null);
      if (!result.ok && result.code === 'BUSY' && !options?.whenBusy) {
        setBusyTarget(target);
        return;
      }
      if (!result.ok && result.code === 'PROFILE_SNAPSHOT_MISSING' && !options?.allowMissingProfile) {
        setMissingProfileTarget(target);
        return;
      }
      if (!result.ok) {
        const action = result.profileFailure
          ? { label: t('bots.cloud.repair.action'), onClick: () => setRepairOpen(true) }
          : result.code === 'MODEL_UNAVAILABLE' && target.isSelf
            ? modelSettingsAction()
            : conflict.report(result);
        const targetErrorKey = isCloudDeviceId(target.deviceId) ? undefined : DESKTOP_TARGET_ERROR_KEYS[result.code];
        report(result.profileFailure ? t(result.profileFailure.field === 'identitySource' ? 'bots.cloud.profileIdentityTooLong' : 'bots.cloud.profileUserTooLong', { limit: result.profileFailure.maxLength })
          : t(targetErrorKey ?? SWITCH_ERROR_KEYS[result.code] ?? 'bots.cloud.switchFailed', {
            name: bot.name, device, context: result.oversizedSkill ? 'skill' : undefined, ...result.oversizedSkill,
          }),
          action);
        refreshCompanionCloud();
        return;
      }
      if (!target.isSelf) {
        showCompanionHomeChange(t, bot.name, device);
        navigate(`/bots/remote/${encodeURIComponent(target.deviceId)}/${encodeURIComponent(bot.id)}`);
        return;
      }
      if (choices?.mode === 'remote') {
        toast.info(t('bots.cloud.takingOver', { name: bot.name }));
        const arrival = await waitForArrival(bot.id, current);
        if (!current()) return;
        if (arrival === 'MODEL_UNAVAILABLE') {
          toast.error(t(SWITCH_ERROR_KEYS.MODEL_UNAVAILABLE), { action: modelSettingsAction() });
          return;
        }
        if (typeof arrival === 'object') {
          report(t(arrival.field === 'identitySource' ? 'bots.cloud.profileIdentityTooLong' : 'bots.cloud.profileUserTooLong', { limit: arrival.maxLength }));
          navigate(`/bots/remote/${encodeURIComponent(target.deviceId)}/${encodeURIComponent(bot.id)}`);
          return;
        }
        if (!arrival) {
          if (current()) toast.info(t('bots.cloud.arrivingLater', { name: bot.name }));
          return;
        }
      } else {
        await ensureBotProfilesLoaded(true).catch(() => undefined);
      }
      if (!current()) return;
      showCompanionHomeChange(t, bot.name, device);
      refreshCompanionCloud();
      navigate(`/bots/${encodeURIComponent(bot.id)}`);
    } catch (error) {
      if (!current()) return;
      setPending(null);
      setBusyTarget(null);
      setMissingProfileTarget(null);
      report(t(isCompanionOutcomeUnknown(error) ? 'bots.cloud.operationResultUnknown' : 'bots.cloud.switchFailed',
        { name: bot.name, device }));
      if (isCompanionOutcomeUnknown(error)) refreshCompanionCloud();
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  };

  const homeName = homeHere
    ? t('bots.cloud.thisComputer')
    : actor?.homeDevice?.name?.trim() || t('bots.cloud.unknownDevice');
  return { actor, home, homeHere, homeName, movable, choices, choicesFailed, pending, setPending, busyTarget, setBusyTarget,
    missingProfileTarget, setMissingProfileTarget, busy,
    inlineError, setError, inFlight, load, confirm, targetName, repairOpen, setRepairOpen };
}

export type HomeSwitch = ReturnType<typeof useCompanionHomeSwitch>;

function HomeMenuItems({ bot, state }: { bot: CompanionHomeBot; state: HomeSwitch }) {
  const { t } = useTranslation();
  const { choices } = state;
  if (!state.movable)
    return <DropdownMenuItem disabled className="whitespace-normal">{t('bots.cloud.resumeToMove', { name: bot.name })}</DropdownMenuItem>;
  if (state.choicesFailed) return <DropdownMenuItem disabled>{t('bots.cloud.devicesFailed')}</DropdownMenuItem>;
  if (choices === null) return <DropdownMenuItem disabled>{t('bots.cloud.loadingDevices')}</DropdownMenuItem>;
  if (choices.mode === 'unavailable')
    return (
      <DropdownMenuItem disabled className="whitespace-normal">
        {choices.reason === 'HOME_OUTDATED'
          ? t('bots.cloud.homeOutdated', { name: bot.name, device: state.homeName })
          : t('bots.cloud.notEnabled')}
      </DropdownMenuItem>
    );
  const hereOff = choices.thisComputer === 'REMOTE_CONTROL_OFF'
    ? <DropdownMenuItem disabled className="whitespace-normal">{t('bots.cloud.hereControlOff')}</DropdownMenuItem> : null;
  if (choices.targets.length === 0)
    return <><DropdownMenuItem disabled className="whitespace-normal">{t('bots.cloud.noTargets')}</DropdownMenuItem>{hereOff}</>;
  return (
    <>
      {choices.targets.map((target) => {
        const limitedItem = isCloudDeviceId(target.deviceId) ? 'bots.cloud.projectUnavailableItem' : 'bots.cloud.targetOutdatedItem';
        return (
          <DropdownMenuItem key={target.deviceId} onSelect={() => { state.setError(null); state.setPending(target); }}>
            <span className={target.outdated ? 'min-w-0 whitespace-normal break-words' : 'min-w-0 truncate'}>
              {target.isSelf ? t('bots.cloud.switchHere')
                : t(target.outdated ? limitedItem : 'bots.cloud.switchTo', { device: state.targetName(target) })}
            </span>
          </DropdownMenuItem>
        );
      })}
      {hereOff}
    </>
  );
}

export function HomeSwitchConfirm({ bot, state }: { bot: CompanionHomeBot; state: HomeSwitch }) {
  const { t } = useTranslation();
  const device = state.pending ? state.targetName(state.pending) : '';
  const busyDevice = state.busyTarget ? state.targetName(state.busyTarget) : '';
  const cloudTarget = isCloudDeviceId(state.pending?.deviceId);
  const limitedNote = cloudTarget ? 'bots.cloud.projectUnavailableNote' : 'bots.cloud.olderTargetNote';
  return (
    <>
    <CompanionProfileRepairDialog botId={bot.id} open={state.repairOpen} onOpenChange={state.setRepairOpen} />
    <ConfirmDialog
      open={state.busyTarget !== null}
      onOpenChange={(open) => { if (!open && !state.inFlight.current) state.setBusyTarget(null); }}
      title={t('bots.cloud.busyTitle', { name: bot.name })}
      description={t('bots.cloud.busyDescription', { name: bot.name, device: busyDevice })}
      confirmText={t('bots.cloud.busyWait')}
      tertiaryText={t('bots.cloud.busyStop')}
      cancelText={t('bots.cancel')}
      loading={state.busy}
      onConfirm={() => void state.confirm(state.busyTarget, { whenBusy: 'wait' })}
      onTertiary={() => void state.confirm(state.busyTarget, { whenBusy: 'stop' })}
    />
    <ConfirmDialog
      open={state.missingProfileTarget !== null}
      onOpenChange={(open) => { if (!open && !state.inFlight.current) state.setMissingProfileTarget(null); }}
      title={t('bots.cloud.missingProfileTitle', { name: bot.name })}
      description={t('bots.cloud.missingProfileDescription', { name: bot.name })}
      confirmText={t('bots.cloud.missingProfileConfirm')}
      cancelText={t('bots.cancel')}
      loading={state.busy}
      onConfirm={() => void state.confirm(state.missingProfileTarget, { allowMissingProfile: true })}
    />
    <ConfirmDialog
      open={state.pending !== null}
      onOpenChange={(open) => { if (!open && !state.inFlight.current) state.setPending(null); }}
      title={t('bots.cloud.switchTitle', { name: bot.name, device })}
      description={t('bots.cloud.switchDescription', { name: bot.name, device })}
      content={state.pending?.outdated
        ? <p className="text-base text-[var(--confirm-desc)]">{t(limitedNote, { device })}</p>
        : cloudTarget && state.pending?.projectAutomationNotice
          ? <p className="text-base text-[var(--confirm-desc)]">{t('bots.cloud.projectDesktopNotificationUnavailable')}</p>
          : undefined}
      confirmText={t('bots.cloud.switchAction', { device })}
      cancelText={t('bots.cancel')}
      loading={state.busy}
      onConfirm={() => void state.confirm()}
    />
    </>
  );
}

export function BotHomeComputerSetting({ bot, className = 'mt-3', cloudSync = false }: { bot: CompanionHomeBot; className?: string; cloudSync?: boolean }) {
  const { t } = useTranslation();
  const cloud = useCompanionCloud();
  const state = useCompanionHomeSwitch(bot, 'inline');
  const localOnly = cloud.localOnly?.find((entry) => entry.botId === bot.id);
  const showHome = !!state.actor && !!state.home && !localOnly;
  const showSync = cloudSync && cloud.enabled && (!!localOnly || state.homeHere);
  if (!showHome && !showSync) return null;
  return (
    <div className={className}>
      <div className="overflow-hidden rounded-xl border border-[var(--border-default)] bg-[var(--surface-elevated)]">
        {showHome ? (
          <DropdownMenu onOpenChange={(open) => { if (open) state.load(); }}>
            <DropdownMenuTrigger asChild>
              <button
                type="button"
                data-testid="bot-home-computer-row"
                className="flex min-h-12 w-full items-center gap-3 px-4 py-3 text-left text-14 text-[var(--text-primary)] outline-none hover:bg-[var(--surface-hover)] focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--focus-ring)]"
              >
                <Monitor size={18} className="shrink-0 text-[var(--text-secondary)]" />
                <span className="min-w-0 flex-1">{t('bots.cloud.homeLabel')}</span>
                <span className="min-w-0 max-w-48 truncate text-13 text-[var(--text-secondary)]">{state.homeName}</span>
                <ChevronRight size={14} className="shrink-0 text-[var(--text-tertiary)]" />
              </button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="min-w-56 max-w-80">
              <HomeMenuItems bot={bot} state={state} />
            </DropdownMenuContent>
          </DropdownMenu>
        ) : null}
        {showSync ? (
          <div className={showHome ? 'border-t border-[var(--border-default)]' : undefined}>
            <BotCloudSyncRow bot={{ id: bot.id, name: bot.name }} localOnly={localOnly} />
          </div>
        ) : null}
      </div>
      {showHome ? (
        <p className="mt-2 px-1 text-12 text-[var(--text-secondary)]">{t('bots.cloud.taskListAfterSwitch')}</p>
      ) : null}
      {state.inlineError ? (
        <p role="alert" className="mt-2 px-1 text-12 text-[var(--text-danger)]">{state.inlineError.message}</p>
      ) : null}
      {state.inlineError?.action ? (
        <Button type="button" variant="secondary" size="md" className="mt-2" onClick={() => state.inlineError?.action?.onClick()}>
          {state.inlineError.action.label}
        </Button>
      ) : null}
      <HomeSwitchConfirm bot={bot} state={state} />
    </div>
  );
}

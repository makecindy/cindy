import { useCallback, useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { Button } from '@/components/ui/button';
import { ErrorNotice } from '@/components/ui/error-notice';
import { FormField } from '@/components/ui/form-field';
import { Textarea } from '@/components/ui/input';
import { Spinner } from '@/components/ui/spinner';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent } from '@/contexts/dataOwnerGeneration';
import { toast } from '@/lib/toast';
import type { CompanionProfileRepairDraft, CompanionProfileRepairRequest } from '../../../shared/companionCloud';
import { companionCloudApi, refreshCompanionCloud, useCompanionCloud } from './companionCloudStore';
import { ensureBotProfilesLoaded } from './botStore';
import { useCompanionOriginRoute, waitForArrival } from './companionArrival';
import { CompanionCindyConflictAction, useCompanionCindyConflictAction } from './CompanionCindyConflictAction';

type SaveRequest = Extract<CompanionProfileRepairRequest, { action: 'save' }>;
type Values = SaveRequest['values'];
type SaveOptions = Pick<SaveRequest, 'whenBusy' | 'busyHomeDeviceId' | 'force' | 'forceHomeDeviceId'>;
type Props = { botId: string; name?: string; open: boolean; onOpenChange: (open: boolean) => void };
export function CompanionProfileRepairDialog(props: Props) {
  return props.open ? <RepairForm key={JSON.stringify([getDataOwnerGeneration(), props.botId])} {...props} /> : null;
}

function RepairForm({ botId, name, open, onOpenChange }: Props) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const captureOriginRoute = useCompanionOriginRoute();
  const cloud = useCompanionCloud();
  const conflict = useCompanionCindyConflictAction();
  const [draft, setDraft] = useState<CompanionProfileRepairDraft | null>(null);
  const [values, setValues] = useState<Values>({});
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [forceHome, setForceHome] = useState<{ id: string; name: string | null } | null>(null);
  const [busyHomeId, setBusyHomeId] = useState<string | null>(null);
  const savingRef = useRef(false);
  const alive = useRef(true);
  const [error, setError] = useState<{ kind: 'repair'; key: 'changed' | 'loadFailed' | 'backupFailed' | 'saveFailed' | 'localBusy' } | { kind: 'message'; text: string } | null>(null);
  const [changed, setChanged] = useState(false);
  useEffect(() => {
    alive.current = true;
    return () => { alive.current = false; };
  }, []);
  const actor = cloud.enabled ? cloud.actors.find(candidate => candidate.externalId === botId) : undefined;
  const companionName = name?.trim() || actor?.name?.trim() || botId;
  const homeText = (deviceName: string | null | undefined) =>
    (deviceName?.trim() ? { device: deviceName.trim() } : { context: 'unnamed' as const });
  const load = useCallback(async () => {
    const owner = getDataOwnerGeneration();
    setLoading(true); setError(null); setChanged(false); setForceHome(null); setBusyHomeId(null);
    try {
      const result = await companionCloudApi()?.repairCompanionProfile?.(botId, { action: 'read' });
      if (!isDataOwnerGenerationCurrent(owner) || !alive.current) return;
      if (!result?.ok || !result.draft) {
        setChanged(true);
        setError({ kind: 'repair', key: result && !result.ok && result.profileRepairError === 'changed' ? 'changed' : 'loadFailed' });
        return;
      }
      setDraft(result.draft);
      setValues(Object.fromEntries(result.draft.fields.map(field => [field.field, field.source])));
    } catch { if (isDataOwnerGenerationCurrent(owner) && alive.current) { setChanged(true); setError({ kind: 'repair', key: 'loadFailed' }); } }
    finally { if (isDataOwnerGenerationCurrent(owner) && alive.current) setLoading(false); }
  }, [botId]);
  useEffect(() => { void load(); }, [load]);
  const invalid = !draft || draft.fields.some(f => (values[f.field] ?? '').trim().length > f.maxLength);
  const save = async (options?: SaveOptions) => {
    if (!draft || invalid || savingRef.current || loading || changed) return;
    const owner = getDataOwnerGeneration();
    const ownerCurrent = () => isDataOwnerGenerationCurrent(owner);
    const stillOnOriginRoute = captureOriginRoute();
    const mounted = () => alive.current && ownerCurrent();
    savingRef.current = true;
    setSaving(true); setError(null); conflict.clear();
    try {
      if (options?.whenBusy === 'wait') toast.info(t('bots.cloud.waitingForTurn', { name: companionName, device: t('bots.cloud.thisComputer') }));
      const result = await companionCloudApi()?.repairCompanionProfile?.(botId, { action: 'save', token: draft.token, values, ...options });
      if (!ownerCurrent()) return;
      if (mounted()) {
        setForceHome(null);
        setBusyHomeId(null);
      }
      if (!result?.ok) {
        if (!mounted()) return;
        // Remote home unconfirmed or busy: preserve the owner's edited values and ask explicitly.
        if (result && result.code === 'HOME_UNRESPONSIVE' && !options?.force && result.homeDeviceId) {
          refreshCompanionCloud();
          setForceHome({ id: result.homeDeviceId, name: result.homeName?.trim() || null });
          return;
        }
        // Only offer wait/stop when BUSY explicitly names the home that reported it. A local BUSY
        // (no homeDeviceId, e.g. concurrent local repair/materialization) must never offer to stop A.
        if (result && result.code === 'BUSY' && !options?.whenBusy && typeof result.homeDeviceId === 'string' && result.homeDeviceId.length > 0) {
          setBusyHomeId(result.homeDeviceId);
          return;
        }
        if (result && result.code === 'BUSY' && !result.homeDeviceId) {
          setError({ kind: 'repair', key: 'localBusy' });
          return;
        }
        if (result) conflict.report(result);
        const stale = result && (result.profileRepairError === 'changed' || result.code === 'HOME_CONFLICT');
        setChanged(!!stale);
        if (stale) setError({ kind: 'repair', key: 'changed' });
        else if (result?.profileRepairError === 'home_repair_required') {
          setError({ kind: 'message', text: t('bots.cloud.repair.repairOnHome', homeText(result.homeName)) });
        } else if (result?.profileRepairError === 'backup') setError({ kind: 'repair', key: 'backupFailed' });
        else if (result?.code === 'HOME_OUTDATED') setError({ kind: 'message', text: t('bots.cloud.homeOutdated', { name: companionName, device: actor?.homeDevice?.name?.trim() || t('bots.cloud.unknownDevice') }) });
        else if (result?.code === 'TARGET_UNAVAILABLE') setError({ kind: 'message', text: t('bots.cloud.targetUnavailable', { device: t('bots.cloud.thisComputer') }) });
        else if (result?.code === 'OFFLINE') setError({ kind: 'message', text: t('bots.cloud.takeOverOffline', { name: companionName }) });
        else if (result?.code === 'TARGET_OUTDATED') setError({ kind: 'message', text: t('bots.cloud.projectMoveRefused', { device: t('bots.cloud.thisComputer') }) });
        else if (result?.code === 'SKILL_TARGET_OUTDATED') setError({ kind: 'message', text: t('bots.cloud.skillTargetOutdated', { device: t('bots.cloud.thisComputer'), ...(result.oversizedSkill ? { context: 'skill', ...result.oversizedSkill } : {}) }) });
        else setError({ kind: 'repair', key: 'saveFailed' });
        refreshCompanionCloud();
        return;
      }
      if (result.handedOver) {
        toast.info(t('bots.cloud.takingOver', { name: companionName }));
        const arrival = await waitForArrival(botId, () => ownerCurrent() && stillOnOriginRoute());
        if (!ownerCurrent() || !stillOnOriginRoute()) return;
        if (typeof arrival === 'object') {
          const message = t(arrival.field === 'identitySource' ? 'bots.cloud.profileIdentityTooLong' : 'bots.cloud.profileUserTooLong', { limit: arrival.maxLength });
          if (mounted()) setError({ kind: 'message', text: message }); else toast.error(message);
          return;
        }
        if (!arrival) {
          toast.info(t('bots.cloud.arrivingLater', { name: companionName }));
          return;
        }
      } else {
        await ensureBotProfilesLoaded(true);
        if (!ownerCurrent() || !stillOnOriginRoute()) return;
      }
      refreshCompanionCloud();
      if (mounted()) onOpenChange(false);
      navigate(`/bots/${encodeURIComponent(botId)}`);
    } catch {
      if (mounted()) {
        setForceHome(null);
        setBusyHomeId(null);
        setError({ kind: 'repair', key: 'saveFailed' });
      }
    }
    finally { savingRef.current = false; if (mounted()) setSaving(false); }
  };
  const errorMessage = error ? (error.kind === 'repair' ? t(`bots.cloud.repair.${error.key}`) : error.text) : null;
  const checkingNote = (forced: boolean) => saving
    ? <p role="status" className="text-base text-[var(--confirm-desc)]">{t(forced ? 'bots.cloud.checkingHomeForced' : 'bots.cloud.checkingHomeWait')}</p>
    : undefined;
  return <>
    <ConfirmDialog
      open={busyHomeId !== null}
      onOpenChange={value => { if (!value && !savingRef.current) setBusyHomeId(null); }}
      title={t('bots.cloud.busyTitle', { name: companionName })}
      description={t('bots.cloud.busyDescription', { name: companionName, device: t('bots.cloud.thisComputer') })}
      confirmText={t('bots.cloud.busyWait')}
      tertiaryText={t('bots.cloud.busyStop')}
      cancelText={t('bots.cancel')}
      content={checkingNote(false)}
      loading={saving}
      onConfirm={() => void save({ whenBusy: 'wait', ...(busyHomeId !== null ? { busyHomeDeviceId: busyHomeId } : {}) })}
      onTertiary={() => void save({ whenBusy: 'stop', ...(busyHomeId !== null ? { busyHomeDeviceId: busyHomeId } : {}) })}
    />
    <ConfirmDialog
      open={forceHome !== null}
      onOpenChange={value => { if (!value && !savingRef.current) setForceHome(null); }}
      title={t('bots.cloud.forceTitle', homeText(forceHome?.name))}
      description={t('bots.cloud.forceDescription', { name: companionName, ...homeText(forceHome?.name) })}
      confirmText={t('bots.cloud.forceAction')}
      confirmVariant="destructive"
      cancelText={t('bots.cloud.forceLater')}
      content={checkingNote(true)}
      loading={saving}
      onConfirm={() => {
        const home = forceHome;
        if (home) void save({ force: true, forceHomeDeviceId: home.id });
      }}
    />
    <ConfirmDialog open={open} onOpenChange={value => { if (!savingRef.current) onOpenChange(value); }}
      maxWidth={600} contentSelectable
      title={t('bots.cloud.repair.title')} description={t('bots.cloud.repair.description')}
      confirmText={t('bots.cloud.repair.save')} cancelText={t('bots.cancel')}
      loading={saving} confirmDisabled={loading || invalid || changed} onConfirm={() => void save()}
      content={<div className="flex min-w-0 flex-col gap-4">
        {loading ? <Spinner size={20} /> : draft?.fields.map(field => {
          const count = (values[field.field] ?? '').trim().length;
          return <FormField key={field.field}
            label={t(field.field === 'identitySource' ? 'bots.profile.personality' : 'bots.memory.types.user')}
            hint={t('bots.cloud.repair.count', { count, limit: field.maxLength })}
            error={count > field.maxLength ? t('bots.cloud.repair.over', { count: count - field.maxLength }) : undefined}>
            {control => <Textarea {...control} value={values[field.field] ?? ''} disabled={saving}
              rows={9} className="resize-y" onChange={value => setValues(current => ({ ...current, [field.field]: value }))} />}
          </FormField>;
        })}
        {errorMessage ? <ErrorNotice message={errorMessage} actions={<>
          <CompanionCindyConflictAction action={conflict.action} />
          {(!draft || changed) && <Button variant="secondary" size="md" disabled={loading || saving} onClick={() => void load()}>{t('bots.cloud.repair.reload')}</Button>}
        </>} /> : null}
      </div>} />
  </>;
}

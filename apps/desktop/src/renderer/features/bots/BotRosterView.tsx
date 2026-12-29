import { isCindyApp, isMobilePlatform } from '@cindy/maker-shared/device-list';
import { useDeviceLinkDeviceList } from '@/features/device-link/useDeviceLinkDeviceList';
import { revokedDevicesStore } from '@/features/device-link/revokedDevicesStore';
import { createRemoteBuddy } from './createRemoteBuddy';
import { toRemoteAvatar } from './remoteBotAvatar';
import { extractIpcError } from '@/utils/ipcError';
import { subscribeDataOwnerGeneration, getDataOwnerGeneration, isDataOwnerGenerationCurrent, type DataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { useAuth } from '@/contexts/AuthContext';
import { BotImportForm } from './BotImportForm';
import { Button } from '@/components/ui/button';
import { Select } from '@/components/ui/select';
import * as Dialog from '@radix-ui/react-dialog';
import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { ArrowRight } from 'lucide-react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { normalizeBotName } from '../../../shared/botCreation';
import { BOT_PORTRAIT_COUNT, BotPortraitPicker, galleryPortrait } from './BotPortraitPicker';
import { isLiveBlackCatAvatar, LIVE_BLACK_CAT_AVATAR } from './botAvatarIdentity';
import { useBotProfiles, addBotProfileAndWait, BotModelSelectionRequiredError, getEffectiveBotModelChain, subscribeBotGlobalModel, type BotProfile } from './botStore';
import { useRemoteBotsSnapshot } from './remoteBotsSnapshot';
import { useProviders } from '@/hooks/useProviders';
import { BotModelChainEditor } from './BotModelChainEditor';
import type { BotModelRoute } from '../../../shared/botModelChain';

let providerSetupDraft: {
  owner: DataOwnerGeneration;
  dataOwnerId: string | null;
  name: string;
  portrait?: string;
  initialPortrait: number;
  modelOverride: BotModelRoute[] | null;
} | null = null;

interface BotRosterViewProps {
  onCreated?: (bot: BotProfile) => void;
  onClose?: () => void;
  restoreFocus?: () => void;
  inline?: boolean;
}

export function BotRosterView(props: BotRosterViewProps = {}) {
  const owner = useSyncExternalStore(subscribeDataOwnerGeneration, getDataOwnerGeneration);
  return <BotCreationForm key={owner.generation} {...props} />;
}

function BotCreationForm({ onCreated, onClose, restoreFocus, inline = false }: BotRosterViewProps) {
  const { t, i18n } = useTranslation();
  const { dataOwnerId } = useAuth();
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const deepLinkImport = searchParams.get('import') === '1';
  const deepLinkSourceId = searchParams.get('source') ?? undefined;
  const bots = useBotProfiles();
  const remoteBots = useRemoteBotsSnapshot();
  const devices = useDeviceLinkDeviceList();
  const revoked = useSyncExternalStore(revokedDevicesStore.subscribe, revokedDevicesStore.getSnapshot);
  const [target, setTarget] = useState<{ id: string; name: string } | null>(null);
  const allPeers = devices?.filter(device => !device.isSelf && isCindyApp(device.app) && !isMobilePlatform(device.platform)) ?? [];
  const peers = allPeers.filter(device => device.online && device.remoteControlEnabled && device.controlEnabled && !revoked.has(device.deviceId));
  const peer = allPeers.find(device => device.deviceId === target?.id);
  const unavailable = target && (revoked.has(target.id) || (peer && (!peer.controlEnabled || (peer.online && !peer.remoteControlEnabled)))
    ? t('bots.cloud.homeControlOff', { device: target.name })
    : !peer?.online ? t('bots.cloud.homeOffline', { device: target.name }) : null);
  const [pending, setPending] = useState<{ name: string; avatarImageBase64: string; requestId: string } | null>(null);
  useProviders();
  useSyncExternalStore(subscribeBotGlobalModel, () => JSON.stringify(getEffectiveBotModelChain()));
  const [restoredDraft] = useState(() => providerSetupDraft
    && providerSetupDraft.dataOwnerId === dataOwnerId
    && isDataOwnerGenerationCurrent(providerSetupDraft.owner) ? providerSetupDraft : null);
  useEffect(() => { providerSetupDraft = null; }, []);
  const [modelOverride, setModelOverride] = useState<BotModelRoute[] | null>(restoredDraft?.modelOverride ?? null);
  const [importing, setImporting] = useState(deepLinkImport);
  useEffect(() => {
    if (deepLinkImport) setImporting(true);
  }, [deepLinkImport, deepLinkSourceId]);
  const [name, setName] = useState(restoredDraft?.name ?? '');
  const [selectedPortrait, setPortrait] = useState<string | undefined>(restoredDraft?.portrait);
  const [defaultPortrait, setDefaultPortrait] = useState<string>();
  const portrait = target && isLiveBlackCatAvatar(selectedPortrait) ? defaultPortrait : selectedPortrait ?? defaultPortrait;
  const [initialPortrait] = useState(() => restoredDraft?.initialPortrait ?? Math.floor(Math.random() * BOT_PORTRAIT_COUNT));
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const submitting = useRef(false);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    let cancelled = false;
    void galleryPortrait(initialPortrait).then(value => {
      if (!cancelled) setDefaultPortrait(value);
    }).catch(() => { if (!cancelled) setError(t('bots.profile.avatarSelectionFailed')); });
    return () => { cancelled = true; alive.current = false; };
  }, [initialPortrait]);
  const duplicate = !creating && !pending && (target
    ? remoteBots.some(bot => bot.deviceId === target.id && bot.status !== 'archived' && normalizeBotName(bot.name) === normalizeBotName(name))
    : bots.some(bot => bot.status !== 'archived' && normalizeBotName(bot.name) === normalizeBotName(name)));
  const hostClientMode = window.electronAPI?.hostClientMode === true;
  const modelChain = (modelOverride ?? getEffectiveBotModelChain()).slice(0, 1);
  const unsupportedModel = hostClientMode && modelChain[0]?.harness === 'acp' && !modelChain[0]?.modelGroup;
  const close = () => { if (onClose) onClose(); else navigate('/bots'); };
  const create = async () => {
    if (!name.trim() || duplicate || unavailable || submitting.current || !portrait) return;
    if (!target && unsupportedModel) {
      setError(t('bots.guided.modelRequired'));
      return;
    }
    submitting.current = true;
    setCreating(true);
    setError(null);
    const owner = getDataOwnerGeneration();
    let sent = false;
    try {
      if (target) {
        const base64 = portrait.split(',')[1];
        const input = pending ?? {
          name: name.trim(), requestId: crypto.randomUUID(),
          avatarImageBase64: base64.length <= 60_000 ? base64 : await toRemoteAvatar(base64),
        };
        const assertCurrent = () => {
          if (!alive.current || !isDataOwnerGenerationCurrent(owner) || revokedDevicesStore.has(target.id))
            throw new Error('Device access changed');
        };
        assertCurrent();
        const botId = await createRemoteBuddy(target.id, i18n.language, input, !!pending, () => {
          assertCurrent();
          sent = true;
          setPending(input);
        });
        assertCurrent();
        navigate(`/bots/remote/${encodeURIComponent(target.id)}/${encodeURIComponent(botId)}`);
        onClose?.();
        return;
      }
      const bot = await addBotProfileAndWait({ name: name.trim(), description: '',
        ...(modelOverride ? { capabilities: { ...modelOverride[0], modelChain: modelOverride, modelChainOverride: modelOverride } } : {}),
        ...(isLiveBlackCatAvatar(portrait) ? { avatar: LIVE_BLACK_CAT_AVATAR } : { avatarImageBase64: portrait.split(',')[1] }),
        prepareInvitation: true });
      if (!alive.current) return;
      if (onCreated) onCreated(bot); else navigate(`/bots/${bot.id}`);
      onClose?.();
    } catch (cause) {
      if (!alive.current || !isDataOwnerGenerationCurrent(owner)) return;
      const failure = extractIpcError(cause);
      const code = failure?.code;
      const nameRejected = sent && code === 'ALREADY_EXISTS';
      const modelSyncRequired = target && !pending && code === 'MODEL_VISIBILITY_NOT_READY';
      if (nameRejected || modelSyncRequired || (sent && !pending && code === 'INVALID_PARAMS')) setPending(null);
      if (modelSyncRequired) setError(t('bots.guided.remoteModelSyncRequired', { device: target.name }));
      else if (target && (code === 'BOT_CREATION_MODEL_UNAVAILABLE' ||
        (code === 'INVALID_PARAMS' && failure?.message.endsWith('Model route unavailable'))))
        setError(t('bots.guided.remoteDefaultModelRequired', { device: target.name }));
      else if (nameRejected) setError(t('bots.guided.duplicateName'));
      else if (target && !sent && (code === 'UNSUPPORTED_CAPABILITY' || code === 'NOT_FOUND' || code === 'DEVICE_LINK_CHANNEL_NOT_ALLOWED')) setError(t('bots.guided.remoteCreateUnsupported', { device: target.name }));
      else if (target && (code === 'DEVICE_LINK_ACCESS_REVOKED' || code === 'DEVICE_LINK_REMOTE_DISABLED' || code === 'DEVICE_LINK_CONTROL_DISABLED')) setError(t('bots.cloud.homeControlOff', { device: target.name }));
      else if (target && !sent && (code === 'DEVICE_LINK_NOT_CONNECTED' || code === 'DEVICE_LINK_DEVICE_OFFLINE')) setError(t('bots.cloud.homeOffline', { device: target.name }));
      else if (target && (pending || (sent && code !== 'INVALID_PARAMS'))) setError(t('bots.guided.remoteCreateUnconfirmed', { device: target.name }));
      else setError(t(cause instanceof BotModelSelectionRequiredError
        ? 'bots.guided.modelRequired' : 'bots.createWizard.createFailed'));
    } finally {
      submitting.current = false;
      if (alive.current) setCreating(false);
    }
  };
  const title = t(importing ? 'bots.import.title' : 'bots.guided.title');
  const content = (
    <>
      <div className="mb-8 flex shrink-0 items-center justify-between gap-4">
        {inline ? (
          <h1 className="text-20 font-medium">{title}</h1>
        ) : (
          <Dialog.Title className="text-20 font-medium">{title}</Dialog.Title>
        )}
        {!inline && (
          <Button
            variant="secondary"
            size="lg"
            tone="quiet"
            type="button"
            onClick={close}
            disabled={creating}
          >
            {t('commonUi.confirmDialog.cancel')}
          </Button>
        )}
    </div>
    {importing ? <BotImportForm key={dataOwnerId} initialSourceId={deepLinkSourceId} onBusy={setCreating} onBack={() => setImporting(false)} onCreated={botId => { const bot = bots.find(bot => bot.id === botId); if (onCreated && bot) onCreated(bot); else navigate(`/bots/${botId}`); onClose?.(); }} /> : <form onSubmit={event => { event.preventDefault(); void create(); }}>
      <div className="flex items-center gap-5">
        <BotPortraitPicker value={portrait} allowLiveAvatar={!target} allowAnimatedUpload={!target} disabled={creating || !!pending} onChange={setPortrait} />
        <label className="min-w-0 flex-1 text-13 text-[var(--text-secondary)]">
          {t('bots.creationName')}
          <input autoFocus value={name} maxLength={200} disabled={creating || !!pending} onChange={event => setName(event.target.value)}
            className="mt-2 h-11 w-full rounded-full border border-[var(--border-default)] bg-[var(--confirm-bg)] px-3 text-16 text-[var(--text-primary)] outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]" />
        </label>
      </div>
        {!onCreated && (peers.length > 0 || target) && (
          <div className="mt-5 flex items-center justify-between gap-4 text-13">
            <span>{t('bots.cloud.homeLabel')}</span>
            <Select label={t('bots.cloud.homeLabel')} size="compact" width="xs"
              value={target ? `device:${target.id}` : 'local'} disabled={creating || !!pending}
              options={[
                { value: 'local', label: t('bots.cloud.thisComputer') },
                ...(target && !peers.some(device => device.deviceId === target.id) ? [{ value: `device:${target.id}`, label: target.name }] : []),
                ...peers.map(device => ({ value: `device:${device.deviceId}`, label: device.name })),
              ]}
              onValueChange={value => {
                const next = peers.find(device => `device:${device.deviceId}` === value);
                if (next) setTarget({ id: next.deviceId, name: next.name });
                else if (value === 'local') setTarget(null);
                setError(null);
              }}
            />
          </div>
        )}
        {!target && <div className="mt-5">
          <BotModelChainEditor
            label={t('bots.settingsTabs.model')}
            value={unsupportedModel ? [] : modelChain}
            allowPluginEngines={!hostClientMode}
            disabled={creating}
            onChange={(routes) => { setModelOverride(routes.slice(0, 1)); setError(null); }}
            onNavigateToProviders={() => {
              providerSetupDraft = { owner: getDataOwnerGeneration(), dataOwnerId, name, portrait, initialPortrait, modelOverride };
              navigate('/settings?tab=providers');
            }}
          />
          <p className="mt-1 text-12 leading-5 text-[var(--text-secondary)]">
            {t(unsupportedModel ? 'bots.guided.modelRequired' : modelOverride ? 'bots.guided.modelForThisBot' : 'bots.guided.modelFollowsDefault')}
          </p>
        </div>}
        {(unavailable || error || duplicate) && (
          <p role="alert" className="mt-4 text-13 text-[var(--text-danger)]">{unavailable || (duplicate ? t('bots.guided.duplicateName') : error)}</p>
        )}
        <div className="mt-8 flex justify-between gap-3">
          <Button variant="secondary" size="lg" type="button" disabled={creating || !!target} onClick={() => setImporting(true)}>{t('bots.import.entry')}</Button>
          <Button
            variant="cta"
            size="lg"
            loading={creating}
            type="submit"
            disabled={creating || !!unavailable || !name.trim() || duplicate || !portrait}
          >
            {t('bots.guided.generate')}
            <ArrowRight size={16} />
          </Button>
      </div>
    </form>}
    </>
  );
  if (inline)
    return (
      <main className="flex h-full items-center justify-center bg-[var(--surface)] px-6 text-[var(--text-primary)]"><div className={importing ? "flex max-h-[90vh] w-full max-w-lg flex-col" : "w-full max-w-lg"}>{content}</div></main>
    );
  return (
    <Dialog.Root open onOpenChange={open => { if (!open && !creating) close(); }}>
      <Dialog.Portal>
        <Dialog.Overlay className="modal-scrim fixed inset-0 z-modal">
          <Dialog.Content aria-describedby={undefined} onPointerDownOutside={(event) => event.preventDefault()} onCloseAutoFocus={event => { if (restoreFocus) { event.preventDefault(); restoreFocus(); } }}
            className={`modal-panel fixed left-1/2 top-1/2 z-modal-raised max-h-[90vh] w-[calc(100vw-32px)] max-w-[520px] -translate-x-1/2 -translate-y-1/2 ${importing ? 'flex flex-col overflow-hidden' : 'overflow-y-auto'} p-6 text-[var(--text-primary)] outline-none sm:p-8`}>
            {content}
          </Dialog.Content>
        </Dialog.Overlay>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useNavigate } from 'react-router-dom';
import { useTranslation } from 'react-i18next';

import { CHAT_BODY_CLASS } from '@/components/chat/chatChrome';
import { MarkdownRenderer } from '@/components/chat/MarkdownRenderer';
import { Button } from '@/components/ui/button';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { ErrorNotice } from '@/components/ui/error-notice';
import { Spinner } from '@/components/ui/spinner';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent } from '@/contexts/dataOwnerGeneration';
import { useDeviceLinkDeviceList } from '@/features/device-link/useDeviceLinkDeviceList';
import { toast } from '@/lib/toast';
import type { CompanionTakeOverOptions, CompanionTranscriptMessage, CompanionTranscriptPage } from '../../../shared/companionCloud';
import type { BotGroupAttachment } from '../../../shared/botGroupChat';
import type { BotProfileSourceFailure } from '../../../shared/botProfileSources';
import { CompanionCindyConflictAction, useCompanionCindyConflictAction } from './CompanionCindyConflictAction';
import { BotAvatar } from './BotAvatar';
import { BotDeleteDialog } from './BotDeleteDialog';
import { BotGroupMessageAttachments, useBotGroupInlineAttachments } from './BotGroupMessageAttachments';
import { prepareRemoteCompanionWallpaperCleanup } from './companionWallpaperKey';
import { BotSessionContentHeaderRegistration, type BotChatIdentity } from './BotSessionContentHeader';
import { ensureBotProfilesLoaded } from './botStore';
import { isCompanionOutcomeUnknown, companionCloudApi, refreshCompanionCloud, useCompanionCloud } from './companionCloudStore';
import { localCompanionNeedsRecovery } from './companionCloudPresentation';
import { CompanionShadowBanner, OpenLocalCompanionChat } from './CompanionShadowBanner';
import { CompanionProfileRepairDialog } from './CompanionProfileRepairDialog';
import { BotConfigSyncDialog } from './BotConfigSyncDialog';
import { useRemoteControlConsent } from './useRemoteControlConsent';
import { useRemoteBotsSnapshot } from './remoteBotsSnapshot';

export interface CloudCompanionOfflineViewProps {
  botId: string;
  deviceId: string;
  name: string;
  avatar?: string | null;
  avatarColor?: string | null;
  deviceName: string;
  controlOff?: boolean;
  profileFailure?: BotProfileSourceFailure;
}

type TakeOverState =
  | { kind: 'idle' }
  | { kind: 'running' }
  | { kind: 'conflict'; device: string }
  | { kind: 'profile'; failure: BotProfileSourceFailure }
  | { kind: 'error'; key: string };

let transcriptOwner = getDataOwnerGeneration();
const transcriptPages = new Map<string, CompanionTranscriptPage>();
export function CloudCompanionOfflineView(props: CloudCompanionOfflineViewProps) {
  const owner = getDataOwnerGeneration();
  if (!owner.dataOwnerId || !isDataOwnerGenerationCurrent(transcriptOwner)) { transcriptOwner = owner; transcriptPages.clear(); }
  return <CloudCompanionOfflineContent key={JSON.stringify([owner, props.botId, props.deviceId])} {...props} />;
}
function CloudCompanionOfflineContent({ botId, deviceId, name, avatar, avatarColor, deviceName, controlOff = false, profileFailure }: CloudCompanionOfflineViewProps) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const conflict = useCompanionCindyConflictAction();
  const devices = useDeviceLinkDeviceList();
  const recoveryHere = localCompanionNeedsRecovery(useCompanionCloud(), botId);
  const device = deviceName.trim() || t('bots.cloud.unknownDevice');
  const identity = useMemo<BotChatIdentity>(() => ({ id: botId, deviceId, deviceName: device, name, avatar, avatarColor, sessionId: null, canonicalChat: !recoveryHere }),
    [botId, deviceId, device, name, avatar, avatarColor, recoveryHere]);
  const [messages, setMessages] = useState<CompanionTranscriptMessage[]>(() => transcriptPages.get(botId)?.messages ?? []);
  const [nextBefore, setNextBefore] = useState<string | undefined>(() => transcriptPages.get(botId)?.nextBefore);
  const [loading, setLoading] = useState(true);
  const [loadFailed, setLoadFailed] = useState(false);
  const [state, setState] = useState<TakeOverState>({ kind: 'idle' });
  const [repairOpen, setRepairOpen] = useState(false);
  const [missingProfileOpen, setMissingProfileOpen] = useState(false);
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [configSyncOpen, setConfigSyncOpen] = useState(false);
  const remoteBots = useRemoteBotsSnapshot();
  const canCopyConfigHere = botId !== 'cindy-default'
    && !remoteBots.some((candidate) => candidate.id === botId && candidate.templateId === 'cindy')
    && typeof companionCloudApi()?.getCompanionProfileSnapshot === 'function';
  const consent = useRemoteControlConsent({
    deviceId,
    purpose: t('bots.cloud.requestRemoteControlPurpose', { name }),
  });
  const scroller = useRef<HTMLDivElement>(null);
  const anchor = useRef<{ height: number; top: number } | null>(null);
  const stickToBottom = useRef(true);
  const loadingRef = useRef(false);
  const revision = useRef(0);
  const alive = useRef(true);
  const latest = useRef({ messages, nextBefore }); latest.current = { messages, nextBefore };
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);

  const load = useCallback(async (before?: string) => {
    const api = companionCloudApi();
    if (!api || loadingRef.current) return;
    loadingRef.current = true;
    setLoading(true);
    setLoadFailed(false);
    const owner = getDataOwnerGeneration();
    try {
      const page = await api.getCompanionTranscript(botId, before);
      while (!before && page.nextBefore && page.messages.length < latest.current.messages.length) {
        if (!alive.current || !isDataOwnerGenerationCurrent(owner)) return;
        const cursor = page.nextBefore;
        const older = await api.getCompanionTranscript(botId, cursor);
        const ids = new Set(page.messages.map(row => row.id));
        page.messages = [...older.messages.filter(row => !ids.has(row.id)), ...page.messages];
        page.nextBefore = older.nextBefore;
        if (page.nextBefore === cursor) throw new Error('INVALID_CHAT_PAGE');
      }
      if (!alive.current || !isDataOwnerGenerationCurrent(owner)) return;
      revision.current++;
      if (before && scroller.current) anchor.current = { height: scroller.current.scrollHeight, top: scroller.current.scrollTop };
      const next = { messages: before ? [...page.messages.filter(m => !latest.current.messages.some(c => c.id === m.id)), ...latest.current.messages] : page.messages,
        nextBefore: page.nextBefore };
      transcriptPages.set(botId, next);
      void api.chatDisplayCache?.({ action: 'write', key: `companion:${botId}`, owner, value: next }).catch(() => undefined);
      setMessages(next.messages); setNextBefore(next.nextBefore);
    } catch (error) {
      if (alive.current && isDataOwnerGenerationCurrent(owner)) {
        if (/FORBIDDEN|PERMISSION_DENIED/.test(String(error))) {
          revision.current++; transcriptPages.delete(botId); setMessages([]); setNextBefore(undefined);
          void api.chatDisplayCache?.({ action: 'remove', key: `companion:${botId}`, owner }).catch(() => undefined);
        }
        setLoadFailed(true);
      }
    } finally {
      loadingRef.current = false;
      setLoading(false);
    }
  }, [botId]);

  useEffect(() => {
    const owner = getDataOwnerGeneration();
    const version = revision.current;
    void companionCloudApi()?.chatDisplayCache?.({ action: 'read', key: `companion:${botId}`, owner }).then(value => {
      const page = value as CompanionTranscriptPage | null;
      if (!alive.current || !isDataOwnerGenerationCurrent(owner) || revision.current !== version
        || !page || !Array.isArray(page.messages) || !page.messages.every(row => row && typeof row.id === 'string' && typeof row.text === 'string' && Number.isFinite(row.createdAt))) return;
      transcriptPages.set(botId, page); setMessages(page.messages); setNextBefore(page.nextBefore);
    }).catch(() => undefined);
    stickToBottom.current = true;
    void load();
  }, [botId, load]);

  useLayoutEffect(() => {
    const node = scroller.current;
    if (!node) return;
    if (anchor.current) {
      node.scrollTop = node.scrollHeight - anchor.current.height + anchor.current.top;
      anchor.current = null;
    } else if (stickToBottom.current) {
      node.scrollTop = node.scrollHeight;
    }
  }, [messages]);

  const takeOver = async (options?: CompanionTakeOverOptions) => {
    const api = companionCloudApi();
    if (!api || state.kind === 'running') return;
    setState({ kind: 'running' });
    setMissingProfileOpen(false);
    conflict.clear();
    const owner = getDataOwnerGeneration();
    try {
      const result = options ? await api.takeOverCompanion(botId, options) : await api.takeOverCompanion(botId);
      if (!isDataOwnerGenerationCurrent(owner)) return;
      if (result.ok) {
        await ensureBotProfilesLoaded(true).catch(() => undefined);
        refreshCompanionCloud();
        navigate(`/bots/${encodeURIComponent(botId)}`);
        return;
      }
      refreshCompanionCloud();
      conflict.report(result);
      if (result.code === 'PROFILE_SNAPSHOT_MISSING' && !options?.allowMissingProfile) {
        setState({ kind: 'idle' });
        setMissingProfileOpen(true);
      } else if (result.code === 'HOME_CONFLICT') {
        const winner = devices?.find((candidate) => candidate.deviceId === result.homeDeviceId)?.name?.trim() || t('bots.cloud.unknownDevice');
        if (result.homeDeviceId && result.homeDeviceId !== deviceId) {
          toast.info(t('bots.cloud.takeOverConflict', { name, device: winner }));
          setState({ kind: 'idle' });
          navigate(`/bots/remote/${encodeURIComponent(result.homeDeviceId)}/${encodeURIComponent(botId)}`);
        } else setState({ kind: 'conflict', device: winner });
      } else if (result.profileFailure) setState({ kind: 'profile', failure: result.profileFailure });
      else setState({ kind: 'error', key: result.code === 'OFFLINE' ? 'bots.cloud.takeOverOffline'
        : result.code === 'NOT_ENABLED' ? 'bots.cloud.notEnabled'
        : result.code === 'LOCAL_CINDY_CONFLICT' ? 'bots.cloud.localCindyConflict'
        : result.code === 'PROFILE_SNAPSHOT_MISSING' ? 'bots.cloud.missingProfileFailed'
        : result.code === 'MODEL_UNAVAILABLE' ? 'bots.cloud.modelSetupHint'
        : result.code === 'LOCAL_QUEUED_INPUT' ? 'bots.cloud.localQueuedInput'
        : result.code === 'REMOTE_RESULT_UNKNOWN' ? 'bots.cloud.operationResultUnknown'
        : 'bots.cloud.takeOverFailed' });
    } catch (error) {
      if (isDataOwnerGenerationCurrent(owner)) setState({ kind: 'error',
        key: isCompanionOutcomeUnknown(error) ? 'bots.cloud.operationResultUnknown' : 'bots.cloud.takeOverFailed' });
    }
  };

  const sourceFailure = state.kind === 'profile' ? state.failure : profileFailure;
  const needsModelSetup = state.kind === 'error' && state.key === 'bots.cloud.modelSetupHint';
  const queuedInput = state.kind === 'error' && state.key === 'bots.cloud.localQueuedInput';
  return (
    <main className="flex h-full min-h-0 flex-col bg-[var(--surface)]" data-testid="cloud-companion-offline">
      <BotSessionContentHeaderRegistration bot={identity} />
      <CompanionProfileRepairDialog botId={botId} open={repairOpen} onOpenChange={setRepairOpen} />
      <BotConfigSyncDialog
        open={configSyncOpen}
        onOpenChange={setConfigSyncOpen}
        source={configSyncOpen ? {
          kind: 'remote',
          bot: {
            id: botId,
            name,
            avatar,
            avatarColor,
            deviceId,
            deviceName: device,
            online: false,
          },
          cloudSynced: true,
        } : null}
      />
      <ConfirmDialog
        open={missingProfileOpen}
        onOpenChange={(open) => { if (!open && state.kind !== 'running') setMissingProfileOpen(false); }}
        title={t('bots.cloud.missingProfileTitle', { name })}
        description={t('bots.cloud.missingProfileDescription', { name })}
        confirmText={t('bots.cloud.missingProfileConfirm')}
        cancelText={t('bots.cancel')}
        loading={state.kind === 'running'}
        onConfirm={() => void takeOver({ allowMissingProfile: true })}
      />
      {sourceFailure ? <ErrorNotice
        role="alert"
        className="mx-4 mt-3"
        message={t('bots.cloud.takeOverFailed', { name })}
        description={state.kind === 'running' ? t('bots.cloud.takingOver', { name })
          : state.kind === 'conflict' ? t('bots.cloud.takeOverConflict', { name, device: state.device })
          : state.kind === 'error' ? t(state.key, { name })
            : t(sourceFailure.field === 'identitySource' ? 'bots.cloud.profileIdentityTooLong' : 'bots.cloud.profileUserTooLong', { limit: sourceFailure.maxLength })}
        details={`INVALID_PARAMS: ${sourceFailure.field} > ${sourceFailure.maxLength}`}
        actions={<><CompanionCindyConflictAction action={conflict.action} />
          {typeof companionCloudApi()?.repairCompanionProfile === 'function' && <Button variant="primary" size="md" disabled={state.kind === 'running'} onClick={() => setRepairOpen(true)}>{t('bots.cloud.repair.action')}</Button>}
          <Button variant="secondary" size="md" loading={state.kind === 'running'} disabled={state.kind === 'running'} onClick={() => void takeOver()}>{t('bots.retry')}</Button>
          {typeof companionCloudApi()?.deleteCompanion === 'function' && <Button variant="secondary" tone="danger" size="md" disabled={state.kind === 'running'} onClick={() => setDeleteOpen(true)}>{t('bots.lifecycle.delete')}</Button>}</>}
      /> : recoveryHere ? <CompanionShadowBanner botId={botId} name={name} /> : <section
        role="status"
        className="mx-4 mt-3 flex flex-wrap items-center gap-3 rounded-xl border border-[var(--border-default)] bg-[var(--surface-elevated)] px-4 py-3"
      >
        <div className={`flex min-w-0 flex-1 items-center gap-3${conflict.action || queuedInput ? ' basis-full' : ''}`}>
          <BotAvatar bot={identity} size="sm" />
          <div className="min-w-0 flex-1">
            <p className="text-14 font-medium text-[var(--text-primary)]">
              {t(controlOff ? 'bots.cloud.homeControlOff' : 'bots.cloud.homeOffline', { device })}
            </p>
            <p className="mt-0.5 text-12 text-[var(--text-secondary)]">
              {state.kind === 'running' ? t('bots.cloud.takingOver', { name })
                : state.kind === 'conflict' ? t('bots.cloud.takeOverConflict', { name, device: state.device })
                  : state.kind === 'error' ? t(state.key, { name })
                    : controlOff && consent.feedbackKey ? t(consent.feedbackKey, { device })
                      : t('bots.cloud.takeOverHint', { name })}
            </p>
          </div>
        </div>
        <CompanionCindyConflictAction action={conflict.action} />
        {needsModelSetup ? (
          <Button type="button" variant="primary" size="md"
            onClick={() => navigate('/settings?tab=model-groups&section=buddies')}>
            {t('bots.model.openSettings')}
          </Button>
        ) : null}
        {queuedInput ? <OpenLocalCompanionChat botId={botId} /> : null}
        {typeof companionCloudApi()?.deleteCompanion === 'function' ? (
          <Button
            variant="secondary"
            tone="danger"
            size="md"
            type="button"
            disabled={state.kind === 'running' || consent.pending}
            onClick={() => setDeleteOpen(true)}
          >
            {t('bots.lifecycle.delete')}
          </Button>
        ) : null}
        {canCopyConfigHere ? (
          <Button
            variant="secondary"
            size="md"
            type="button"
            disabled={state.kind === 'running' || consent.pending}
            onClick={() => setConfigSyncOpen(true)}
          >
            {t('bots.configSync.copyHereShort')}
          </Button>
        ) : null}
        {controlOff && consent.available ? (
          <Button
            variant={needsModelSetup ? 'secondary' : 'primary'}
            size="md"
            type="button"
            loading={consent.pending}
            disabled={state.kind === 'running' || consent.pending}
            onClick={() => void consent.request()}
          >
            {t('bots.cloud.requestRemoteControl')}
          </Button>
        ) : null}
        <Button
          variant={needsModelSetup || queuedInput || (controlOff && consent.available) ? 'secondary' : 'primary'}
          size="md"
          type="button"
          loading={state.kind === 'running'}
          disabled={state.kind === 'running' || consent.pending}
          onClick={() => void takeOver()}
        >
          {t('bots.cloud.continueHere')}
        </Button>
      </section>}
      <div
        ref={scroller}
        className="min-h-0 flex-1 overflow-y-auto px-6 py-4"
        onScroll={(event) => {
          const node = event.currentTarget;
          stickToBottom.current = node.scrollHeight - node.scrollTop - node.clientHeight < 24;
          if (node.scrollTop < 40 && nextBefore && !loadingRef.current) void load(nextBefore);
        }}
      >
        <div className="mx-auto flex max-w-3xl flex-col gap-4">
          {nextBefore ? (
            <Button variant="secondary" tone="quiet" compact type="button" className="self-center" disabled={loading} onClick={() => void load(nextBefore)}>
              {t('bots.cloud.loadOlder')}
            </Button>
          ) : null}
          {loading && messages.length === 0 ? <Spinner size={18} className="self-center" /> : null}
          {loadFailed ? (
            <div role="alert" className="flex flex-col items-center gap-2 text-13 text-[var(--text-secondary)]">
              <p>{t('bots.cloud.loadFailed')}</p>
              <Button variant="secondary" compact type="button" onClick={() => void load(messages.length ? nextBefore : undefined)}>
                {t('bots.cloud.reload')}
              </Button>
            </div>
          ) : null}
          {!loading && !loadFailed && messages.length === 0 ? (
            <p className="text-center text-13 text-[var(--text-tertiary)]">{t('bots.cloud.empty')}</p>
          ) : null}
          {messages.map((message) => message.role === 'user' ? (
            <article key={message.id} className="flex flex-col items-end gap-2">
              {message.text ? (
                <div className={`max-w-[72%] whitespace-pre-wrap break-words rounded-xl border border-[var(--msg-user-border)] bg-[var(--msg-user-bg)] px-3.5 py-2.5 text-[var(--msg-user-text)] ${CHAT_BODY_CLASS}`}>
                  {message.text}
                </div>
              ) : null}
              {message.attachments?.length ? <CloudMessageAttachments botId={botId} files={message.attachments} align="end" /> : null}
            </article>
          ) : (
            <article key={message.id} className={`flex min-w-0 flex-col gap-2 text-[var(--msg-assistant-text)] ${CHAT_BODY_CLASS}`}>
              {message.attachments?.length ? (
                <CloudMessageAttachments
                  botId={botId}
                  files={message.attachments}
                  align="start"
                  renderText={message.text
                    ? (inline) => (
                        <MarkdownRenderer
                          renderRichAnswers
                          streamFadeKey={`cloud:${botId}:${message.id}`}
                          workingDir=""
                          content={message.text}
                          allowPrivilegedLinks={false}
                          resolveInlineAttachment={inline.resolveInlineAttachment}
                          onOpenInlineAttachment={inline.openInlineAttachment}
                        />
                      )
                    : undefined}
                />
              ) : message.text ? (
                <MarkdownRenderer renderRichAnswers streamFadeKey={`cloud:${botId}:${message.id}`} workingDir="" content={message.text} allowPrivilegedLinks={false} />
              ) : null}
            </article>
          ))}
        </div>
      </div>
      <p className="border-t border-[var(--border-default)] px-6 py-3 text-center text-12 text-[var(--text-tertiary)]">
        {t('bots.cloud.readOnlyNote')}
      </p>
      <BotDeleteDialog
        bot={deleteOpen ? { id: botId, name } : null}
        offline
        deleteAction={async ({ keepLocalProject }) => {
          const api = companionCloudApi();
          if (!api || typeof api.deleteCompanion !== 'function') throw new Error('NOT_ENABLED');
          const cleanWallpaper = prepareRemoteCompanionWallpaperCleanup(deviceId, botId);
          const owner = getDataOwnerGeneration();
          const result = await api.deleteCompanion(botId, { keepLocalProject });
          if (!isDataOwnerGenerationCurrent(owner)) return;
          if (!result.ok) throw new Error(result.code);
          await cleanWallpaper();
          transcriptPages.delete(botId);
          refreshCompanionCloud();
        }}
        onOpenChange={setDeleteOpen}
        onDeleted={() => {
          toast.success(t('bots.lifecycle.deleted'));
          navigate('/bots', { replace: true });
        }}
      />
    </main>
  );
}

export const CLOUD_ATTACHMENT_LOADS = 2;
let attachmentLoads = 0;
const attachmentQueue: Array<() => void> = [];

function queuedAttachmentLoad(load: () => Promise<void>, wanted: () => boolean): void {
  const start = () => {
    if (!wanted()) { attachmentQueue.shift()?.(); return; }
    attachmentLoads += 1;
    void load().finally(() => { attachmentLoads -= 1; attachmentQueue.shift()?.(); });
  };
  if (attachmentLoads < CLOUD_ATTACHMENT_LOADS) start();
  else attachmentQueue.push(start);
}

function useNearView(ref: { current: Element | null }): boolean {
  const [near, setNear] = useState(() => typeof IntersectionObserver === 'undefined');
  useEffect(() => {
    if (near || !ref.current || typeof IntersectionObserver === 'undefined') return;
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) setNear(true);
    }, { rootMargin: '600px 0px' });
    observer.observe(ref.current);
    return () => observer.disconnect();
  }, [near, ref]);
  return near;
}

function CloudMessageAttachments({ botId, files, align, renderText }: {
  botId: string;
  files: ReadonlyArray<{ mediaId: string; name: string }>;
  align: 'start' | 'end';
  renderText?: (inline: ReturnType<typeof useBotGroupInlineAttachments>) => ReactNode;
}) {
  const [loaded, setLoaded] = useState<Record<string, BotGroupAttachment | 'unavailable'>>({});
  const key = files.map((file) => file.mediaId).join(',');
  const box = useRef<HTMLDivElement | null>(null);
  const near = useNearView(box);
  const scope = useMemo(() => ({ owner: getDataOwnerGeneration(), live: false,
    pending: new Map<string, Promise<BotGroupAttachment>>() }), [botId, key]);
  useLayoutEffect(() => {
    scope.live = true;
    return () => { scope.live = false; };
  }, [scope]);
  useEffect(() => {
    if (!near) return;
    const api = companionCloudApi();
    let live = true;
    for (const file of files) {
      const settle = (value: BotGroupAttachment | 'unavailable') => {
        if (live && scope.live && isDataOwnerGenerationCurrent(scope.owner)) setLoaded((current) => ({ ...current, [file.mediaId]: value }));
      };
      if (!api || typeof api.getCompanionAttachment !== 'function') { settle('unavailable'); continue; }
      queuedAttachmentLoad(() => api.getCompanionAttachment(botId, file.mediaId)
        .then((value) => settle({ ...value, id: file.mediaId }), () => settle('unavailable')),
      () => live && scope.live && isDataOwnerGenerationCurrent(scope.owner));
    }
    return () => { live = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- keyed by the files' ids
  }, [botId, key, near, scope]);
  const assertCurrent = () => {
    if (!scope.live || !isDataOwnerGenerationCurrent(scope.owner)) throw new Error('OWNER_CHANGED');
  };
  const refetch = async (attachment: BotGroupAttachment) => {
    assertCurrent();
    const api = companionCloudApi();
    if (typeof api?.getCompanionAttachment !== 'function') throw new Error('PRECONDITION_FAILED');
    let pending = scope.pending.get(attachment.id);
    if (!pending) {
      pending = api.getCompanionAttachment(botId, attachment.id).then(value => {
        assertCurrent();
        const recovered = { ...value, id: attachment.id };
        setLoaded(current => ({ ...current, [attachment.id]: recovered }));
        return recovered;
      }).finally(() => { scope.pending.delete(attachment.id); });
      scope.pending.set(attachment.id, pending);
    }
    return pending;
  };
  const isMissing = async (path: string) => {
    assertCurrent();
    const stat = await window.electronAPI.fsBrowse?.statPath(path);
    assertCurrent();
    return stat?.kind === 'missing';
  };
  const resolveAttachmentPath = async (attachment: BotGroupAttachment, path: string) => {
    if (!await isMissing(path)) return path;
    const recovered = await refetch(attachment);
    if (!recovered.path) throw new Error('ATTACHMENT_UNAVAILABLE');
    return recovered.path;
  };
  const recoverAttachmentImage = async (attachment: BotGroupAttachment) => {
    if (!attachment.url?.startsWith('xdt-file://local/')) return false;
    try { return Boolean((await refetch(attachment)).url); }
    catch { return false; }
  };
  const resolveAttachmentImage = async (attachment: BotGroupAttachment, url: string) => {
    assertCurrent();
    if (!url.startsWith('xdt-file://local/')) return url;
    const path = new URL(url).searchParams.get('path');
    if (!path || !await isMissing(path)) return url;
    const recovered = await refetch(attachment);
    assertCurrent();
    if (!recovered.url) throw new Error('ATTACHMENT_UNAVAILABLE');
    return recovered.url;
  };
  const attachments: BotGroupAttachment[] = files.map((file) => {
    const value = loaded[file.mediaId];
    if (value && value !== 'unavailable') return value;
    return { id: file.mediaId, name: file.name, category: 'file', mimeType: '', size: 0, url: null, path: null,
      state: value === 'unavailable' ? 'unavailable' : 'loading' };
  });
  const inline = useBotGroupInlineAttachments({
    attachments,
    resolveAttachmentPath,
    resolveAttachmentImage,
  });
  return (
    <>
      {renderText ? renderText(inline) : null}
      <div ref={box} className="min-w-0 max-w-full">
        <BotGroupMessageAttachments attachments={attachments} align={align}
          resolveAttachmentPath={resolveAttachmentPath} recoverAttachmentImage={recoverAttachmentImage}
          resolveAttachmentImage={resolveAttachmentImage} />
      </div>
      {inline.previewNode}
    </>
  );
}

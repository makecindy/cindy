import { qualifiedCardPrKey } from '@cindy/maker-shared';
import { DownloadImageMenuItem } from '@/components/chat/DownloadImageMenuItem';
import { GhostCardSessionLink } from './GhostCardSessionLink';
import { ghostCardSessionLinkId } from '@cindy/maker-shared/ghost-card-form';
import { createRoot } from 'react-dom/client';
import { MediaScrubber } from '@/components/ui/media-scrubber';
import { GhostMailHistory } from './GhostMailHistory';
import { GhostCardForm } from './GhostCardForm';
import { readGhostCardForm, readGhostCardSupersededBy, readMailCard, mailCardStatus, mailSendRemainingFraction, isLegacyMailCard, readGhostCardFormChange, mergeGhostCardFormValues, trackGhostCardFormDelivery, releaseGhostCardFormDelivery, pendingGhostCardFormDelivery, visibleMailAttachments, type MailCardData } from '@cindy/maker-shared/ghost-card-form';
import { openMailCard } from '@/features/right-sidebar/lib/mailPreview';
import sliderCss from '@/components/ui/slider.css?inline';

import { memo, useCallback, useEffect, useLayoutEffect, useId, useMemo, useRef, useState, useSyncExternalStore, type ReactNode, type RefObject } from 'react';
import { useTranslation } from 'react-i18next';
import { Check, ChevronDown, Copy, FolderOpen, Ghost, Loader2 } from 'lucide-react';

import { ImageLightbox, imageSourceSnapshotFields } from './ImageLightbox';
import { mailCardFooterHtml, updateGhostCardDocument } from './mailCardFooter';
import { ModelLightbox } from './ModelLightbox';
import { GhostCardPromptPanel } from './GhostCardHostPrompts';
import { GhostCardModelSelect } from './GhostCardModelSelect';
import { toast } from '@/lib/toast';
import { registerMedia } from '@/lib/mediaPlaybackBus';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuFixedAnchor,
  DropdownMenuItem,
} from '@/components/ui/dropdown-menu';
import { useInstalledGhosts } from '@/cindy-brain/useInstalledGhosts';
import { findInstalledGhostByInstanceId } from '../../../shared/pluginIdentity';
import {
  getGhostCardEntry,
  getGhostCardSnapshot,
  listSpawnCards,
  noteCardMeasuredHeight,
  retainRemoteCardSession,
  subscribeGhostCards,
  type GhostRemoteCardSource,
} from '@/cindy-brain/ghostCardStore';
import { dispatchGhostCardAction } from '@/cindy-brain/ghostCardActions';
import { useRemoteCardIdentity } from '@/cindy-brain/useRemoteCardIdentity';
import { useRemoteMailImages } from '@/cindy-brain/useRemoteMailImages';
import { RemoteCardModelRequest, useRemoteCardPromptFor } from './RemoteCardPrompt';
import { useGhostCardThemeVars } from '@/cindy-brain/useGhostCardThemeVars';
import { alignFrameWithGate } from '@/lib/hiddenAnimationGate';
import { startGhostCardLiveIndicators } from '@/cindy-brain/ghostCardLive';
import { fillGhostCardPrStatus, fillGhostCardTaskAutoArchiveHint, readPrStatusSlotKey } from '@/cindy-brain/ghostCardPrStatus';
import {
  cancelGhostCardTaskAutoArchive,
  getGhostCardTaskAutoArchiveState,
  type GhostCardTaskAutoArchiveState,
  onGhostCardTaskAutoArchiveChange,
  requestGhostCardTaskArchive,
  setGhostCardTaskAutoArchiveArmed,
} from '@/cindy-brain/ghostCardTaskArchive';
import { fillGhostCardIcons } from '@/cindy-brain/ghostCardIcons';
import { usePrStatuses, useTaskPrArchiveEligibility } from '@/contexts/PrRefsContext';
import {
  extractGhostCardGallerySrcs,
  getGhostCardGalleryImages,
  ghostCardGalleryId,
} from '@/cindy-brain/ghostCardGallery';
import {
  GHOST_CARD_ACTION_INFLIGHT_MS,
  GHOST_CARD_HEIGHT_MAX,
  GHOST_CARD_HEIGHT_MIN,
  isFullWidthGhostCardHtml,
  isGhostCardCopyLinkAllowed,
  isGhostCardLinkAllowed,
  isGhostCardModelSelection,
  type GhostCardModelSelection,
} from '@/../shared/ghost';

const CARD_MAX_WIDTH = 460;

const AUDIO_PLAY_SVG =
  '<svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor" style="margin-left:1px" aria-hidden="true"><polygon points="6 3 20 12 6 21 6 3"/></svg>';
const AUDIO_PAUSE_SVG =
  '<svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><rect x="6" y="4" width="4" height="16" rx="1"/><rect x="14" y="4" width="4" height="16" rx="1"/></svg>';

function formatAudioClock(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return '0:00';
  const total = Math.floor(seconds);
  const m = Math.floor(total / 60);
  const s = total % 60;
  return `${m}:${s.toString().padStart(2, '0')}`;
}

function buildAudioRowHtml(durationLabel: string): string {
  const timeStyle =
    'flex-shrink:0;font-size:11px;font-weight:500;font-variant-numeric:tabular-nums;color:var(--msg-tool-card-chevron,#525252)';
  return (
    '<div data-x-row style="display:flex;align-items:center;gap:12px;user-select:none">' +
    '<button type="button" data-x-play aria-label="" style="display:flex;width:28px;height:28px;flex:0 0 auto;align-items:center;justify-content:center;border-radius:9999px;border:0;padding:0;cursor:pointer;background:var(--msg-tool-card-text,#262626);color:var(--msg-tool-card-bg,#ffffff)">' +
    AUDIO_PLAY_SVG +
    '</button>' +
    `<span data-x-cur style="${timeStyle}">0:00</span>` +
    '<div data-x-track style="flex:1;min-width:0"></div>' +
    `<span data-x-dur style="${timeStyle}">${durationLabel}</span>` +
    '</div>'
  );
}

function buildCardSrcDoc(sanitizedHtml: string, themeVars: string): string {
  return [
    '<!doctype html><html><head>',
    '<meta charset="utf-8">',
    '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; img-src cindy-media:; style-src \'unsafe-inline\'">',
    themeVars ? `<style>${themeVars}</style>` : '',
    readGhostCardForm(sanitizedHtml) ? '<style>[data-ghost-form]{display:none}</style>' : '',
    readMailCard(sanitizedHtml) ? `<style>
      body > div:last-child{display:grid!important;grid-template-columns:minmax(0,1fr) auto;gap:2px 12px;padding:8px 12px!important;align-items:center}
      body > div:last-child > div:first-child{grid-column:1;grid-row:1;overflow-wrap:anywhere}
      body > div:last-child > div:last-child{display:contents!important}
      body > div:last-child > div:last-child > span{grid-column:1;grid-row:2;overflow-wrap:anywhere;font-variant-numeric:tabular-nums}
      body > div:last-child > div:last-child > div{grid-column:2;grid-row:1 / span 2}
      body > div:last-child > div:not(:first-child):not(:last-child){grid-column:1 / -1;grid-row:3;margin-top:0!important;overflow-wrap:anywhere}
      body button[data-ghost-action]{transition:opacity 150ms ease}
    </style>` : '',
    '<style>html,body{margin:0;padding:0;overflow:hidden;font-family:system-ui,-apple-system,sans-serif}img{max-width:100%;-webkit-user-drag:none;-webkit-user-select:none;user-select:none}@media (prefers-reduced-motion:reduce){*{animation:none!important;transition:none!important}}</style>',
    `<style>${sliderCss}</style>`,
    '</head><body>',
    mailCardFooterHtml(sanitizedHtml),
    '</body></html>',
  ].join('');
}

export const CARD_EXPAND_TOGGLE_EVENT = 'xdt-card-expand-toggle';

export function MailCardEditor({ callId, html, height, sessionId }: { callId: string; html: string; height: number; sessionId: string }) {
  const themeVars = useGhostCardThemeVars();
  const { t } = useTranslation();
  if (readMailCard(html)?.state === 'deleted') return <div className="p-3 text-13 text-muted-foreground">{mailCardStatus(readMailCard(html)!)}</div>;
  return <GhostCardCanvas callId={callId} html={html} height={height} sessionId={sessionId}
    themeVars={themeVars} ariaTitle={t('mailReader.title')} running={false} mailPanel />;
}

function useGhostCardOwner(callId: string, ghostId: string, locale: string) {
  const ghost = findInstalledGhostByInstanceId(useInstalledGhosts(), ghostId);
  const remote = useRemoteCardSource(callId);
  const identity = useRemoteCardIdentity(remote, ghostId, locale);
  if (remote) return { name: identity?.name ?? ghost?.manifest.name ?? ghostId, icon: identity?.icon ?? null, externalLinks: remote.externalLinks };
  return { name: ghost?.manifest.name ?? ghostId, icon: ghost?.iconDataUrl ?? null, externalLinks: ghost?.manifest.card?.externalLinks };
}

function useRemoteCardSource(callId: string): GhostRemoteCardSource | undefined {
  return useSyncExternalStore(subscribeGhostCards, () => {
    const entry = getGhostCardEntry(callId);
    return entry?.status === 'ready' ? entry.remote : undefined;
  });
}

export function GhostCardPreview({ callId, ghostId, html, sessionId, onEscape, settingsButtonRef }: {
  callId: string; ghostId: string; html: string; sessionId: string; onEscape?: () => void; settingsButtonRef?: RefObject<HTMLButtonElement | null>;
}) {
  const themeVars = useGhostCardThemeVars();
  const { t, i18n } = useTranslation();
  const { name, externalLinks } = useGhostCardOwner(callId, ghostId, i18n.language);
  return <GhostCardCanvas callId={callId} html={html} height={GHOST_CARD_HEIGHT_MIN}
    sessionId={sessionId} themeVars={themeVars} running={false} persistHeight={false} onEscape={onEscape} settingsButtonRef={settingsButtonRef}
    ariaTitle={t('chat.ghostCall.cardAria', { name, tool: '' })}
    allowExternalLinks={externalLinks} />;
}

type MailPendingSend = {
  kind: 'send' | 'now';
  key: string;
  initialHtml?: string;
  fieldsSignature: string;
  submittedFieldsSignature: string;
  delivered: boolean;
  timeoutId: number | null;
};

function mailFieldsSignature(mail: MailCardData, overrides?: Record<string, string>): string {
  return JSON.stringify(mail.fields.map((field) => [field.name, overrides?.[field.name] ?? field.value]));
}

function shouldClearMailPending(pending: MailPendingSend | null, mail: MailCardData | null, html: string): boolean {
  if (!pending) return false;
  if (!mail || mail.key !== pending.key || mail.supersededBy) return true;
  if (pending.kind === 'send') {
    if (html === pending.initialHtml) return false;
    pending.initialHtml = undefined;
    if (['sending', 'sent', 'error', 'unconfirmed', 'deleting', 'deleted'].includes(mail.state)) return true;
    if (pending.delivered) {
      const signature = mailFieldsSignature(mail);
      if (signature !== pending.fieldsSignature && signature !== pending.submittedFieldsSignature) return true;
    }
    return false;
  }
  return !mail.pendingSend;
}
function GhostCardCanvas({
  callId,
  html,
  animatedHtml,
  height,
  running,
  themeVars,
  ariaTitle,
  sessionId,
  allowExternalLinks,
  mailPanel = false,
  persistHeight = true,
  onEscape,
  settingsButtonRef,
  onMailPendingChange,
}: {
  callId: string;
  html: string;
  animatedHtml?: string;
  height: number;
  running: boolean;
  themeVars: string;
  ariaTitle: string;
  sessionId?: string;
  allowExternalLinks?: boolean;
  mailPanel?: boolean;
  persistHeight?: boolean;
  onEscape?: () => void;
  settingsButtonRef?: RefObject<HTMLButtonElement | null>;
  onMailPendingChange?: (pending: boolean) => void;
}): ReactNode {
  const { t } = useTranslation();
  const tRef = useRef(t);
  tRef.current = t;
  const editorId = useId();
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const remote = useRemoteCardSource(callId);
  const remoteRef = useRef(remote);
  remoteRef.current = remote;
  useEffect(() => {
    if (!remote) return;
    return retainRemoteCardSession(remote.deviceId, remote.sessionId);
  }, [remote?.deviceId, remote?.sessionId]);
  const remotePrompt = useRemoteCardPromptFor(callId);
  const allowExternalLinksRef = useRef(allowExternalLinks);
  allowExternalLinksRef.current = allowExternalLinks;
  const callIdRef = useRef(callId);
  callIdRef.current = callId;
  const htmlRef = useRef(html);
  htmlRef.current = html;
  const onEscapeRef = useRef(onEscape);
  onEscapeRef.current = onEscape;
  const anchorRef = useRef<HTMLDivElement | null>(null);
  const liveDisposeRef = useRef<(() => void) | null>(null);
  const liveTargetsRef = useRef<HTMLElement[]>([]);
  const actionLockTimersRef = useRef<Map<HTMLElement, number>>(new Map());
  const mailPendingSendRef = useRef<MailPendingSend | null>(null);
  const mailVisualDirtyRef = useRef(false);
  const [mailPendingKind, setMailPendingKind] = useState<'send' | 'now' | null>(null);
  const syncSettingsButtonRef = useRef<((doc: Document) => void) | null>(null);
  const attachClickBridgeRef = useRef<(() => void) | null>(null);
  useEffect(() => () => {
    liveDisposeRef.current?.();
    liveTargetsRef.current = [];
    actionLockTimersRef.current.forEach((timer) => window.clearTimeout(timer));
    actionLockTimersRef.current.clear();
    if (mailPendingSendRef.current?.timeoutId != null) {
      window.clearTimeout(mailPendingSendRef.current.timeoutId);
      mailPendingSendRef.current.timeoutId = null;
    }
  }, []);
  const formFields = useMemo(() => readGhostCardForm(html), [html]);
  const mail = useMemo(() => readMailCard(html), [html]);
  const remoteMailImageUrls = useMemo(() => !mail ? [] : [
    ...(mail.images ?? []).map(image => image.url),
    ...mail.fields.filter(field => field.kind === 'mail-attachments').flatMap(field =>
      visibleMailAttachments({ [field.name]: field.value }, field.name).flatMap(file => file.previewUrl ? [file.previewUrl] : [])),
  ], [mail]);
  const remoteMailImage = useRemoteMailImages(mail ? remote?.deviceId : undefined, remoteMailImageUrls);
  const changeAction = readGhostCardFormChange(html);
  const formKey = mail ? `mail:change:${mail.key}` : changeAction ?? JSON.stringify(formFields);
  const formRetired = !!mail?.supersededBy || ['sent', 'deleted'].includes(mail?.state ?? '');
  useEffect(() => () => {
    if (sessionId) releaseGhostCardFormDelivery(sessionId, `${callId}:${editorId}`);
  }, [sessionId, callId, editorId, formKey, formRetired]);
  const incoming = Object.fromEntries((formFields ?? []).map(field => [field.name, field.value]));
  const formState = useRef({ key: formKey, values: incoming, base: incoming, busy: false });
  const [formBusy, setFormBusy] = useState(false);
  const formDelivery = useRef(Promise.resolve(true));
  if (formState.current.key !== formKey) {
    formState.current = { key: formKey, values: incoming, base: incoming, busy: false };
  }
  formState.current.values = mergeGhostCardFormValues(formState.current.values, formState.current.base, incoming);
  formState.current.base = incoming;
  if (shouldClearMailPending(mailPendingSendRef.current, mail, html)) {
    const current = mailPendingSendRef.current;
    if (current?.timeoutId != null) window.clearTimeout(current.timeoutId);
    mailPendingSendRef.current = null;
    formState.current.busy = false;
  }
  const activeMailPendingKind = mailPendingSendRef.current?.kind ?? null;
  useLayoutEffect(() => {
    if (mailPendingKind !== activeMailPendingKind) {
      setMailPendingKind(activeMailPendingKind);
      if (activeMailPendingKind === null && !formState.current.busy) setFormBusy(false);
    }
  }, [mailPendingKind, activeMailPendingKind]);
  useEffect(() => {
    onMailPendingChange?.(activeMailPendingKind !== null);
  }, [activeMailPendingKind, onMailPendingChange]);
  useEffect(() => () => {
    onMailPendingChange?.(false);
  }, [onMailPendingChange]);
  useEffect(() => {
    if (!mail?.pendingSend || activeMailPendingKind === 'now') return;
    let animatedFill: HTMLElement | null = null;
    let animation: Animation | undefined;
    const update = () => {
      const doc = iframeRef.current?.contentDocument;
      const status = doc?.querySelector('body > div:last-child > div:last-child > span');
      if (status) status.textContent = mailCardStatus(mail);
      const track = doc?.querySelector('[data-mail-progress]');
      const fill = track?.firstElementChild as HTMLElement | null;
      if (!track || !fill) return;
      const progress = 1 - mailSendRemainingFraction(mail);
      track.closest('button')?.setAttribute('aria-label', `${mail.pendingSend!.sendNowLabel}, ${mailCardStatus(mail)}`);
      fill.style.transform = `scaleX(${progress})`;
      if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
        animation?.cancel();
        animatedFill = null;
      } else if (animatedFill !== fill) {
        animation?.cancel();
        animatedFill = fill;
        animation = fill.animate([{ transform: `scaleX(${progress})` }, { transform: 'scaleX(1)' }],
          { duration: Math.max(0, mail.pendingSend!.deadline - Date.now()), fill: 'forwards' });
      }
    };
    update();
    const timer = window.setInterval(update, 250);
    return () => { window.clearInterval(timer); animation?.cancel(); };
  }, [mail, activeMailPendingKind]);
  useEffect(() => {
    if (!mail) {
      formState.current.busy = false;
      setFormBusy(false);
    }
  }, [html, mail]);
  const applyMailPendingVisual = useCallback((doc: Document | null | undefined) => {
    if (!doc || !mailPendingSendRef.current) return;
    mailVisualDirtyRef.current = true;
    const status = doc.querySelector<HTMLElement>('body > div:last-child > div:last-child > span');
    if (status) status.textContent = tRef.current('chat.ghostCall.mailSending');
    doc.querySelectorAll<HTMLElement>('[data-ghost-action]').forEach((btn) => {
      btn.setAttribute('aria-disabled', 'true');
      btn.style.opacity = '0.5';
      btn.style.pointerEvents = 'none';
    });
  }, []);
  const clearMailPendingSend = useCallback((restoreDoc = false) => {
    const current = mailPendingSendRef.current;
    if (current?.timeoutId != null) window.clearTimeout(current.timeoutId);
    mailPendingSendRef.current = null;
    setMailPendingKind(null);
    formState.current.busy = false;
    setFormBusy(false);
    if (restoreDoc) {
      const doc = iframeRef.current?.contentDocument;
      if (doc?.documentElement && doc.body && doc.head && appliedSrcDocRef.current) {
        updateGhostCardDocument(doc, appliedSrcDocRef.current, { preserveSubmitLock: false });
        mailVisualDirtyRef.current = false;
        syncSettingsButtonRef.current?.(doc);
        attachClickBridgeRef.current?.();
      }
    }
  }, []);
  const [lightbox, setLightbox] = useState<ReturnType<typeof imageSourceSnapshotFields> | null>(null);
  const imageRequestIdRef = useRef(0);
  const [modelView, setModelView] = useState<{ url: string; poster: string } | null>(null);
  const [promptAsk, setPromptAsk] = useState<{
    actionId: string;
    placeholder: string;
    top: number;
    left: number;
  } | null>(null);
  const [promptText, setPromptText] = useState('');
  const [modelAsk, setModelAsk] = useState<{
    actionId: string;
    initial: GhostCardModelSelection | null;
    clearAction?: string;
    clearLabel?: string;
    rect: { top: number; left: number; width: number; height: number };
  } | null>(null);
  const promptSourceElRef = useRef<HTMLElement | null>(null);
  const [sessionLinks, setSessionLinks] = useState<HTMLElement[]>([]);
  const openCardLink = (url: string): void => {
    void window.electronAPI.openExternal(url).then((res) => {
      if (!res.success) toast.error(t('chat.ghostCall.linkOpenFailed'));
    });
  };
  const [imgMenu, setImgMenu] = useState<{ x: number; y: number; src: string } | null>(null);
  const [audioMenu, setAudioMenu] = useState<{ x: number; y: number; url: string } | null>(null);
  const audioMapRef = useRef<Map<string, HTMLAudioElement>>(new Map());
  const audioBindsRef = useRef<Map<string, () => void>>(new Map());
  const audioUnregsRef = useRef<(() => void)[]>([]);
  const [measuredHeight, setMeasuredHeight] = useState<number | null>(null);
  const settledOnceRef = useRef(false);
  const pendingSettleRef = useRef(false);
  const renderedCardHtml = running && animatedHtml ? animatedHtml : html;
  const prSlotKey = useMemo(() => readPrStatusSlotKey(renderedCardHtml), [renderedCardHtml]);
  const { statuses: prStatuses } = usePrStatuses(prSlotKey ? (sessionId ?? '') : '');
  const { eligible: taskArchiveEligible } = useTaskPrArchiveEligibility(prSlotKey ? (sessionId ?? '') : '');
  const prStatusesRef = useRef(prStatuses);
  prStatusesRef.current = prStatuses;
  const [taskAutoArchive, setTaskAutoArchive] = useState(false);
  const [autoArchiveState, setAutoArchiveState] = useState<GhostCardTaskAutoArchiveState>('inactive');
  const autoArchiveStateRef = useRef(autoArchiveState);
  autoArchiveStateRef.current = autoArchiveState;
  const fillPrStatus = useCallback((doc: Document) => {
    doc.querySelectorAll<HTMLElement>('[data-ghost-pr-open-only], [data-ghost-pr-merge-ready], [data-ghost-task-archive], button[data-ghost-copy-link]').forEach((el) => {
      if (el.dataset.xdtSourceStyle === undefined) {
        el.dataset.xdtSourceStyle = el.getAttribute('style') ?? '';
      }
    });
    doc.querySelectorAll<HTMLElement>('button[data-ghost-copy-link]').forEach((el) => {
      if (el.dataset.xdtCopyRevealed === '1' || !isGhostCardCopyLinkAllowed(el.dataset.ghostCopyLink ?? '')) return;
      el.dataset.xdtCopyRevealed = '1';
      el.style.setProperty('display', 'inline-flex', 'important');
    });
    if (!prSlotKey) return;
    setTaskAutoArchive(fillGhostCardPrStatus(doc, (key) => prStatusesRef.current.get(qualifiedCardPrKey(key)!) ?? prStatusesRef.current.get(key), t, taskArchiveEligible));
    fillGhostCardTaskAutoArchiveHint(doc, taskArchiveEligible ? autoArchiveStateRef.current : 'inactive', {
      pending: t('chat.ghostCall.taskAutoArchivePending'),
      cancel: t('chat.ghostCall.taskAutoArchiveCancel'),
      cancelled: t('chat.ghostCall.taskAutoArchiveCancelled'),
    }, () => { if (sessionId) cancelGhostCardTaskAutoArchive(sessionId); });
  }, [prSlotKey, sessionId, t, taskArchiveEligible]);
  useEffect(() => {
    if (!prSlotKey) setTaskAutoArchive(false);
  }, [prSlotKey]);
  const taskAutoArchiveRef = useRef(false);
  const unmergedArchivePr = useRef<string | null>(null);
  useEffect(() => {
    const was = taskAutoArchiveRef.current;
    taskAutoArchiveRef.current = taskAutoArchive;
    if (!sessionId || !prSlotKey) {
      unmergedArchivePr.current = null;
      if (sessionId && was) setGhostCardTaskAutoArchiveArmed(sessionId, callId, false);
      return;
    }
    const key = JSON.stringify([sessionId, callId, prSlotKey]);
    const pr = prStatuses.get(qualifiedCardPrKey(prSlotKey)!) ?? prStatuses.get(prSlotKey);
    if (pr?.ok && (pr.status === 'open' || pr.status === 'draft')) unmergedArchivePr.current = key;
    if (taskAutoArchive === was) return;
    const observedMerge = taskAutoArchive && pr?.ok && pr.status === 'merged' && unmergedArchivePr.current === key;
    if (taskAutoArchive) unmergedArchivePr.current = null;
    setGhostCardTaskAutoArchiveArmed(sessionId, callId, taskAutoArchive, observedMerge === true);
  }, [sessionId, callId, taskAutoArchive, prSlotKey, prStatuses]);
  useEffect(() => {
    if (!sessionId) return;
    const sync = (id: string) => {
      if (id === sessionId) setAutoArchiveState(getGhostCardTaskAutoArchiveState(sessionId));
    };
    sync(sessionId);
    return onGhostCardTaskAutoArchiveChange(sync);
  }, [sessionId]);
  const gallerySrcs = useMemo(
    () => extractGhostCardGallerySrcs(renderedCardHtml),
    [renderedCardHtml],
  );

  const measureHeight = useCallback(() => {
    const doc = iframeRef.current?.contentDocument;
    const body = doc?.body;
    if (!doc || !body) return;
    const rectHeight = body.getBoundingClientRect().height;
    const h = Math.ceil(rectHeight > 0 ? rectHeight : body.scrollHeight);
    if (h <= 0) return;
    const clamped = Math.min(GHOST_CARD_HEIGHT_MAX, Math.max(GHOST_CARD_HEIGHT_MIN, h));
    const imagesPending = Array.from(doc.images).some((img) => !img.complete);
    if (imagesPending) {
      setMeasuredHeight((prev) => (clamped > (prev ?? height) ? clamped : prev));
      return;
    }
    setMeasuredHeight(clamped);
    pendingSettleRef.current = true;
    if (persistHeight && !formFields && Math.abs(clamped - height) > 2) {
      noteCardMeasuredHeight(callId, clamped);
      if (!remoteRef.current) window.electronAPI?.ghosts?.reportCardHeight?.(callId, clamped)?.catch(() => {});
    }
  }, [callId, height, formFields, persistHeight]);

  const bindAudioSlot = useCallback(
    (slot: HTMLElement, url: string) => {
      let audio = audioMapRef.current.get(url);
      if (!audio) {
        audio = new Audio();
        audio.preload = 'metadata';
        audio.src = url;
        audioMapRef.current.set(url, audio);
        audioUnregsRef.current.push(registerMedia(audio));
      }
      const a = audio;
      audioBindsRef.current.get(url)?.();

      const declared = Number(slot.dataset.ghostAudioDuration ?? '');
      const initialDur = Number.isFinite(a.duration) && a.duration > 0
        ? a.duration
        : Number.isFinite(declared) && declared > 0 ? declared : 0;
      slot.innerHTML = buildAudioRowHtml(formatAudioClock(initialDur));
      const btn = slot.querySelector<HTMLButtonElement>('[data-x-play]');
      const curEl = slot.querySelector<HTMLElement>('[data-x-cur]');
      const durEl = slot.querySelector<HTMLElement>('[data-x-dur]');
      const trackEl = slot.querySelector<HTMLElement>('[data-x-track]');
      if (!btn || !curEl || !durEl || !trackEl) return;
      const scrubberRoot = createRoot(trackEl);

      const getDur = (): number =>
        Number.isFinite(a.duration) && a.duration > 0
          ? a.duration
          : Number.isFinite(declared) && declared > 0 ? declared : 0;
      const render = (): void => {
        const d = getDur();
        scrubberRoot.render(<MediaScrubber currentTime={a.currentTime}
          duration={d}
          label={t('chat.media.audioProgress')}
          onSeek={(seconds) => { a.currentTime = seconds; render(); }} />);
        curEl.textContent = formatAudioClock(a.currentTime);
        durEl.textContent = formatAudioClock(d);
        btn.innerHTML = a.paused ? AUDIO_PLAY_SVG : AUDIO_PAUSE_SVG;
        btn.setAttribute(
          'aria-label',
          a.paused ? t('chat.media.audioPlay') : t('chat.media.audioPause'),
        );
      };
      const onEnded = (): void => {
        a.currentTime = 0;
        render();
      };
      const evs = ['timeupdate', 'loadedmetadata', 'play', 'pause'] as const;
      for (const ev of evs) a.addEventListener(ev, render);
      a.addEventListener('ended', onEnded);
      audioBindsRef.current.set(url, () => {
        for (const ev of evs) a.removeEventListener(ev, render);
        a.removeEventListener('ended', onEnded);
        queueMicrotask(() => scrubberRoot.unmount());
      });

      btn.addEventListener('click', () => {
        if (a.paused) void a.play().catch(() => undefined);
        else a.pause();
      });
      slot.addEventListener('contextmenu', (e) => {
        e.preventDefault();
        const f = iframeRef.current?.getBoundingClientRect();
        if (!f) return;
        iframeRef.current?.blur();
        setAudioMenu({ x: f.left + e.clientX, y: f.top + e.clientY, url });
      });
      render();
    },
    [t],
  );

  useEffect(
    () => () => {
      audioBindsRef.current.forEach((unbind) => unbind());
      audioBindsRef.current.clear();
      audioUnregsRef.current.forEach((unreg) => unreg());
      audioUnregsRef.current = [];
      audioMapRef.current.forEach((a) => {
        a.pause();
        a.removeAttribute('src');
        a.load();
      });
      audioMapRef.current.clear();
    },
    [],
  );

  const clearActionLocks = useCallback(() => {
    actionLockTimersRef.current.forEach((timer) => window.clearTimeout(timer));
    actionLockTimersRef.current.clear();
  }, []);
  const lockActionEl = useCallback((el: HTMLElement, untilDelivered = false) => {
    const prevTimer = actionLockTimersRef.current.get(el);
    if (prevTimer !== undefined) {
      window.clearTimeout(prevTimer);
      actionLockTimersRef.current.delete(el);
    }
    el.setAttribute('aria-disabled', 'true');
    el.style.opacity = '0.5';
    el.style.pointerEvents = 'none';
    if (untilDelivered) return;
    const timer = window.setTimeout(() => {
      actionLockTimersRef.current.delete(el);
      el.removeAttribute('aria-disabled');
      el.style.opacity = '';
      el.style.pointerEvents = '';
    }, GHOST_CARD_ACTION_INFLIGHT_MS);
    actionLockTimersRef.current.set(el, timer);
  }, []);

  const attachClickBridge = useCallback(() => {
    const doc = iframeRef.current?.contentDocument;
    if (!doc?.documentElement || !doc.body) return;
    alignFrameWithGate(doc);
    if (iframeRef.current) {
      const liveTargets = Array.from(doc.querySelectorAll<HTMLElement>('[data-ghost-live]'));
      const prevTargets = liveTargetsRef.current;
      const changed =
        liveTargets.length !== prevTargets.length ||
        liveTargets.some((el, i) => el !== prevTargets[i]);
      if (changed) {
        liveDisposeRef.current?.();
        liveTargetsRef.current = liveTargets;
        liveDisposeRef.current = liveTargets.length
          ? startGhostCardLiveIndicators(doc, iframeRef.current)
          : null;
      }
    }
    fillPrStatus(doc);
    fillGhostCardIcons(doc);
    const imgs = doc.querySelectorAll<HTMLImageElement>('img[src^="cindy-media://"]');
    imgs.forEach((img) => {
      if (!img.closest('[data-ghost-action], [data-ghost-link]')) {
        img.style.cursor = 'pointer';
      }
      if (img.dataset.xdtBridged === '1') return;
      img.dataset.xdtBridged = '1';
      if (!img.complete) {
        img.style.opacity = '0';
        if (!window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
          img.style.transition = 'opacity 250ms ease';
        }
        img.decode().catch(() => {}).then(() => {
          img.style.opacity = '1';
        });
      }
      img.addEventListener('click', (e) => {
        if (img.closest('[data-ghost-action], [data-ghost-link]')) return;
        e.stopPropagation();
        iframeRef.current?.blur();
        const modelUrl = img.dataset.ghostModel;
        if (modelUrl) {
          setModelView({ url: modelUrl, poster: img.src });
          return;
        }
        const index = getGhostCardGalleryImages(img.ownerDocument).indexOf(img);
        setLightbox(
          imageSourceSnapshotFields({
            src: img.src,
            requestId: ++imageRequestIdRef.current,
            sessionId,
            galleryId: index < 0 ? undefined : ghostCardGalleryId(callIdRef.current, index),
            enableGallery: true,
          }),
        );
      });
      img.addEventListener('contextmenu', (e) => {
        e.preventDefault();
        const f = iframeRef.current?.getBoundingClientRect();
        if (!f) return;
        iframeRef.current?.blur();
        setImgMenu({ x: f.left + e.clientX, y: f.top + e.clientY, src: img.src });
      });
      img.addEventListener('load', measureHeight);
      img.addEventListener('error', measureHeight);
    });
    const audioSlots = doc.querySelectorAll<HTMLElement>('div[data-ghost-audio]');
    const presentAudioUrls = new Set<string>();
    audioSlots.forEach((slot) => {
      const url = slot.dataset.ghostAudio ?? '';
      if (!url.startsWith('cindy-media://')) return;
      presentAudioUrls.add(url);
      if (slot.dataset.xdtAudioBridged === '1') return;
      slot.dataset.xdtAudioBridged = '1';
      bindAudioSlot(slot, url);
    });
    audioMapRef.current.forEach((a, url) => {
      if (!presentAudioUrls.has(url)) {
        if (!a.paused) a.pause();
        const unbind = audioBindsRef.current.get(url);
        if (unbind) {
          unbind();
          audioBindsRef.current.delete(url);
        }
      }
    });
    const actionEls = doc.querySelectorAll<HTMLElement>('[data-ghost-action]');
    actionEls.forEach((el) => {
      if (allowExternalLinks && ghostCardSessionLinkId(el.dataset.ghostSessionLink ?? '')) return;
      const actionId = el.dataset.ghostAction ?? '';
      if (!actionId) return;
      if (!(el as HTMLButtonElement).disabled) el.style.cursor = 'pointer';
      if (el.dataset.xdtActionBridged === '1') return;
      el.dataset.xdtActionBridged = '1';
      el.addEventListener('click', (e) => {
        e.stopPropagation();
        if (el.getAttribute('aria-disabled') === 'true' || (el as HTMLButtonElement).disabled) return;
        if (allowExternalLinksRef.current && ghostCardSessionLinkId(el.dataset.ghostSessionLink ?? '')) return;
        const activeCallId = callIdRef.current;
        const activeHtml = htmlRef.current;
        if (el.dataset.ghostSubmit === 'true') {
          if (!readGhostCardForm(activeHtml) || formState.current.busy) return;
          formState.current.busy = true;
          setFormBusy(true);
          const activeMail = readMailCard(activeHtml);
          const mailSubmit = !!activeMail;
          const isMailSend = Boolean(activeMail && actionId === `mail:send:${activeMail.key}`);
          let pendingSend: MailPendingSend | null = null;
          if (isMailSend && activeMail) {
            if (mailPendingSendRef.current?.timeoutId != null) {
              window.clearTimeout(mailPendingSendRef.current.timeoutId);
            }
            pendingSend = {
              kind: 'send',
              key: activeMail.key,
              initialHtml: activeHtml,
              fieldsSignature: mailFieldsSignature(activeMail),
              submittedFieldsSignature: mailFieldsSignature(activeMail, formState.current.values),
              delivered: false,
              timeoutId: null,
            };
            mailPendingSendRef.current = pendingSend;
            setMailPendingKind('send');
            applyMailPendingVisual(iframeRef.current?.contentDocument);
          } else {
            lockActionEl(el, mailSubmit);
          }
          const unlock = () => {
            if (pendingSend) {
              if (mailPendingSendRef.current === pendingSend) clearMailPendingSend(true);
              return;
            }
            formState.current.busy = false;
            setFormBusy(false);
            el.removeAttribute('aria-disabled');
            el.style.opacity = '';
            el.style.pointerEvents = '';
          };
          const deliveryKey = `${activeCallId}:${editorId}`;
          const delivery = formDelivery.current;
          void delivery.then(async ok => {
            if (!mailSubmit && !ok) return { ok: false };
            if (sessionId && await pendingGhostCardFormDelivery(sessionId, mailSubmit ? deliveryKey : undefined) === false) return { ok: false };
            const entry = getGhostCardSnapshot().byCallId.get(activeCallId);
            const latest = entry?.status === 'ready' ? readGhostCardForm(entry.html) : null;
            const values = latest && entry?.status === 'ready' && readGhostCardFormChange(entry.html) === formState.current.key
              ? mergeGhostCardFormValues(formState.current.values, formState.current.base, Object.fromEntries(latest.map(f => [f.name, f.value])))
              : formState.current.values;
            const result = await dispatchGhostCardAction(activeCallId, actionId, { formValues: values });
            if (mailSubmit && result.ok && !ok && formDelivery.current === delivery) {
              formDelivery.current = Promise.resolve(true);
              if (sessionId) releaseGhostCardFormDelivery(sessionId, deliveryKey);
            }
            return result;
          }).then(result => {
            if (mailSubmit && !result.ok) toast.error(t('chat.ghostCall.formSyncFailed'));
            if (pendingSend) {
              if (!result.ok) {
                unlock();
              } else if (mailPendingSendRef.current === pendingSend) {
                pendingSend.delivered = true;
                if (shouldClearMailPending(pendingSend, readMailCard(htmlRef.current), htmlRef.current)) {
                  clearMailPendingSend(true);
                } else {
                  pendingSend.timeoutId = window.setTimeout(() => {
                    if (mailPendingSendRef.current === pendingSend) clearMailPendingSend(true);
                  }, GHOST_CARD_ACTION_INFLIGHT_MS);
                }
              }
              return;
            }
            if (mailSubmit || !result.ok) unlock();
          }).catch(() => {
            if (mailSubmit) toast.error(t('chat.ghostCall.formSyncFailed'));
            unlock();
          });
          return;
        }
        if (el.dataset.ghostModelSelect !== undefined) {
          const anchor = anchorRef.current;
          const iframeEl = iframeRef.current;
          if (!anchor || !iframeEl) return;
          iframeEl.blur();
          const o = anchor.getBoundingClientRect();
          const f = iframeEl.getBoundingClientRect();
          const r = el.getBoundingClientRect();
          let initial: GhostCardModelSelection | null = null;
          try {
            const value: unknown = JSON.parse(el.dataset.ghostModelSelect || 'null');
            if (isGhostCardModelSelection(value)) initial = value;
          } catch { }
          const clearAction = el.dataset.ghostModelClearAction || undefined;
          const clearLabel = el.dataset.ghostModelClearLabel || undefined;
          setModelAsk({
            actionId,
            initial,
            ...(clearAction && clearLabel ? { clearAction, clearLabel } : {}),
            rect: { top: f.top - o.top + r.top, left: f.left - o.left + r.left, width: r.width, height: r.height },
          });
          return;
        }
        if (el.dataset.ghostPrompt !== undefined) {
          const anchor = anchorRef.current;
          const iframeEl = iframeRef.current;
          if (!anchor || !iframeEl) return;
          iframeEl.blur();
          const o = anchor.getBoundingClientRect();
          const f = iframeEl.getBoundingClientRect();
          const r = el.getBoundingClientRect();
          promptSourceElRef.current = el;
          setPromptText('');
          setPromptAsk({
            actionId,
            placeholder: el.dataset.ghostPrompt || '',
            top: f.top - o.top + r.bottom + 6,
            left: Math.max(0, Math.min(f.left - o.left + r.left, Math.max(0, o.width - 292))),
          });
          return;
        }
        const activeMailNow = readMailCard(activeHtml);
        if (activeMailNow && actionId === `mail:now:${activeMailNow.key}`) {
          if (mailPendingSendRef.current) return;
          const pendingNow: MailPendingSend = {
            kind: 'now',
            key: activeMailNow.key,
            fieldsSignature: mailFieldsSignature(activeMailNow),
            submittedFieldsSignature: mailFieldsSignature(activeMailNow),
            delivered: false,
            timeoutId: null,
          };
          mailPendingSendRef.current = pendingNow;
          setMailPendingKind('now');
          applyMailPendingVisual(iframeRef.current?.contentDocument);
          void dispatchGhostCardAction(activeCallId, actionId).then((result) => {
            if (!result.ok) {
              toast.error(t('chat.ghostCall.formSyncFailed'));
              if (mailPendingSendRef.current === pendingNow) clearMailPendingSend(true);
              return;
            }
            if (mailPendingSendRef.current === pendingNow) {
              pendingNow.delivered = true;
              if (shouldClearMailPending(pendingNow, readMailCard(htmlRef.current), htmlRef.current)) {
                clearMailPendingSend(true);
              } else {
                pendingNow.timeoutId = window.setTimeout(() => {
                  if (mailPendingSendRef.current === pendingNow) clearMailPendingSend(true);
                }, GHOST_CARD_ACTION_INFLIGHT_MS);
              }
            }
          }).catch(() => {
            toast.error(t('chat.ghostCall.formSyncFailed'));
            if (mailPendingSendRef.current === pendingNow) clearMailPendingSend(true);
          });
          return;
        }
        lockActionEl(el);
        void dispatchGhostCardAction(activeCallId, actionId);
      });
    });
    doc.querySelectorAll<HTMLElement>('button[data-ghost-task-archive]').forEach((el) => {
      el.style.cursor = 'pointer';
      if (el.dataset.xdtArchiveBridged === '1') return;
      el.dataset.xdtArchiveBridged = '1';
      el.addEventListener('click', (e) => {
        e.stopPropagation();
        if (!sessionId || el.style.display === 'none') return;
        iframeRef.current?.blur();
        requestGhostCardTaskArchive(sessionId);
      });
    });
    doc.querySelectorAll<HTMLElement>('button[data-ghost-copy-link]').forEach((el) => {
      const url = el.dataset.ghostCopyLink ?? '';
      if (!isGhostCardCopyLinkAllowed(url)) return;
      el.setAttribute('aria-label', t('sharing.copyLink'));
      el.title = t('sharing.copyLink');
      el.style.cursor = 'pointer';
      if (el.dataset.xdtCopyBridged === '1') return;
      el.dataset.xdtCopyBridged = '1';
      el.addEventListener('click', (e) => {
        e.stopPropagation();
        void navigator.clipboard.writeText(url).then(
          () => toast.success(t('ccAgent.sidebar.deepLink.copied')),
          () => toast.error(t('ccAgent.sidebar.deepLink.copyFailed')),
        );
      });
    });
    const taskLinks: HTMLElement[] = [];
    if (allowExternalLinks) doc.querySelectorAll<HTMLElement>('[data-ghost-link], [data-ghost-session-link]').forEach((el) => {
      if (ghostCardSessionLinkId(el.dataset.ghostSessionLink ?? '') ||
          (ghostCardSessionLinkId(el.dataset.ghostLink ?? '') && !el.dataset.ghostAction)) {
        el.style.cursor = 'pointer';
        el.setAttribute('tabindex', '0');
        el.setAttribute('role', 'link');
        taskLinks.push(el);
        return;
      }
      if (el.dataset.ghostAction) return;
      const url = el.dataset.ghostLink ?? '';
      if (!isGhostCardLinkAllowed(url)) return;
      el.style.cursor = 'pointer';
      if (!el.getAttribute('tabindex')) el.setAttribute('tabindex', '0');
      el.setAttribute('role', 'link');
      if (el.dataset.xdtLinkBridged === '1') return;
      el.dataset.xdtLinkBridged = '1';
      const activateLink = (): void => {
        iframeRef.current?.blur();
        openCardLink(url);
      };
      el.addEventListener('click', (e) => {
        e.stopPropagation();
        activateLink();
      });
      el.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          e.stopPropagation();
          activateLink();
        }
      });
    });
    setSessionLinks(previous => previous.length === taskLinks.length && previous.every((el, i) => el === taskLinks[i]) ? previous : taskLinks);
    measureHeight();
  }, [measureHeight, callId, lockActionEl, bindAudioSlot, allowExternalLinks, html, sessionId, fillPrStatus, t, applyMailPendingVisual, clearMailPendingSend]);
  attachClickBridgeRef.current = attachClickBridge;

  const cardSrcDoc = buildCardSrcDoc(renderedCardHtml, themeVars);
  const initialDocumentRef = useRef(cardSrcDoc);
  const appliedSrcDocRef = useRef<string | null>(null);
  const syncSettingsButton = useCallback((doc: Document) => {
    if (!settingsButtonRef) return;
    const button = doc.querySelector<HTMLButtonElement>('button[data-ghost-action="prui:settings"]') ?? null;
    settingsButtonRef.current = button;
    if (button && !doc.head.querySelector('style[data-xdt-host-style="hide-settings"]')) {
      const style = doc.createElement('style');
      style.dataset.xdtHostStyle = 'hide-settings';
      style.textContent = 'button[data-ghost-action="prui:settings"]{display:none!important}';
      doc.head.appendChild(style);
    }
  }, [settingsButtonRef]);
  syncSettingsButtonRef.current = syncSettingsButton;
  const syncCardDocument = useCallback((fromLoad: boolean) => {
    const doc = iframeRef.current?.contentDocument;
    if (!doc?.documentElement || !doc.body || !doc.head) return;
    const isBuiltDoc = Boolean(doc.head.querySelector('meta[http-equiv="Content-Security-Policy"]'));
    const alreadyLoaded = doc.documentElement.dataset.xdtDocLoaded === '1';
    const preserveMailLock = Boolean(mail && (mailPendingSendRef.current || formState.current.busy));
    if (fromLoad) {
      doc.documentElement.dataset.xdtDocLoaded = '1';
      if (isBuiltDoc && (mail || (!alreadyLoaded && cardSrcDoc !== initialDocumentRef.current))) {
        if (!mail) clearActionLocks();
        updateGhostCardDocument(doc, cardSrcDoc, { preserveSubmitLock: preserveMailLock });
        if (!mailPendingSendRef.current) mailVisualDirtyRef.current = false;
      }
      appliedSrcDocRef.current = cardSrcDoc;
    } else if (
      isBuiltDoc &&
      (alreadyLoaded || mail) &&
      (appliedSrcDocRef.current !== cardSrcDoc || (mailVisualDirtyRef.current && !mailPendingSendRef.current))
    ) {
      if (!mail) clearActionLocks();
      updateGhostCardDocument(doc, cardSrcDoc, { preserveSubmitLock: preserveMailLock });
      if (!mailPendingSendRef.current) mailVisualDirtyRef.current = false;
      appliedSrcDocRef.current = cardSrcDoc;
    }
    syncSettingsButton(doc);
    attachClickBridge();
    applyMailPendingVisual(doc);
  }, [mail, cardSrcDoc, clearActionLocks, syncSettingsButton, attachClickBridge, applyMailPendingVisual]);
  useLayoutEffect(() => {
    syncCardDocument(false);
  }, [syncCardDocument]);

  useEffect(() => {
    attachClickBridge();
  }, [html, animatedHtml, running, themeVars, attachClickBridge]);

  useEffect(() => {
    const doc = iframeRef.current?.contentDocument;
    if (!doc?.body || !prSlotKey) return;
    fillPrStatus(doc);
    measureHeight();
  }, [prStatuses, prSlotKey, fillPrStatus, measureHeight, autoArchiveState]);

  useEffect(() => {
    if (pendingSettleRef.current) {
      pendingSettleRef.current = false;
      settledOnceRef.current = true;
    }
  }, [measuredHeight]);

  useEffect(() => {
    setPromptAsk(null);
    setImgMenu(null);
    setAudioMenu(null);
    setModelAsk(null);
  }, [html]);

  const copyMenuImage = async (): Promise<void> => {
    const src = imgMenu?.src;
    setImgMenu(null);
    if (!src) return;
    const res = await window.electronAPI.copyMediaToClipboard({ url: src });
    if (res.success) toast.success(t('chat.media.imageCopied'));
    else toast.error(res.error ?? t('chat.media.copyFailed'));
  };
  const revealMenuImage = async (): Promise<void> => {
    const src = imgMenu?.src;
    setImgMenu(null);
    if (!src) return;
    const res = await window.electronAPI.showItemInFolder({ url: src });
    if (!res.success) toast.error(res.error ?? t('chat.media.openFolderFailed'));
  };

  const submitPrompt = (overrideText?: string): void => {
    const text = (overrideText ?? promptText).trim();
    if (!text || !promptAsk) return;
    const el = promptSourceElRef.current;
    if (el) lockActionEl(el);
    void dispatchGhostCardAction(callId, promptAsk.actionId, { prompt: text });
    setPromptAsk(null);
    setPromptText('');
  };

  return (
    <div ref={anchorRef} className={formFields && !mailPanel ? 'relative rounded-xl border border-border bg-[var(--surface-elevated)]' : 'relative'}>
      {formFields ? <GhostCardForm key={formKey} fields={formFields} disabled={formBusy || activeMailPendingKind !== null || ['sent', 'sending', 'unconfirmed', 'deleting', 'deleted'].includes(mail?.state ?? '')}
        expanded={mailPanel}
        onEnlarge={mail && sessionId && !mailPanel ? () => { void openMailCard(sessionId, callId).catch(() => toast.error(t('chat.ghostCall.formSyncFailed'))); } : undefined}
        readOnly={['sent', 'deleted'].includes(readMailCard(html)?.state ?? '')}
        images={readMailCard(html)?.images}
        mediaUrl={remoteMailImage ?? undefined}
        onAttach={readMailCard(html) && (!remote || remote.mailUpload) ? inline => {
          const mail = readMailCard(html)!;
          const remoteSource = remoteRef.current;
          if (remoteSource && inline) return;
          setFormBusy(true);
          const delivery = formDelivery.current.then(async () => {
            if (!remoteSource) return dispatchGhostCardAction(callId,
              `mail:${inline ? 'image' : 'attach'}:${mail.key}`, { formValues: formState.current.values }).then(r => r.ok);
            const picked = await window.electronAPI.ghosts.uploadRemoteMailAttachment(remoteSource.deviceId);
            if (!picked.ok) return false;
            if (!picked.attachment) return true;
            return dispatchGhostCardAction(callId, `mail:attach:${mail.key}`,
              { formValues: formState.current.values, mailAttachment: picked.attachment }).then(r => r.ok);
          });
          formDelivery.current = delivery;
          if (sessionId) trackGhostCardFormDelivery(sessionId, `${callId}:${editorId}`, delivery);
          void delivery.then(ok => { if (!ok) toast.error(t('chat.ghostCall.attachmentNotAdded')); }).finally(() => setFormBusy(false));
        } : undefined}
        onChange={values => {
          formState.current.values = values;
          if (changeAction) {
            const delivery = formDelivery.current.then(() => dispatchGhostCardAction(callId, changeAction, { formValues: values, formChange: true })
              .then(result => result.ok));
            formDelivery.current = delivery;
            if (sessionId) trackGhostCardFormDelivery(sessionId, `${callId}:${editorId}`, delivery);
            void delivery.then(ok => { if (!ok) toast.error(t('chat.ghostCall.formSyncFailed')); });
          }
        }} /> : null}
      <div className={formFields ? 'relative overflow-hidden rounded-b-xl border-t border-border' : 'relative overflow-hidden rounded-xl'}>
        <iframe
          ref={iframeRef}
          sandbox="allow-same-origin"
          srcDoc={initialDocumentRef.current}
          onLoad={() => {
            syncCardDocument(true);
            const doc = iframeRef.current?.contentDocument;
            if (onEscapeRef.current && doc?.documentElement && doc.documentElement.dataset.xdtEscapeBridged !== '1') {
              doc.documentElement.dataset.xdtEscapeBridged = '1';
              doc.addEventListener('keydown', (event) => {
                if (event.key === 'Escape') { event.preventDefault(); onEscapeRef.current?.(); }
              });
            }
          }}
          title={ariaTitle}
          className="block w-full border-0"
          style={{
            height: measuredHeight ?? height,
            border: 'none',
            outline: 'none',
            boxShadow: 'none',
            transition: settledOnceRef.current ? 'height 200ms ease' : 'none',
          }}
        />
        {(running || activeMailPendingKind !== null) && !animatedHtml ? (
          <div aria-hidden className="pointer-events-none absolute inset-0 overflow-hidden">
            <div
              className="ghost-card-sweep absolute inset-y-0 left-0 w-2/5"
              style={{
                background:
                  'linear-gradient(100deg, rgba(127,127,127,0) 0%, rgba(160,160,160,0.16) 50%, rgba(127,127,127,0) 100%)',
              }}
            />
          </div>
        ) : null}
      </div>
      {sessionLinks.map((element, index) => <GhostCardSessionLink key={index} element={element} />)}
      {gallerySrcs.map((src, imageIndex) => (
        <span
          key={ghostCardGalleryId(callId, imageIndex)}
          hidden
          aria-hidden
          data-gallery-src={src}
        />
      ))}

      {promptAsk ? (
        <GhostCardPromptPanel
          top={promptAsk.top}
          left={promptAsk.left}
          placeholder={promptAsk.placeholder}
          text={promptText}
          onTextChange={setPromptText}
          onSubmit={submitPrompt}
          onCancel={() => setPromptAsk(null)}
        />
      ) : null}
      {remotePrompt?.kind === 'model' ? (
        <RemoteCardModelRequest key={remotePrompt.request.requestId} prompt={remotePrompt} />
      ) : null}
      {modelAsk ? (
        <GhostCardModelSelect
          rect={modelAsk.rect}
          deviceId={remote?.deviceId}
          initial={modelAsk.initial}
          clearOption={modelAsk.clearAction && modelAsk.clearLabel ? {
            label: modelAsk.clearLabel,
            selected: modelAsk.initial === null,
            onSelect: () => {
              void dispatchGhostCardAction(callId, modelAsk.clearAction!)
                .then((r) => { if (!r.ok) toast.error(t('chat.ghostCall.modelSelectFailed')); });
            },
          } : undefined}
          onSelect={(route) => {
            void dispatchGhostCardAction(callId, modelAsk.actionId, { modelSelection: route })
              .then((r) => { if (!r.ok) toast.error(t('chat.ghostCall.modelSelectFailed')); });
          }}
          onClose={() => setModelAsk(null)}
        />
      ) : null}

      {imgMenu ? (
        <DropdownMenu open onOpenChange={(open) => { if (!open) setImgMenu(null); }}>
          <DropdownMenuFixedAnchor x={imgMenu.x} y={imgMenu.y} />
          <DropdownMenuContent align="start" sideOffset={2}>
            <DownloadImageMenuItem src={imgMenu.src} />
            <DropdownMenuItem onClick={() => void copyMenuImage()}>
              <Copy className="mr-2 h-4 w-4" />
              {t('chat.media.copyImage')}
            </DropdownMenuItem>
            <DropdownMenuItem onClick={() => void revealMenuImage()}>
              <FolderOpen className="mr-2 h-4 w-4" />
              {t('chat.media.revealImage')}
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      ) : null}

      {audioMenu ? (
        <DropdownMenu open onOpenChange={(open) => { if (!open) setAudioMenu(null); }}>
          <DropdownMenuFixedAnchor x={audioMenu.x} y={audioMenu.y} />
          <DropdownMenuContent align="start" sideOffset={2}>
            <DropdownMenuItem
              onClick={() => {
                const url = audioMenu.url;
                setAudioMenu(null);
                void window.electronAPI.showItemInFolder({ url }).then((res) => {
                  if (!res.success) toast.error(res.error ?? t('chat.media.openFolderFailed'));
                });
              }}
            >
              <FolderOpen className="mr-2 h-4 w-4" />
              {t('chat.media.revealAudio')}
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      ) : null}

      {lightbox ? (
        <ImageLightbox
          {...imageSourceSnapshotFields(lightbox)}
          galleryId={lightbox.galleryId}
          enableGallery={lightbox.enableGallery}
          onClose={() => setLightbox(null)}
          onSourceChangeCancelled={(displayed) =>
            setLightbox((current) =>
              current ? imageSourceSnapshotFields(displayed) : current,
            )
          }
        />
      ) : null}
      {modelView ? (
        <ModelLightbox
          source={{ kind: 'blob', url: modelView.url, poster: modelView.poster }}
          onClose={() => setModelView(null)}
        />
      ) : null}
    </div>
  );
}

export const GhostToolCard = memo(function GhostToolCard({
  callId,
  ghostId,
  toolName,
  toolInput,
  html,
  animatedHtml,
  height,
  running,
  sessionId,
}: {
  callId: string;
  ghostId: string;
  toolName: string;
  toolInput: unknown;
  html: string;
  animatedHtml?: string;
  height: number;
  running: boolean;
  sessionId?: string;
}): ReactNode {
  const { t, i18n } = useTranslation();
  const { name, icon, externalLinks } = useGhostCardOwner(callId, ghostId, i18n.language);
  const themeVars = useGhostCardThemeVars();
  const [paramsExpanded, setParamsExpanded] = useState(false);
  const paramsJson = useMemo(() => {
    try {
      return JSON.stringify(toolInput ?? {}, null, 2);
    } catch {
      return String(toolInput);
    }
  }, [toolInput]);

  const cardSnapshot = useSyncExternalStore(subscribeGhostCards, getGhostCardSnapshot);
  const spawnCards = useMemo(
    () => listSpawnCards(callId),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [callId, cardSnapshot.version],
  );
  const [mailPending, setMailPending] = useState(false);
  const ownEntry = cardSnapshot.byCallId.get(callId);
  const ownWorking = ownEntry?.status === 'ready' && ownEntry.state === 'working';
  const effectiveRunning = running || ownWorking || mailPending;

  const mail = readMailCard(html);
  const legacyMail = isLegacyMailCard(html);
  const history = legacyMail;
  const historyFields = mail?.fields ?? readGhostCardForm(html);
  const ariaTitle = t('chat.ghostCall.cardAria', { name, tool: toolName });

  if (readGhostCardSupersededBy(html)) return null;

  return (
    <div
      className="flex min-w-0 flex-col"
      style={{
        maxWidth: mail || legacyMail
          ? 'min(100%, max(480px, 75%))'
          : isFullWidthGhostCardHtml(html) ? '100%' : CARD_MAX_WIDTH,
      }}
      aria-label={ariaTitle}
      data-mail-call-id={mail ? callId : undefined}
    >
      <button
        type="button"
        className="mb-2 flex max-w-full cursor-pointer items-center gap-1.5 self-start rounded-full border px-2 py-0.5 text-left"
        style={{ backgroundColor: 'var(--surface-chip)', borderColor: 'var(--border-default)' }}
        onClick={(e) => {
          e.currentTarget.dispatchEvent(new CustomEvent(CARD_EXPAND_TOGGLE_EVENT, { bubbles: true }));
          setParamsExpanded((v) => !v);
        }}
        aria-expanded={paramsExpanded}
        aria-label={t('chat.ghostCall.cardParams')}
      >
        <span className="flex h-[14px] w-[14px] shrink-0 items-center justify-center overflow-hidden rounded-full">
          {icon ? (
            <img src={icon} alt="" className="h-full w-full object-cover" />
          ) : (
            <Ghost size={11} style={{ color: 'var(--text-secondary)' }} />
          )}
        </span>
        <span className="min-w-0 truncate text-11 font-medium" style={{ color: 'var(--text-secondary)' }}>
          {name}
        </span>
        <span className="flex h-3.5 w-3.5 items-center justify-center">
          {effectiveRunning ? (
            <span
              className="inline-flex animate-spin motion-reduce:animate-none"
              title={t('chat.ghostCall.cardRunning')}
            >
              <Loader2 size={11} style={{ color: 'var(--text-tertiary)' }} />
            </span>
          ) : (
            <Check size={11} style={{ color: 'var(--text-tertiary)' }} aria-label={t('chat.ghostCall.cardDone')} />
          )}
        </span>
        <ChevronDown
          size={11}
          style={{
            color: 'var(--text-tertiary)',
            transform: paramsExpanded ? 'rotate(180deg)' : 'none',
            transition: 'transform 150ms ease',
          }}
        />
      </button>

      {paramsExpanded ? (
        <div
          className="mb-1 rounded-[8px] border px-3 py-2"
          style={{ backgroundColor: 'var(--surface)', borderColor: 'var(--border-default)' }}
        >
          {toolName ? (
            <div
              // design: intrinsic-geometry — 行内代码，与 Markdown 行内代码同为 6px（DESIGN.md §5 内容排版）
              className="mb-1 inline-block rounded-[6px] px-1.5 py-px font-mono text-10"
              style={{ backgroundColor: 'var(--surface-chip)', color: 'var(--text-secondary)' }}
            >
              {toolName}
            </div>
          ) : null}
          <div
            className="mb-1 text-10 font-medium tracking-[0.5px]"
            style={{ color: 'var(--text-tertiary)' }}
          >
            {t('chat.ghostCall.cardParams')}
          </div>
          <pre
            className="max-h-48 overflow-auto whitespace-pre-wrap break-all font-mono text-11 leading-relaxed"
            style={{ color: 'var(--text-secondary)' }}
          >
            {paramsJson}
          </pre>
        </div>
      ) : null}

      {mail?.state === 'deleted' ? (
        <div role="status" className="flex min-w-0 items-center gap-2 rounded-xl border border-border bg-[var(--surface-elevated)] px-3 py-2 text-sm text-muted-foreground">
          <span className="shrink-0">{mailCardStatus(mail)}</span>
          {mail.fields.find(f => f.name === 'subject')?.value && <span className="truncate" title={mail.fields.find(f => f.name === 'subject')?.value}>
            · {mail.fields.find(f => f.name === 'subject')?.value}
          </span>}
        </div>
      ) : history ? (
        <GhostMailHistory fields={historyFields ?? []} legacy={legacyMail} />
      ) : <GhostCardCanvas
        callId={callId}
        html={html}
        animatedHtml={animatedHtml}
        height={height}
        running={effectiveRunning}
        themeVars={themeVars}
        ariaTitle={ariaTitle}
        sessionId={sessionId}
        allowExternalLinks={externalLinks}
        onMailPendingChange={setMailPending}
      />}

      {spawnCards.map((s) => {
        const spawnRunning = s.entry.state === 'working';
        return (
          <div key={s.callId} className="mt-2.5 flex flex-col">
            <div
              className="mb-2 flex max-w-full items-center gap-1.5 self-start rounded-full border px-2 py-0.5"
              style={{ backgroundColor: 'var(--surface-chip)', borderColor: 'var(--border-default)' }}
            >
              <span className="flex h-[14px] w-[14px] shrink-0 items-center justify-center overflow-hidden rounded-full">
                {icon ? (
                  <img src={icon} alt="" className="h-full w-full object-cover" />
                ) : (
                  <Ghost size={11} style={{ color: 'var(--text-secondary)' }} />
                )}
              </span>
              <span className="min-w-0 truncate text-11 font-medium" style={{ color: 'var(--text-secondary)' }}>
                {name}
              </span>
              <span className="flex h-3.5 w-3.5 items-center justify-center">
                {spawnRunning ? (
                  <span
                    className="inline-flex animate-spin motion-reduce:animate-none"
                    title={t('chat.ghostCall.cardRunning')}
                  >
                    <Loader2 size={11} style={{ color: 'var(--text-tertiary)' }} />
                  </span>
                ) : (
                  <Check size={11} style={{ color: 'var(--text-tertiary)' }} aria-label={t('chat.ghostCall.cardDone')} />
                )}
              </span>
            </div>
            <GhostCardCanvas
              callId={s.callId}
              html={s.entry.html}
              animatedHtml={s.entry.animatedHtml}
              height={s.entry.height}
              running={spawnRunning}
              themeVars={themeVars}
              ariaTitle={ariaTitle}
              sessionId={sessionId}
              allowExternalLinks={externalLinks}
            />
          </div>
        );
      })}
    </div>
  );
});

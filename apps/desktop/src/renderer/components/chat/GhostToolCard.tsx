import { qualifiedCardPrKey } from '@cindy/maker-shared';
import { DownloadImageMenuItem } from '@/components/chat/DownloadImageMenuItem';
import { GhostCardSessionLink } from './GhostCardSessionLink';
import { ghostCardSessionLinkId } from '@cindy/maker-shared/ghost-card-form';
import { createRoot } from 'react-dom/client';
import { MediaScrubber } from '@/components/ui/media-scrubber';
import { GhostMailHistory } from './GhostMailHistory';
import { GhostCardForm } from './GhostCardForm';
import { readGhostCardForm, readGhostCardSupersededBy, readMailCard, mailCardStatus, mailSendRemainingFraction, isLegacyMailCard, readGhostCardFormChange, mergeGhostCardFormValues, trackGhostCardFormDelivery, releaseGhostCardFormDelivery, pendingGhostCardFormDelivery, visibleMailAttachments } from '@cindy/maker-shared/ghost-card-form';
import {
  GHOST_CARD_PENDING_LABEL_ATTR,
  ghostCardPendingNotice,
  normalizeGhostCardPendingLabel,
  resolveGhostCardBusy,
  shouldReleaseGhostCardLocalClick,
  GHOST_CARD_PENDING_LEGACY_MS,
  type GhostCardBusyState,
  type GhostCardLocalClick,
} from '@cindy/maker-shared/ghost-card-action';
import { openMailCard } from '@/features/right-sidebar/lib/mailPreview';
import sliderCss from '@/components/ui/slider.css?inline';

import { memo, useCallback, useEffect, useLayoutEffect, useId, useMemo, useRef, useState, useSyncExternalStore, type ReactNode, type RefObject } from 'react';
import { useTranslation } from 'react-i18next';
import { Check, ChevronDown, Copy, FolderOpen, Ghost, Loader2 } from 'lucide-react';

import { ImageLightbox } from './ImageLightbox';
import { mailCardFooterHtml, updateGhostCardDocument } from './mailCardFooter';
import { ModelLightbox } from './ModelLightbox';
import { GhostCardPromptPanel } from './GhostCardHostPrompts';
import { GhostCardModelSelect } from './GhostCardModelSelect';
import { toast } from '@/lib/toast';
import { registerMedia } from '@/lib/mediaPlaybackBus';
import { isWindowShown, subscribeWindowShown } from '@/hooks/useWindowVisible';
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
  getGhostCardPending,
  getGhostCardReportSeq,
  getGhostCardSnapshot,
  listSpawnCards,
  noteCardMeasuredHeight,
  retainRemoteCardSession,
  subscribeGhostCards,
  type GhostRemoteCardSource,
} from '@/cindy-brain/ghostCardStore';
import { dispatchGhostCardAction } from '@/cindy-brain/ghostCardActions';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent, isDataOwnerIdCurrent, subscribeDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { applyGhostCardBusyVisual, clearGhostCardBusyMarks } from '@/cindy-brain/ghostCardBusy';
import { useRemoteCardIdentity } from '@/cindy-brain/useRemoteCardIdentity';
import { useRemoteMailImages } from '@/cindy-brain/useRemoteMailImages';
import { retryRemoteCardImage } from '@/cindy-brain/remoteCardMedia';
import { isRemoteMediaUrl, stripRemoteMediaPreview } from '@/../shared/remoteMediaUrl';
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
    '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; img-src cindy-media: cindy-remote-media:; style-src \'unsafe-inline\'">',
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

let accountId = getDataOwnerGeneration().dataOwnerId;
let accountStay = 0;
subscribeDataOwnerGeneration(() => {
  const next = getDataOwnerGeneration().dataOwnerId;
  if (next !== accountId) accountStay++;
  accountId = next;
});
interface FormOwner { generation: ReturnType<typeof getDataOwnerGeneration>; stay: number }
const captureFormOwner = (): FormOwner => ({ generation: getDataOwnerGeneration(), stay: accountStay });
const isFormOwnerCurrent = (owner: FormOwner) => isDataOwnerGenerationCurrent(owner.generation);
const isFormAccountPresent = (owner: FormOwner) => isFormOwnerCurrent(owner) || owner.stay === accountStay;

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
  const hostPending = useSyncExternalStore(subscribeGhostCards, () => getGhostCardPending(callId));
  const hostPendingRef = useRef(hostPending);
  hostPendingRef.current = hostPending;
  const reportSeq = useSyncExternalStore(subscribeGhostCards, () => getGhostCardReportSeq(callId));
  const reportSeqRef = useRef(reportSeq);
  reportSeqRef.current = reportSeq;
  const [localClick, setLocalClick] = useState<GhostCardLocalClick | null>(null);
  const inFlightClickRef = useRef<GhostCardLocalClick | null>(null);
  const busy = resolveGhostCardBusy(localClick, hostPending);
  const busyRef = useRef<GhostCardBusyState | null>(busy);
  busyRef.current = busy;
  const busyKey = busy ? `${busy.actionId}\n${busy.label ?? ''}` : '';
  const appliedBusyActionRef = useRef<string | null>(null);
  const pendingNotice = busy ? null : ghostCardPendingNotice(hostPending);
  const syncSettingsButtonRef = useRef<((doc: Document) => void) | null>(null);
  const attachClickBridgeRef = useRef<(() => void) | null>(null);
  useEffect(() => () => {
    liveDisposeRef.current?.();
    liveTargetsRef.current = [];
  }, []);
  useEffect(() => {
    if (!localClick) return;
    const inFlight = inFlightClickRef.current === localClick;
    const release = () => {
      if (shouldReleaseGhostCardLocalClick(localClick, {
        revision: htmlRef.current, host: hostPendingRef.current, reportedSeq: reportSeqRef.current,
        now: inFlight ? localClick.startedAt : Date.now(),
      }))
        setLocalClick(current => current === localClick ? null : current);
    };
    release();
    if (inFlight) return;
    const timer = window.setTimeout(release, Math.max(0, localClick.startedAt + GHOST_CARD_PENDING_LEGACY_MS - Date.now()));
    return () => window.clearTimeout(timer);
  }, [localClick, html, hostPending, reportSeq]);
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
  const [formInvalid, setFormInvalid] = useState(false);
  const formInvalidRef = useRef(false);
  const applyFormInvalidVisual = useCallback((doc: Document | null | undefined, invalid: boolean) => {
    if (!doc?.body) return;
    for (const el of doc.querySelectorAll<HTMLElement>('[data-ghost-submit="true"]')) {
      const button = el as HTMLButtonElement;
      if (invalid) {
        if (!button.disabled || el.dataset.xdtFormInvalidDisabled === '1') {
          el.dataset.xdtFormInvalidDisabled = '1';
          if ('disabled' in el) button.disabled = true;
          el.setAttribute('aria-disabled', 'true');
          el.style.opacity = '0.5';
          el.style.cursor = 'not-allowed';
        }
      } else if (el.dataset.xdtFormInvalidDisabled === '1') {
        delete el.dataset.xdtFormInvalidDisabled;
        if ('disabled' in el) button.disabled = false;
        if (!busyRef.current) {
          el.removeAttribute('aria-disabled');
          el.style.opacity = '';
          el.style.cursor = 'pointer';
        }
      }
    }
  }, []);
  const handleFormValidationChange = useCallback((invalid: boolean) => {
    formInvalidRef.current = invalid;
    setFormInvalid(invalid);
    if (!busyRef.current) applyFormInvalidVisual(iframeRef.current?.contentDocument, invalid);
  }, [applyFormInvalidVisual]);
  useEffect(() => {
    formInvalidRef.current = false;
    setFormInvalid(false);
    if (!busyRef.current) applyFormInvalidVisual(iframeRef.current?.contentDocument, false);
  }, [formKey, applyFormInvalidVisual]);
  const formDelivery = useRef(Promise.resolve(true));
  const formDeliveryOwner = useRef(getDataOwnerGeneration());
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);
  const canReportForm = (owner: FormOwner) => isFormOwnerCurrent(owner) || (mountedRef.current && isFormAccountPresent(owner));
  const trackFormDelivery = (delivery: Promise<boolean>, owner: FormOwner) => {
    formDelivery.current = delivery;
    formDeliveryOwner.current = owner.generation;
    if (sessionId) trackGhostCardFormDelivery(sessionId, `${callId}:${editorId}`, delivery, () => !isFormAccountPresent(owner));
  };
  if (formState.current.key !== formKey) {
    formState.current = { key: formKey, values: incoming, base: incoming, busy: false };
  }
  formState.current.values = mergeGhostCardFormValues(formState.current.values, formState.current.base, incoming);
  formState.current.base = incoming;
  const syncPendingSendCountdownRef = useRef<(() => void) | null>(null);
  const activeMailCountdownRef = useRef({ mail, busyActionId: busy?.actionId });
  activeMailCountdownRef.current = { mail, busyActionId: busy?.actionId };
  useLayoutEffect(() => {
    if (!mail?.pendingSend || busy?.actionId === `mail:now:${mail.key}`) {
      syncPendingSendCountdownRef.current = null;
      return;
    }
    const pendingSend = mail.pendingSend;
    let disposed = false;
    let shown = isWindowShown();
    let timer: number | null = null;
    let animatedFill: HTMLElement | null = null;
    let animation: Animation | undefined;

    const clearTimer = () => {
      if (timer !== null) {
        window.clearTimeout(timer);
        timer = null;
      }
    };

    const stopAnimation = () => {
      animation?.cancel();
      animation = undefined;
      animatedFill = null;
    };

    const sync = () => {
      clearTimer();
      if (
        disposed ||
        !shown ||
        activeMailCountdownRef.current.mail !== mail ||
        activeMailCountdownRef.current.busyActionId === `mail:now:${mail.key}`
      ) {
        return;
      }
      const now = Date.now();
      const remainingMs = Math.max(0, pendingSend.deadline - now);
      const statusText = mailCardStatus(mail, now);
      const doc = iframeRef.current?.contentDocument;
      const status = doc?.querySelector('body > div:last-child > div:last-child > span') ?? null;
      if (status && status.textContent !== statusText) {
        status.textContent = statusText;
      }
      const track = doc?.querySelector('[data-mail-progress]');
      const fill = track?.firstElementChild as HTMLElement | null;
      if (track && fill) {
        const progress = 1 - mailSendRemainingFraction(mail, now);
        const button = track.closest('button');
        const ariaLabel = `${pendingSend.sendNowLabel}, ${statusText}`;
        if (button && button.getAttribute('aria-label') !== ariaLabel) {
          button.setAttribute('aria-label', ariaLabel);
        }
        const targetTransform = `scaleX(${progress})`;
        if (remainingMs <= 0 || window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
          stopAnimation();
          if (fill.style.transform !== targetTransform) {
            fill.style.transform = targetTransform;
          }
        } else if (animatedFill !== fill) {
          stopAnimation();
          fill.style.transform = targetTransform;
          animatedFill = fill;
          animation = fill.animate([{ transform: targetTransform }, { transform: 'scaleX(1)' }],
            { duration: remainingMs, fill: 'forwards' });
        }
      }
      if (remainingMs > 0) {
        const remainder = remainingMs % 1000;
        const delayMs = remainder === 0 ? 1000 : remainder;
        timer = window.setTimeout(sync, delayMs);
      }
    };

    syncPendingSendCountdownRef.current = sync;
    const unsubscribeVisibility = subscribeWindowShown((nextShown) => {
      shown = nextShown;
      if (!nextShown) {
        clearTimer();
        stopAnimation();
      } else {
        sync();
      }
    });
    sync();

    return () => {
      disposed = true;
      syncPendingSendCountdownRef.current = null;
      clearTimer();
      stopAnimation();
      unsubscribeVisibility();
    };
  }, [mail, busy?.actionId]);
  useEffect(() => {
    if (!mail) {
      formState.current.busy = false;
      setFormBusy(false);
    }
  }, [html, mail]);
  const [lightbox, setLightbox] = useState<{ src: string; galleryId?: string } | null>(null);
  const [modelView, setModelView] = useState<{ url: string; poster: string } | null>(null);
  const [promptAsk, setPromptAsk] = useState<{
    actionId: string;
    placeholder: string;
    top: number;
    left: number;
    text: string;
    owner: ReturnType<typeof getDataOwnerGeneration>;
    phase: 'editing' | 'submitting' | 'retry';
  } | null>(null);
  const promptOwner = promptAsk?.owner;
  useLayoutEffect(() => {
    if (!promptOwner) return;
    return subscribeDataOwnerGeneration(() => setPromptAsk(null));
  }, [promptOwner]);
  const [modelAsk, setModelAsk] = useState<{
    actionId: string;
    initial: GhostCardModelSelection | null;
    clearAction?: string;
    clearLabel?: string;
    rect: { top: number; left: number; width: number; height: number };
  } | null>(null);
  const promptSourceElRef = useRef<HTMLElement | null>(null);
  const [sessionLinks, setSessionLinks] = useState<Array<{ element: HTMLElement; href: string }>>([]);
  const openCardLink = (url: string): void => {
    void window.electronAPI.openExternal(url).then((res) => {
      if (!res.success) toast.error(t('chat.ghostCall.linkOpenFailed'));
    });
  };
  const [imgMenu, setImgMenu] = useState<{ x: number; y: number; src: string } | null>(null);
  const [audioMenu, setAudioMenu] = useState<{ x: number; y: number; url: string } | null>(null);
  const audioMapRef = useRef<Map<string, HTMLAudioElement>>(new Map());
  const audioBindsRef = useRef<Map<HTMLElement, { url: string; unbind: () => void }>>(new Map());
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

  const cardSrcDoc = buildCardSrcDoc(renderedCardHtml, themeVars);
  const canPersistHeight = persistHeight && !formFields;
  const heightInputs = useRef({ callId, height, canPersistHeight });
  const measurementSeq = useRef(0);
  useLayoutEffect(() => {
    heightInputs.current = { callId, height, canPersistHeight };
    return () => { measurementSeq.current++; };
  }, [callId, height, canPersistHeight, cardSrcDoc]);

  const measureHeight = useCallback(() => {
    const seq = ++measurementSeq.current;
    const { callId, height, canPersistHeight } = heightInputs.current;
    const doc = iframeRef.current?.contentDocument;
    const body = doc?.body;
    if (!doc || !body || (!body.hasChildNodes() && doc.URL === 'about:blank')) return;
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
    if (!canPersistHeight || Math.abs(clamped - height) <= 2) return;
    const entry = getGhostCardEntry(callId);
    queueMicrotask(() => {
      if (measurementSeq.current !== seq || iframeRef.current?.contentDocument !== doc
        || getGhostCardEntry(callId) !== entry) return;
      noteCardMeasuredHeight(callId, clamped);
      if (!remoteRef.current) window.electronAPI?.ghosts?.reportCardHeight?.(callId, clamped)?.catch(() => {});
    });
  }, []);

  const bindAudioSlot = useCallback(
    (slot: HTMLElement, url: string) => {
      const existingBinding = audioBindsRef.current.get(slot);
      if (existingBinding?.url === url) {
        slot.dataset.xdtAudioBridged = '1';
        return;
      }
      existingBinding?.unbind();
      let audio = audioMapRef.current.get(url);
      if (!audio) {
        audio = new Audio();
        audio.preload = 'metadata';
        audio.src = url;
        audioMapRef.current.set(url, audio);
        audioUnregsRef.current.push(registerMedia(audio));
      }
      const a = audio;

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
      const onPlayClick = (): void => {
        if (a.paused) void a.play().catch(() => undefined);
        else a.pause();
      };
      const onContextMenu = (e: MouseEvent): void => {
        e.preventDefault();
        if (isRemoteMediaUrl(url)) return;
        const f = iframeRef.current?.getBoundingClientRect();
        if (!f) return;
        iframeRef.current?.blur();
        setAudioMenu({ x: f.left + e.clientX, y: f.top + e.clientY, url });
      };
      btn.addEventListener('click', onPlayClick);
      slot.addEventListener('contextmenu', onContextMenu);
      let binding: { url: string; unbind: () => void } | null = null;
      const unbind = (): void => {
        for (const ev of evs) a.removeEventListener(ev, render);
        a.removeEventListener('ended', onEnded);
        btn.removeEventListener('click', onPlayClick);
        slot.removeEventListener('contextmenu', onContextMenu);
        queueMicrotask(() => scrubberRoot.unmount());
        if (binding && audioBindsRef.current.get(slot) === binding) {
          audioBindsRef.current.delete(slot);
          delete slot.dataset.xdtAudioBridged;
        }
      };
      binding = { url, unbind };
      audioBindsRef.current.set(slot, binding);
      slot.dataset.xdtAudioBridged = '1';
      render();
    },
    [t],
  );

  useEffect(
    () => () => {
      audioBindsRef.current.forEach((binding) => binding.unbind());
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

  const beginLocalClick = useCallback((el: HTMLElement | null, actionId: string): GhostCardLocalClick => {
    const label = normalizeGhostCardPendingLabel(el?.getAttribute(GHOST_CARD_PENDING_LABEL_ATTR));
    const seen = hostPendingRef.current?.clickId;
    const seenSeq = reportSeqRef.current;
    const click: GhostCardLocalClick = {
      actionId, ...(label ? { label } : {}), startedAt: Date.now(), revision: htmlRef.current,
      ...(seen ? { seenClickId: seen } : {}), ...(seenSeq !== undefined ? { seenSeq } : {}),
    };
    inFlightClickRef.current = click;
    setLocalClick(click);
    const doc = iframeRef.current?.contentDocument;
    if (doc && !busyRef.current) {
      applyGhostCardBusyVisual(doc, { actionId, ...(label ? { label } : {}), slow: false });
      appliedBusyActionRef.current = actionId;
    }
    return click;
  }, []);
  const endLocalClick = useCallback((click: GhostCardLocalClick) => {
    if (inFlightClickRef.current === click) inFlightClickRef.current = null;
    setLocalClick(current => current === click ? null : current);
  }, []);
  const deliveredLocalClick = useCallback((click: GhostCardLocalClick) => {
    if (inFlightClickRef.current !== click) return;
    inFlightClickRef.current = null;
    const delivered = { ...click, startedAt: Date.now() };
    setLocalClick(current => current === click ? delivered : current);
  }, []);
  const sendCardClick = useCallback(async (el: HTMLElement | null, targetCallId: string, actionId: string, prompt?: string) => {
    const click = beginLocalClick(el, actionId);
    const mailCard = !!readMailCard(htmlRef.current);
    const owner = getDataOwnerGeneration();
    const result = await dispatchGhostCardAction(targetCallId, actionId, { prompt, recoverPending: true });
    if (result.ok) deliveredLocalClick(click);
    else {
      endLocalClick(click);
      if (!result.pending && isDataOwnerGenerationCurrent(owner))
        toast.error(tRef.current(mailCard ? 'chat.ghostCall.formSyncFailed' : 'chat.ghostCall.actionNotSent'));
    }
    return result;
  }, [beginLocalClick, endLocalClick, deliveredLocalClick]);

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
    const imgs = doc.querySelectorAll<HTMLImageElement>('img[src^="cindy-media://"], img[src^="cindy-remote-media://"]');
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
        setLightbox({
          src: stripRemoteMediaPreview(img.src),
          galleryId: index < 0 ? undefined : ghostCardGalleryId(callIdRef.current, index),
        });
      });
      img.addEventListener('contextmenu', (e) => {
        e.preventDefault();
        const f = iframeRef.current?.getBoundingClientRect();
        if (!f) return;
        iframeRef.current?.blur();
        setImgMenu({ x: f.left + e.clientX, y: f.top + e.clientY, src: stripRemoteMediaPreview(img.src) });
      });
      img.addEventListener('load', measureHeight);
      img.addEventListener('error', measureHeight);
      retryRemoteCardImage(img);
    });
    const audioSlots = doc.querySelectorAll<HTMLElement>('div[data-ghost-audio]');
    const presentAudioUrls = new Set<string>();
    const presentAudioSlots = new Map<HTMLElement, string>();
    audioSlots.forEach((slot) => {
      const url = slot.dataset.ghostAudio ?? '';
      if (!url.startsWith('cindy-media://') && !isRemoteMediaUrl(url)) return;
      presentAudioUrls.add(url);
      presentAudioSlots.set(slot, url);
      bindAudioSlot(slot, url);
    });
    audioBindsRef.current.forEach((binding, slot) => {
      if (presentAudioSlots.get(slot) !== binding.url) binding.unbind();
    });
    audioMapRef.current.forEach((a, url) => {
      if (!presentAudioUrls.has(url)) {
        if (!a.paused) a.pause();
      }
    });
    const actionEls = doc.querySelectorAll<HTMLElement>('[data-ghost-action]');
    actionEls.forEach((el) => {
      if (allowExternalLinks && ghostCardSessionLinkId(el.dataset.ghostSessionLink ?? '')) return;
      const actionId = el.dataset.ghostAction ?? '';
      if (!actionId) return;
      if (!(el as HTMLButtonElement).disabled && !(formInvalidRef.current && el.dataset.ghostSubmit === 'true')) el.style.cursor = 'pointer';
      if (el.dataset.xdtActionBridged === '1') return;
      el.dataset.xdtActionBridged = '1';
      el.addEventListener('click', (e) => {
        e.stopPropagation();
        if (el.getAttribute('aria-disabled') === 'true' || (el as HTMLButtonElement).disabled) return;
        if (allowExternalLinksRef.current && ghostCardSessionLinkId(el.dataset.ghostSessionLink ?? '')) return;
        const activeCallId = callIdRef.current;
        const activeHtml = htmlRef.current;
        if (el.dataset.ghostSubmit === 'true') {
          if (!readGhostCardForm(activeHtml) || formState.current.busy || formInvalidRef.current) return;
          formState.current.busy = true;
          setFormBusy(true);
          const mailSubmit = !!readMailCard(activeHtml);
          const owner = captureFormOwner();
          const click = beginLocalClick(el, actionId);
          const finish = (ok: boolean) => {
            formState.current.busy = false;
            setFormBusy(false);
            if (ok) deliveredLocalClick(click);
            else endLocalClick(click);
          };
          const deliveryKey = `${activeCallId}:${editorId}`;
          const delivery = formDelivery.current;
          const ignoreFailedEdit = mailSubmit
            || (!isDataOwnerGenerationCurrent(formDeliveryOwner.current) && isDataOwnerIdCurrent(formDeliveryOwner.current));
          void delivery.then(async (ok): Promise<{ ok: boolean; pending?: true; blocked?: true }> => {
            if (!ignoreFailedEdit && !ok) return { ok: false };
            if (sessionId && await pendingGhostCardFormDelivery(sessionId, ignoreFailedEdit ? deliveryKey : undefined) === false) return { ok: false };
            if (!isFormOwnerCurrent(owner)) return { ok: false };
            if (formInvalidRef.current) return { ok: false, blocked: true };
            const entry = getGhostCardSnapshot().byCallId.get(activeCallId);
            const latest = entry?.status === 'ready' ? readGhostCardForm(entry.html) : null;
            const values = latest && entry?.status === 'ready' && readGhostCardFormChange(entry.html) === formState.current.key
              ? mergeGhostCardFormValues(formState.current.values, formState.current.base, Object.fromEntries(latest.map(f => [f.name, f.value])))
              : formState.current.values;
            const result = await dispatchGhostCardAction(activeCallId, actionId, { formValues: values, recoverPending: true });
            if (ignoreFailedEdit && result.ok && !ok && formDelivery.current === delivery) {
              formDelivery.current = Promise.resolve(true);
              if (sessionId) releaseGhostCardFormDelivery(sessionId, deliveryKey);
            }
            return result;
          }).then(result => {
            if (!result.ok && !result.pending && !result.blocked && canReportForm(owner))
              toast.error(t(mailSubmit ? 'chat.ghostCall.formSyncFailed' : 'chat.ghostCall.actionNotSent'));
            finish(result.ok);
          }).catch(() => {
            if (canReportForm(owner))
              toast.error(t(mailSubmit ? 'chat.ghostCall.formSyncFailed' : 'chat.ghostCall.actionNotSent'));
            finish(false);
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
          setPromptAsk({
            actionId,
            text: '',
            phase: 'editing',
            owner: getDataOwnerGeneration(),
            placeholder: el.dataset.ghostPrompt || '',
            top: f.top - o.top + r.bottom + 6,
            left: Math.max(0, Math.min(f.left - o.left + r.left, Math.max(0, o.width - 292))),
          });
          return;
        }
        void sendCardClick(el, activeCallId, actionId);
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
    const taskLinks: Array<{ element: HTMLElement; href: string }> = [];
    if (allowExternalLinks) doc.querySelectorAll<HTMLElement>('[data-ghost-link], [data-ghost-session-link]').forEach((el) => {
      const sessionHref = ghostCardSessionLinkId(el.dataset.ghostSessionLink ?? '')
        ? (el.dataset.ghostSessionLink ?? '')
        : ghostCardSessionLinkId(el.dataset.ghostLink ?? '') && !el.dataset.ghostAction
          ? (el.dataset.ghostLink ?? '')
          : '';
      if (sessionHref) {
        el.style.cursor = 'pointer';
        el.setAttribute('tabindex', '0');
        el.setAttribute('role', 'link');
        taskLinks.push({ element: el, href: sessionHref });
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
    setSessionLinks(previous => previous.length === taskLinks.length
      && previous.every((entry, i) => entry.element === taskLinks[i].element && entry.href === taskLinks[i].href)
      ? previous
      : taskLinks);
    measureHeight();
  }, [measureHeight, callId, bindAudioSlot, allowExternalLinks, html, sessionId, fillPrStatus, t, beginLocalClick, endLocalClick, deliveredLocalClick, sendCardClick]);
  attachClickBridgeRef.current = attachClickBridge;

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
  const syncCardDocument = useCallback((fromLoad: boolean, force = false) => {
    const doc = iframeRef.current?.contentDocument;
    if (!doc?.documentElement || !doc.body || !doc.head) return;
    const isBuiltDoc = Boolean(doc.head.querySelector('meta[http-equiv="Content-Security-Policy"]'));
    const alreadyLoaded = doc.documentElement.dataset.xdtDocLoaded === '1';
    const resync = () => {
      clearGhostCardBusyMarks(doc);
      updateGhostCardDocument(doc, cardSrcDoc);
      appliedBusyActionRef.current = null;
    };
    if (fromLoad) {
      doc.documentElement.dataset.xdtDocLoaded = '1';
      if (isBuiltDoc && (mail || (!alreadyLoaded && cardSrcDoc !== initialDocumentRef.current))) resync();
      appliedSrcDocRef.current = cardSrcDoc;
    } else if (isBuiltDoc && (alreadyLoaded || mail) && (force || appliedSrcDocRef.current !== cardSrcDoc)) {
      resync();
      appliedSrcDocRef.current = cardSrcDoc;
    }
    syncSettingsButton(doc);
    attachClickBridge();
    syncPendingSendCountdownRef.current?.();
    const current = busyRef.current;
    if (current) {
      applyGhostCardBusyVisual(doc, current);
      appliedBusyActionRef.current = current.actionId;
    } else if (formInvalidRef.current) {
      applyFormInvalidVisual(doc, true);
    }
  }, [mail, cardSrcDoc, syncSettingsButton, attachClickBridge, applyFormInvalidVisual]);
  useLayoutEffect(() => {
    syncCardDocument(false);
  }, [syncCardDocument]);
  useLayoutEffect(() => {
    const doc = iframeRef.current?.contentDocument;
    if (!doc?.body) return;
    if (appliedBusyActionRef.current && (appliedBusyActionRef.current !== busyRef.current?.actionId || !busyRef.current?.label)) {
      syncCardDocument(false, true);
      measureHeight();
    } else if (busyRef.current) {
      applyGhostCardBusyVisual(doc, busyRef.current);
      appliedBusyActionRef.current = busyRef.current.actionId;
      measureHeight();
    }
  }, [busyKey, syncCardDocument, measureHeight]);
  useLayoutEffect(() => {
    const doc = iframeRef.current?.contentDocument;
    if (!doc?.body || busyRef.current) return;
    applyFormInvalidVisual(doc, formInvalid);
  }, [formInvalid, busyKey, applyFormInvalidVisual]);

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

  useLayoutEffect(() => {
    setPromptAsk(null);
  }, [callId, sessionId, html, remote?.deviceId]);

  useEffect(() => {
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
    if (!promptAsk || promptAsk.phase === 'submitting' || !isDataOwnerGenerationCurrent(promptAsk.owner)) return;
    const text = overrideText ?? promptAsk.text;
    if (!text.trim()) return;
    const submitted = { ...promptAsk, text, phase: 'submitting' as const };
    setPromptAsk(submitted);
    void sendCardClick(promptSourceElRef.current, callId, submitted.actionId, text.trim()).then(async result => {
      if (result.retryAfter) await result.retryAfter;
      setPromptAsk(current => {
        if (current !== submitted) return current;
        if ((!result.retryAfter && !result.pending) || !isDataOwnerGenerationCurrent(submitted.owner)) return null;
        return { ...submitted, phase: 'retry' };
      });
    });
  };

  return (
    <div ref={anchorRef} className={formFields && !mailPanel ? 'relative rounded-xl border border-border bg-[var(--surface-elevated)]' : 'relative'}>
      {formFields ? <GhostCardForm key={formKey} fields={formFields} disabled={formBusy || busy !== null || ['sent', 'sending', 'unconfirmed', 'deleting', 'deleted'].includes(mail?.state ?? '')}
        expanded={mailPanel}
        onValidationChange={handleFormValidationChange}
        onEnlarge={mail && sessionId && !mailPanel ? () => { void openMailCard(sessionId, callId).catch(() => toast.error(t('chat.ghostCall.formSyncFailed'))); } : undefined}
        readOnly={['sent', 'deleted'].includes(readMailCard(html)?.state ?? '')}
        images={readMailCard(html)?.images}
        mediaUrl={remoteMailImage ?? undefined}
        onAttach={readMailCard(html) && (!remote || remote.mailUpload) ? inline => {
          if (formInvalidRef.current) return;
          const mail = readMailCard(html)!;
          const remoteSource = remoteRef.current;
          if (remoteSource && inline) return;
          setFormBusy(true);
          const owner = captureFormOwner();
          const delivery = formDelivery.current.then(async () => {
            if (!isFormOwnerCurrent(owner)) return false;
            if (!remoteSource) return dispatchGhostCardAction(callId,
              `mail:${inline ? 'image' : 'attach'}:${mail.key}`, { formValues: formState.current.values }).then(r => r.ok);
            const picked = await window.electronAPI.ghosts.uploadRemoteMailAttachment(remoteSource.deviceId);
            if (!picked.ok) return false;
            if (!picked.attachment) return true;
            if (!isFormOwnerCurrent(owner)) return false;
            return dispatchGhostCardAction(callId, `mail:attach:${mail.key}`,
              { formValues: formState.current.values, mailAttachment: picked.attachment }).then(r => r.ok);
          });
          trackFormDelivery(delivery, owner);
          void delivery.then(ok => { if (!ok && canReportForm(owner)) toast.error(t('chat.ghostCall.attachmentNotAdded')); }).finally(() => setFormBusy(false));
        } : undefined}
        onChange={values => {
          formState.current.values = values;
          if (changeAction) {
            const owner = captureFormOwner();
            const delivery = formDelivery.current.then(() => isFormOwnerCurrent(owner)
              && dispatchGhostCardAction(callId, changeAction, { formValues: values, formChange: true }).then(result => result.ok));
            trackFormDelivery(delivery, owner);
            void delivery.then(ok => { if (!ok && canReportForm(owner)) toast.error(t('chat.ghostCall.formSyncFailed')); });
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
        {running && !animatedHtml ? (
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
      {busy?.slow || pendingNotice ? (
        <div role="status" aria-live="polite" className="px-1 pt-1.5 text-12 leading-snug"
          style={{ color: pendingNotice?.kind === 'rejected' ? 'var(--text-primary)' : 'var(--text-secondary)' }}>
          {busy?.slow ? t('chat.ghostCall.actionSlow')
            : pendingNotice?.kind === 'rejected' ? (pendingNotice.note ?? t('chat.ghostCall.actionRejected'))
              : t('chat.ghostCall.actionUnconfirmed')}
        </div>
      ) : null}
      {sessionLinks.map(({ element, href }, index) => (
        <GhostCardSessionLink key={index} element={element} href={href} defaultDeviceId={remote?.deviceId} />
      ))}
      {gallerySrcs.map((src, imageIndex) => (
        <span
          key={ghostCardGalleryId(callId, imageIndex)}
          hidden
          aria-hidden
          data-gallery-src={src}
        />
      ))}

      {promptAsk && promptAsk.phase !== 'submitting' ? (
        <GhostCardPromptPanel
          top={promptAsk.top}
          left={promptAsk.left}
          placeholder={promptAsk.placeholder}
          text={promptAsk.text}
          submitDisabled={promptAsk.phase === 'retry' && busy !== null}
          onTextChange={text => setPromptAsk(current => current === promptAsk ? { ...current, text } : current)}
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
            {isRemoteMediaUrl(imgMenu.src) ? null : (
              <DropdownMenuItem onClick={() => void revealMenuImage()}>
                <FolderOpen className="mr-2 h-4 w-4" />
                {t('chat.media.revealImage')}
              </DropdownMenuItem>
            )}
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
          src={lightbox.src}
          galleryId={lightbox.galleryId}
          enableGallery
          onClose={() => setLightbox(null)}
          sessionId={sessionId}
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
  const ownEntry = cardSnapshot.byCallId.get(callId);
  const ownWorking = ownEntry?.status === 'ready' && ownEntry.state === 'working';
  const effectiveRunning = running || ownWorking;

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

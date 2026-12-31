import * as Dialog from '@radix-ui/react-dialog';
import { useEffect, useMemo, useRef, useState, type RefObject } from 'react';
import { useTranslation } from 'react-i18next';
import { ChevronRight, Monitor, QrCode, Settings2, Smartphone, X } from 'lucide-react';
import * as QRCode from 'qrcode';

import { isMobilePlatform } from '@cindy/maker-shared/device-list';
import cindyIconUrl from '@/../../resources/icon.png?url';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Spinner } from '@/components/ui/spinner';
import { Tip } from '@/components/ui/tooltip';
import {
  getDataOwnerGeneration,
  isDataOwnerGenerationCurrent,
  subscribeDataOwnerGeneration,
} from '@/contexts/dataOwnerGeneration';
import { compareDevicesByName } from '@/features/device-link/deviceSort';
import { isDeviceLinkPermissionDeniedError } from '@/features/device-link/deviceLinkDirectoryGuard';
import { regionalWebsiteUrl } from '@/lib/regionalWebsiteUrl';
import { toast } from '@/lib/toast';
import { cn } from '@/lib/utils';

import { useQrLoginHandoff } from './useQrLoginHandoff';

interface MobileDownloadDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  remoteAvailable: boolean;
  onOpenRemoteSettings: () => void;
  onOpenDevices: () => void;
  triggerRef: RefObject<HTMLButtonElement | null>;
}

const qrDataUrlCache = new Map<string, string>();
const qrDataUrlPromises = new Map<string, Promise<string>>();

interface MobileRemoteSnapshot {
  enabled: boolean;
  devices: DeviceLinkDeviceView[] | null;
}

export interface MobileRemotePresentation {
  layout: 'checking' | 'onboarding' | 'linked';
  remoteEnabled: boolean;
  linkedMobileCount: number;
  otherDeviceCount: number;
  selfDeviceName: string | null;
  linkedMobileName: string | null;
  previewDevices: DeviceLinkDeviceView[];
}

function isMobileDevice(device: DeviceLinkDeviceView): boolean {
  return isMobilePlatform(device.platform);
}

export function resolveMobileRemotePresentation(
  snapshot: MobileRemoteSnapshot,
): MobileRemotePresentation {
  if (!snapshot.devices) {
    return {
      layout: 'checking',
      remoteEnabled: snapshot.enabled,
      linkedMobileCount: 0,
      otherDeviceCount: 0,
      selfDeviceName: null,
      linkedMobileName: null,
      previewDevices: [],
    };
  }

  const selfDevice = snapshot.devices.find((device) => device.isSelf);
  const otherDevices = snapshot.devices
    .filter((device) => !device.isSelf)
    .sort(compareDevicesByName);
  const linkedMobileDevices = otherDevices.filter(isMobileDevice);
  const previewDevices = [...otherDevices]
    .sort(
      (left, right) =>
        Number(isMobileDevice(right)) - Number(isMobileDevice(left)) ||
        compareDevicesByName(left, right),
    )
    .slice(0, 3);

  return {
    layout: linkedMobileDevices.length > 0 ? 'linked' : 'onboarding',
    remoteEnabled: snapshot.enabled,
    linkedMobileCount: linkedMobileDevices.length,
    otherDeviceCount: otherDevices.length,
    selfDeviceName: selfDevice?.name ?? null,
    linkedMobileName: linkedMobileDevices[0]?.name ?? null,
    previewDevices,
  };
}

export function resolveMobileDownloadUrl(websiteUrl: string): string | null {
  const website = regionalWebsiteUrl(websiteUrl);
  return website ? new URL('/download/', website).href : null;
}

async function renderDownloadQr(downloadUrl: string): Promise<string> {
  const canvas = document.createElement('canvas');
  canvas.getContext('2d', { willReadFrequently: true });
  return QRCode.toDataURL(canvas, downloadUrl, { margin: 2, width: 234 });
}

function getQrDataUrl(downloadUrl: string): Promise<string> {
  const cached = qrDataUrlCache.get(downloadUrl);
  if (cached) return Promise.resolve(cached);

  const pending = qrDataUrlPromises.get(downloadUrl);
  if (pending) return pending;

  const promise = renderDownloadQr(downloadUrl)
    .then((dataUrl) => {
      qrDataUrlCache.set(downloadUrl, dataUrl);
      qrDataUrlPromises.delete(downloadUrl);
      return dataUrl;
    })
    .catch((error) => {
      qrDataUrlPromises.delete(downloadUrl);
      throw error;
    });

  qrDataUrlPromises.set(downloadUrl, promise);
  return promise;
}

function platformLabel(platform: string | null): string {
  switch (platform) {
    case 'darwin':
      return 'macOS';
    case 'win32':
      return 'Windows';
    case 'linux':
      return 'Linux';
    case 'ios':
      return 'iOS';
    case 'android':
      return 'Android';
    default:
      return platform ?? '—';
  }
}

export function MobileDownloadDialog({
  open,
  onOpenChange,
  remoteAvailable,
  onOpenRemoteSettings,
  onOpenDevices,
  triggerRef,
}: MobileDownloadDialogProps) {
  const { t } = useTranslation();
  const [qrDataUrl, setQrDataUrl] = useState<string | null>(null);
  const [qrError, setQrError] = useState(false);
  const [qrAttempt, setQrAttempt] = useState(0);
  const [remoteSnapshot, setRemoteSnapshot] = useState<MobileRemoteSnapshot | null>(null);
  const [remoteStatusError, setRemoteStatusError] = useState(false);
  const primaryActionRef = useRef<HTMLButtonElement>(null);
  const remoteActionRef = useRef<HTMLButtonElement>(null);
  const closeActionRef = useRef<HTMLButtonElement>(null);
  const refreshRemoteRef = useRef<(() => void) | null>(null);
  const permissionDeniedRef = useRef(false);
  const statusRevisionRef = useRef(0);
  const skipNextOpenRefreshRef = useRef(false);
  const openHandledRef = useRef(false);
  const websiteUrl = window.electronAPI.clientEndpoints.websiteUrl;
  const downloadUrl = useMemo(() => resolveMobileDownloadUrl(websiteUrl), [websiteUrl]);
  const [handoffQrRenderFailed, setHandoffQrRenderFailed] = useState(false);
  useEffect(() => {
    if (!open) setHandoffQrRenderFailed(false);
  }, [open]);
  const handoff = useQrLoginHandoff(open && remoteAvailable && !handoffQrRenderFailed);
  const [handoffQrDataUrl, setHandoffQrDataUrl] = useState<string | null>(null);
  const handoffPayload = handoff.phase === 'ready' ? handoff.payload : null;
  const loginQrPayload = handoffQrRenderFailed ? null : handoffPayload;
  useEffect(() => {
    let active = true;
    setHandoffQrDataUrl(null);
    if (!handoffPayload) return;
    void QRCode.toDataURL(handoffPayload, { margin: 2, width: 234 })
      .then((dataUrl) => {
        if (active) setHandoffQrDataUrl(dataUrl);
      })
      .catch(() => {
        if (active) setHandoffQrRenderFailed(true);
      });
    return () => {
      active = false;
    };
  }, [handoffPayload]);
  const lastHandoffDecision = handoff.lastDecision;
  useEffect(() => {
    if (lastHandoffDecision === 'approved') toast.success(t('sidebar.mobileDownload.loginApproved'));
    if (lastHandoffDecision === 'denied') toast.info(t('sidebar.mobileDownload.loginDenied'));
  }, [lastHandoffDecision, t]);
  const handoffAwaitingDecision = handoff.phase === 'claimed' || handoff.phase === 'deciding';
  const handoffExpired = handoff.phase === 'expired';
  const shownQrDataUrl = loginQrPayload ? handoffQrDataUrl : handoffExpired ? null : qrDataUrl;

  useEffect(() => {
    let active = true;
    setQrError(false);

    if (!downloadUrl) {
      setQrDataUrl(null);
      setQrError(true);
      return;
    }

    const cached = qrDataUrlCache.get(downloadUrl);
    if (cached) {
      setQrDataUrl(cached);
      return;
    }

    setQrDataUrl(null);
    void getQrDataUrl(downloadUrl)
      .then((dataUrl) => {
        if (active) setQrDataUrl(dataUrl);
      })
      .catch(() => {
        if (active) setQrError(true);
      });

    return () => {
      active = false;
    };
  }, [downloadUrl, qrAttempt]);

  useEffect(() => {
    if (!remoteAvailable) {
      permissionDeniedRef.current = false;
      statusRevisionRef.current += 1;
      setRemoteSnapshot(null);
      setRemoteStatusError(false);
      return;
    }

    let active = true;
    let refreshGeneration = 0;
    permissionDeniedRef.current = false;
    statusRevisionRef.current += 1;
    const offOwner = subscribeDataOwnerGeneration(() => {
      statusRevisionRef.current += 1;
      permissionDeniedRef.current = false;
    });
    const refreshRemoteSnapshot = async () => {
      refreshGeneration += 1;
      const generation = refreshGeneration;
      const statusRevAtStart = statusRevisionRef.current;
      const ownerAtStart = getDataOwnerGeneration();
      const isCurrentRefresh = () =>
        active &&
        generation === refreshGeneration &&
        statusRevAtStart === statusRevisionRef.current &&
        isDataOwnerGenerationCurrent(ownerAtStart);
      try {
        const state = await window.electronAPI.deviceLink.getState();
        if (!isCurrentRefresh()) return;
        if (state.linkStatus === 'stopped') {
          setRemoteSnapshot({
            enabled: state.remoteControlEnabled,
            devices: null,
          });
          setRemoteStatusError(false);
          return;
        }
        let devices: DeviceLinkDeviceView[] | null = null;
        let permissionDeniedThisRead = false;
        if (!permissionDeniedRef.current) {
          try {
            devices = (await window.electronAPI.deviceLink.listDevices()).devices;
          } catch (err) {
            if (!isCurrentRefresh()) return;
            if (isDeviceLinkPermissionDeniedError(err)) {
              permissionDeniedRef.current = true;
              permissionDeniedThisRead = true;
            }
          }
        }
        if (!isCurrentRefresh()) return;
        setRemoteSnapshot((previous) => ({
          enabled: state.remoteControlEnabled,
          devices: permissionDeniedThisRead || permissionDeniedRef.current
            ? null
            : (devices ?? previous?.devices ?? null),
        }));
        setRemoteStatusError(false);
      } catch {
        if (!isCurrentRefresh()) return;
        setRemoteStatusError(true);
      }
    };

    refreshRemoteRef.current = () => {
      void refreshRemoteSnapshot();
    };

    void refreshRemoteSnapshot();
    skipNextOpenRefreshRef.current = true;
    return () => {
      active = false;
      refreshGeneration += 1;
      offOwner();
      refreshRemoteRef.current = null;
    };
  }, [remoteAvailable]);

  useEffect(() => {
    if (!open || !remoteAvailable) return;

    const refresh = () => refreshRemoteRef.current?.();
    const offPresence = window.electronAPI.deviceLink.onPresenceChanged(refresh);
    const offStatus = window.electronAPI.deviceLink.onStatusChanged((p?: { status?: string }) => {
      statusRevisionRef.current += 1;
      if (p?.status !== 'stopped') permissionDeniedRef.current = false;
      refresh();
    });
    const offConnectionIssue = window.electronAPI.deviceLink.onConnectionIssue(refresh);
    return () => {
      offPresence();
      offStatus();
      offConnectionIssue();
    };
  }, [open, remoteAvailable]);

  useEffect(() => {
    if (!open) {
      skipNextOpenRefreshRef.current = false;
      openHandledRef.current = false;
      return;
    }
    if (openHandledRef.current) return;
    openHandledRef.current = true;

    if (qrError && downloadUrl) setQrAttempt((attempt) => attempt + 1);

    if (skipNextOpenRefreshRef.current) {
      skipNextOpenRefreshRef.current = false;
      return;
    }
    statusRevisionRef.current += 1;
    permissionDeniedRef.current = false;
    refreshRemoteRef.current?.();
  }, [open, remoteAvailable, qrError, downloadUrl]);

  const openDownloadPage = async () => {
    if (!downloadUrl) return;
    try {
      const result = await window.electronAPI.openExternal(downloadUrl);
      if (!result.success) toast.error(t('sidebar.mobileDownload.openFailed'));
    } catch {
      toast.error(t('sidebar.mobileDownload.openFailed'));
    }
  };

  const remotePresentation = remoteSnapshot
    ? resolveMobileRemotePresentation(remoteSnapshot)
    : null;
  const hasLinkedMobile = remotePresentation?.layout === 'linked';
  const remoteStateKey = remoteStatusError
    ? 'unavailable'
    : remoteSnapshot
      ? remoteSnapshot.enabled
        ? 'enabled'
        : 'enable'
      : 'checking';

  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Overlay
          className={cn(
            'modal-scrim fixed inset-0 z-modal',
          )}
          style={{ WebkitAppRegion: 'no-drag' } as React.CSSProperties}
        />
        <Dialog.Content
          onPointerDownOutside={(event) => event.preventDefault()}
          className={cn(
            'modal-panel fixed left-1/2 top-1/2 z-modal -translate-x-1/2 -translate-y-1/2',
            'max-h-[calc(100vh-32px)] w-[400px] max-w-[calc(100vw-32px)] overflow-y-auto overscroll-contain',
            'select-none p-4',
          )}
          style={{ WebkitAppRegion: 'no-drag' } as React.CSSProperties}
          onOpenAutoFocus={(event) => {
            event.preventDefault();
            const initialFocus =
              (downloadUrl ? primaryActionRef.current : null) ??
              (remoteAvailable ? remoteActionRef.current : null) ??
              closeActionRef.current;
            initialFocus?.focus();
          }}
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            triggerRef.current?.focus();
          }}
        >
          <Dialog.Close asChild>
            <Tip
              text={t('sidebar.mobileDownload.close')}
              side="bottom"
            >
              <button
                ref={closeActionRef}
                type="button"
                aria-label={t('sidebar.mobileDownload.close')}
                className={cn(
                  'absolute right-3 top-3 z-raised flex h-8 w-8 items-center justify-center rounded-full',
                  'text-[var(--confirm-desc)] transition-colors',
                  'hover:bg-[var(--surface-hover)] hover:text-[var(--confirm-title)]',
                  'active:scale-[0.98]',
                  'focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]',
                )}
              >
                <X className="h-4 w-4" aria-hidden="true" />
              </button>
            </Tip>
          </Dialog.Close>

          <div className="flex flex-col items-center text-center">
            <img
              src={cindyIconUrl}
              alt=""
              aria-hidden="true"
              className="h-16 w-16 select-none object-contain"
              draggable={false}
            />

            <Dialog.Title className="mt-3 text-lg font-medium text-[var(--confirm-title)]">
              {t('sidebar.mobileDownload.title')}
            </Dialog.Title>
            <Dialog.Description
              className="mt-2 flex items-center justify-center gap-2 text-[var(--confirm-desc)]"
              aria-label={t('sidebar.mobileDownload.subtitle')}
            >
              <Smartphone className="h-4 w-4" strokeWidth={1.8} aria-hidden="true" />
              <span aria-hidden="true" className="text-11 tracking-[0.2em]">
                ---
              </span>
              <Monitor className="h-4 w-4" strokeWidth={1.8} aria-hidden="true" />
              <span className="sr-only">{t('sidebar.mobileDownload.subtitle')}</span>
            </Dialog.Description>

            <div
              className={cn(
                'mt-5 flex w-full items-center justify-center',
                hasLinkedMobile ? 'gap-5 text-left' : 'flex-col text-center',
              )}
            >
              <button
                ref={primaryActionRef}
                type="button"
                disabled={!downloadUrl}
                data-testid="mobile-download-qr-card"
                data-compact={hasLinkedMobile ? 'true' : 'false'}
                aria-label={t('sidebar.mobileDownload.openPage')}
                className={cn(
                  'mobile-download-qr-card shrink-0 overflow-hidden rounded-xl',
                  hasLinkedMobile ? 'h-[132px] w-[132px]' : 'h-[228px] w-[228px]',
                  'focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]',
                  'disabled:cursor-not-allowed disabled:opacity-60',
                )}
                onClick={() => {
                  void openDownloadPage();
                }}
              >
                <span
                  className={cn(
                    'flex h-full w-full items-center justify-center overflow-hidden',
                    'rounded-xl bg-[var(--confirm-bg)]',
                  )}
                  aria-live="polite"
                >
                  {handoffExpired ? (
                    <span className="flex flex-col items-center gap-3 text-[var(--confirm-desc)]">
                      <span className="text-12">{t('sidebar.mobileDownload.qrExpired')}</span>
                    </span>
                  ) : shownQrDataUrl ? (
                    <img
                      src={shownQrDataUrl}
                      alt={t('sidebar.mobileDownload.qrAlt')}
                      className="h-full w-full select-none"
                      draggable={false}
                    />
                  ) : handoff.phase === 'creating' || (loginQrPayload && !handoffQrDataUrl) ? (
                    <span className="flex flex-col items-center gap-3 text-[var(--confirm-desc)]">
                      <Spinner size={20} />
                      <span className="text-12">{t('sidebar.mobileDownload.preparing')}</span>
                    </span>
                  ) : qrError ? (
                    <span className="flex max-w-[160px] flex-col items-center gap-2 text-center text-[var(--error-fg-strong)]">
                      <QrCode className="h-6 w-6" aria-hidden="true" />
                      <span className="text-12 leading-[1.5]">
                        {t('sidebar.mobileDownload.error')}
                      </span>
                    </span>
                  ) : (
                    <span className="flex flex-col items-center gap-3 text-[var(--confirm-desc)]">
                      <Spinner size={20} />
                      <span className="text-12">{t('sidebar.mobileDownload.preparing')}</span>
                    </span>
                  )}
                </span>
              </button>

              <div className={cn(hasLinkedMobile ? 'min-w-0 flex-1' : 'mt-4')}>
                {handoffAwaitingDecision ? (
                  <div data-testid="mobile-download-qr-approval" className={cn(!hasLinkedMobile && 'max-w-[300px]')}>
                    <p className="text-14 font-medium text-[var(--confirm-title)]">
                      {t('sidebar.mobileDownload.approveTitle')}
                    </p>
                    <p className="mt-1 text-12 leading-[1.5] text-[var(--confirm-desc)]">
                      {handoff.requester?.deviceName
                        ? t('sidebar.mobileDownload.approveBody', { device: handoff.requester.deviceName })
                        : t('sidebar.mobileDownload.approveBodyUnknown')}
                    </p>
                    <div className={cn('mt-3 flex gap-2', !hasLinkedMobile && 'justify-center')}>
                      <Button
                        variant="secondary"
                        size="sm"
                        disabled={handoff.phase === 'deciding'}
                        onClick={() => handoff.decide(false)}
                      >
                        {t('sidebar.mobileDownload.deny')}
                      </Button>
                      <Button
                        variant="primary"
                        size="sm"
                        disabled={handoff.phase === 'deciding'}
                        onClick={() => handoff.decide(true)}
                      >
                        {t('sidebar.mobileDownload.approve')}
                      </Button>
                    </div>
                  </div>
                ) : (
                  <>
                    <p
                      className={cn(
                        'text-14 font-medium text-[var(--confirm-title)]',
                        !hasLinkedMobile && 'max-w-[260px]',
                      )}
                    >
                      {hasLinkedMobile
                        ? loginQrPayload
                          ? t('sidebar.mobileDownload.scanAnotherToLogin')
                          : t('sidebar.mobileDownload.scanAnother')
                        : loginQrPayload
                          ? t('sidebar.mobileDownload.scanToLogin')
                          : t('sidebar.mobileDownload.scanToOpen')}
                    </p>
                    {hasLinkedMobile ? (
                      <p className="mt-1 text-12 leading-[1.5] text-[var(--confirm-desc)]">
                        {loginQrPayload
                          ? t('sidebar.mobileDownload.scanToLogin')
                          : t('sidebar.mobileDownload.scanAnotherHint')}
                      </p>
                    ) : null}
                    {handoffExpired ? (
                      <Button
                        className="mt-2"
                        variant="secondary"
                        size="sm"
                        onClick={handoff.refresh}
                      >
                        {t('sidebar.mobileDownload.qrRefresh')}
                      </Button>
                    ) : null}
                  </>
                )}
              </div>
            </div>

            {hasLinkedMobile && remotePresentation ? (
              <button
                type="button"
                onClick={onOpenDevices}
                className={cn(
                  'mt-5 w-full rounded-xl border border-[var(--border-default)] px-3 py-3 text-left',
                  'transition-colors hover:bg-[var(--surface-hover-soft)]',
                  'active:scale-[0.98]',
                  'focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]',
                )}
              >
                <span className="flex items-center justify-between gap-3">
                  <span className="text-14 font-medium text-[var(--confirm-title)]">
                    {t('sidebar.mobileDownload.myDevices')}
                  </span>
                  <span className="flex items-center gap-2 text-[var(--confirm-desc)]">
                    <Badge className="tabular-nums">{remotePresentation.otherDeviceCount}</Badge>
                    <ChevronRight className="h-4 w-4" aria-hidden="true" />
                  </span>
                </span>

                <span className="mt-2 flex flex-col">
                  {remotePresentation.previewDevices.map((device, index) => {
                    const online = device.online;
                    return (
                      <span
                        key={device.deviceId}
                        className={cn(
                          'flex items-center gap-3 py-2',
                          index > 0 && 'border-t border-[var(--border-default)]',
                        )}
                      >
                        <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-[var(--surface-hover-soft)] text-[var(--confirm-desc)]">
                          {isMobileDevice(device) ? (
                            <Smartphone className="h-4 w-4" strokeWidth={1.8} aria-hidden="true" />
                          ) : (
                            <Monitor className="h-4 w-4" strokeWidth={1.8} aria-hidden="true" />
                          )}
                        </span>
                        <span className="flex min-w-0 flex-1 flex-col">
                          <span className="truncate text-13 font-medium text-[var(--confirm-title)]">
                            {device.name}
                          </span>
                          <span className="mt-0.5 flex items-center gap-1.5 text-11 text-[var(--confirm-desc)]">
                            <span
                              className="h-1.5 w-1.5 rounded-full"
                              style={{
                                backgroundColor: online
                                  ? 'var(--remote-status-ready)'
                                  : 'var(--remote-status-disconnected)',
                              }}
                              aria-hidden="true"
                            />
                            {online
                              ? t('settings.devices.status.online')
                              : t('sidebar.mobileDownload.deviceOffline')}
                            <span aria-hidden="true">·</span>
                            {platformLabel(device.platform)}
                          </span>
                        </span>
                      </span>
                    );
                  })}
                </span>
              </button>
            ) : null}

            {remoteAvailable ? (
              <button
                ref={remoteActionRef}
                type="button"
                onClick={onOpenRemoteSettings}
                className={cn(
                  'mt-3 flex w-full items-center gap-3 rounded-xl border border-[var(--border-default)] px-3 py-3 text-left',
                  'transition-colors hover:bg-[var(--surface-hover-soft)]',
                  'active:scale-[0.98]',
                  'focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]',
                )}
              >
                <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-[var(--surface-chip)] text-[var(--confirm-title)]">
                  <Settings2 className="h-4 w-4" strokeWidth={1.8} aria-hidden="true" />
                </span>
                <span className="flex min-w-0 flex-1 flex-col">
                  <span className="text-13 font-medium leading-[1.385] text-[var(--confirm-title)]">
                    {t('sidebar.mobileDownload.allowControl')}
                  </span>
                  {remotePresentation?.selfDeviceName ? (
                    <span
                      className="mt-0.5 truncate text-11 leading-[1.4] text-[var(--confirm-desc)]"
                      title={remotePresentation.selfDeviceName}
                    >
                      {t('sidebar.mobileDownload.deviceName', {
                        name: remotePresentation.selfDeviceName,
                      })}
                    </span>
                  ) : null}
                </span>
                <span className="flex shrink-0 items-center gap-1.5 text-12 text-[var(--confirm-desc)]">
                  {!remoteStatusError && remoteSnapshot?.enabled ? (
                    <span
                      className="h-1.5 w-1.5 rounded-full bg-[var(--remote-status-ready)]"
                      aria-hidden="true"
                    />
                  ) : null}
                  <span>{t(`sidebar.mobileDownload.remoteAction.${remoteStateKey}`)}</span>
                  <ChevronRight className="h-4 w-4" aria-hidden="true" />
                </span>
              </button>
            ) : null}
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

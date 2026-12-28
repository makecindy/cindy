import { ErrorNotice } from '@/components/ui/error-notice';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { ProviderShareUnusedLink } from '@cindy/device-link';

import { Button } from '@/components/ui/button';
import { Spinner } from '@/components/ui/spinner';
import { toast } from '@/lib/toast';

import {
  ProviderShareDialog,
  ProviderShareDialogFooter,
  ProviderShareDialogTitle,
} from './ProviderShareDialog';
import { formatShareExpiry, shareLinkRemainingMs } from './providerShareFormat';
import { useShareTimeFormat } from './useShareTimeFormat';
import { OwnRelayCrossAccountNotice } from '../device-link/OwnRelayCrossAccountNotice';
import { providerManagementErrorKey, providerShareManagementCommand } from '../provider-group/providerManagement';

type LinkState =
  | { status: 'creating' }
  | { status: 'ready'; link: string; expiresAt: string; linkId?: string; createdAt: string }
  | { status: 'error'; message: string };

export function useShareLinkCountdown(expiresAt: string | null): number {
  const [now, setNow] = useState(() => Date.now());
  const remaining = expiresAt ? shareLinkRemainingMs(expiresAt, now) : 0;
  const intervalMs = remaining >= 60 * 60_000 ? 30_000 : 1000;
  useEffect(() => {
    if (!expiresAt) return;
    const current = Date.now();
    setNow(current);
    if (shareLinkRemainingMs(expiresAt, current) <= 0) return;
    const timer = window.setInterval(() => {
      const next = Date.now();
      setNow(next);
      if (shareLinkRemainingMs(expiresAt, next) <= 0) window.clearInterval(timer);
    }, intervalMs);
    return () => window.clearInterval(timer);
  }, [expiresAt, intervalMs]);
  return remaining;
}

export function ProviderShareLinkDialog({
  providerId,
  providerLabel,
  deviceId,
  unusedLinks,
  onLinksChanged,
  onClose,
}: {
  providerId: string;
  providerLabel: string;
  deviceId?: string;
  unusedLinks?: readonly ProviderShareUnusedLink[];
  onLinksChanged?: () => void;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const time = useShareTimeFormat();
  const [state, setState] = useState<LinkState>({ status: 'creating' });
  const [copied, setCopied] = useState(false);
  const [revokingIds, setRevokingIds] = useState<ReadonlySet<string>>(() => new Set());
  const [revokedIds, setRevokedIds] = useState<ReadonlySet<string>>(() => new Set());
  const [now, setNow] = useState(() => Date.now());
  const requestSeq = useRef(0);
  const copiedTimer = useRef<number | null>(null);
  const tRef = useRef(t);
  tRef.current = t;
  const onLinksChangedRef = useRef(onLinksChanged);
  onLinksChangedRef.current = onLinksChanged;

  const create = useCallback(
    async (announce: boolean) => {
      const seq = ++requestSeq.current;
      setState({ status: 'creating' });
      setCopied(false);
      try {
        const created = await providerShareManagementCommand({ action: 'create-link', providerId }, deviceId);
        if (seq !== requestSeq.current) return;
        const createdAt = new Date().toISOString();
        setState({ status: 'ready', link: created.link, expiresAt: created.expiresAt, linkId: created.linkId, createdAt });
        onLinksChangedRef.current?.();
        if (announce) toast.success(tRef.current('providerShare.link.regenerated'));
      } catch (error) {
        if (seq !== requestSeq.current) return;
        setState({ status: 'error', message: tRef.current(providerManagementErrorKey(error, Boolean(deviceId))) });
      }
    },
    [providerId, deviceId],
  );

  useEffect(() => {
    void create(false);
    return () => {
      requestSeq.current += 1;
      if (copiedTimer.current !== null) window.clearTimeout(copiedTimer.current);
    };
  }, [create]);

  const remainingMs = useShareLinkCountdown(state.status === 'ready' ? state.expiresAt : null);
  const currentRevoked = state.status === 'ready' && Boolean(state.linkId && revokedIds.has(state.linkId));
  const expired = state.status === 'ready' && remainingMs <= 0;

  useEffect(() => {
    if (!unusedLinks || unusedLinks.length === 0) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 30_000);
    return () => window.clearInterval(timer);
  }, [unusedLinks]);

  const visibleUnusedLinks = useMemo(() => {
    if (unusedLinks === undefined) return null;
    const byId = new Map<string, ProviderShareUnusedLink>();
    for (const item of unusedLinks) {
      if (revokedIds.has(item.linkId) || shareLinkRemainingMs(item.expiresAt, now) <= 0) continue;
      byId.set(item.linkId, item);
    }
    if (state.status === 'ready' && state.linkId && !revokedIds.has(state.linkId) && shareLinkRemainingMs(state.expiresAt, now) > 0) {
      if (!byId.has(state.linkId)) {
        byId.set(state.linkId, { linkId: state.linkId, createdAt: state.createdAt, expiresAt: state.expiresAt });
      }
    }
    return [...byId.values()].sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
  }, [now, revokedIds, state, unusedLinks]);

  const revokeLink = useCallback(async (linkId: string) => {
    if (revokingIds.has(linkId)) return;
    setRevokingIds((current) => new Set(current).add(linkId));
    try {
      await providerShareManagementCommand({ action: 'revoke-link', linkId }, deviceId);
      setRevokedIds((current) => new Set(current).add(linkId));
      onLinksChangedRef.current?.();
      toast.success(tRef.current('providerShare.toast.linkRevoked'));
    } catch (error) {
      toast.error(tRef.current(providerManagementErrorKey(error, Boolean(deviceId))));
      onLinksChangedRef.current?.();
    } finally {
      setRevokingIds((current) => {
        const next = new Set(current);
        next.delete(linkId);
        return next;
      });
    }
  }, [deviceId, revokingIds]);

  const copy = useCallback(async () => {
    if (state.status !== 'ready' || expired || currentRevoked) return;
    try {
      await window.electronAPI.copyTextToClipboard({ text: state.link });
      setCopied(true);
      if (copiedTimer.current !== null) window.clearTimeout(copiedTimer.current);
      copiedTimer.current = window.setTimeout(() => setCopied(false), 1600);
    } catch {
      toast.error(t('providerShare.link.copyFailed'));
    }
  }, [currentRevoked, expired, state, t]);

  return (
    <ProviderShareDialog open onOpenChange={(open) => { if (!open) onClose(); }} testId="provider-share-link-dialog">
      <ProviderShareDialogTitle>{t('providerShare.link.title', { provider: providerLabel })}</ProviderShareDialogTitle>
      <p className="mt-2 text-13 leading-[1.5] text-[var(--confirm-desc)]">{t('providerShare.link.description')}</p>
      <OwnRelayCrossAccountNotice feature="providerShare" link={state.status === 'ready' ? state.link : undefined} className="mt-1" />

      {state.status === 'error' ? (
        <ErrorNotice role="alert" className="mt-4" message={state.message} />
      ) : (
        <>
          <div className="mt-4 flex items-center gap-2 rounded-full border border-[var(--border-default)] bg-[var(--surface)] py-1 pl-3 pr-1">
            {state.status === 'creating' ? (
              <span className="flex h-7 min-w-0 flex-1 items-center gap-2 text-12 text-[var(--text-secondary)]">
                <Spinner size={14} />
                {t('providerShare.link.generating')}
              </span>
            ) : (
              <input
                type="text"
                readOnly
                value={state.link}
                aria-label={t('providerShare.link.fieldLabel')}
                onFocus={(event) => event.currentTarget.select()}
                className="h-7 min-w-0 flex-1 select-text bg-transparent font-mono text-12 text-[var(--text-secondary)] outline-none"
              />
            )}
            <Button
              variant="primary"
              size="sm"
              compact
              disabled={state.status !== 'ready' || expired || currentRevoked}
              onClick={() => void copy()}
            >
              {copied ? t('providerShare.link.copied') : t('providerShare.link.copy')}
            </Button>
          </div>
          <p className="mt-2.5 flex flex-wrap gap-1.5 text-12 text-[var(--text-secondary)] [font-variant-numeric:tabular-nums]">
            {currentRevoked ? (
              <span data-testid="provider-share-link-countdown">{t('providerShare.link.revokedStatus')}</span>
            ) : (
              <>
                <span>{t('providerShare.link.oneTime')}</span>
                <span aria-hidden="true">·</span>
                <span data-testid="provider-share-link-countdown">
                  {state.status !== 'ready'
                    ? t('providerShare.link.validFor24Hours')
                    : formatShareExpiry(remainingMs, t)}
                </span>
                <span aria-hidden="true">·</span>
                <span>{t('providerShare.link.regenerateHint')}</span>
              </>
            )}
          </p>
        </>
      )}

      {visibleUnusedLinks && visibleUnusedLinks.length > 0 && (
        <div
          data-testid="provider-share-dialog-unused-links"
          className="mt-4 flex flex-col gap-2 border-t border-[var(--border-default)] pt-3.5"
        >
          <span className="text-12 font-medium text-[var(--text-secondary)]">
            {t('providerShare.manage.unusedLinks.title')}
          </span>
          <div className="flex flex-col divide-y divide-[var(--border-default)] rounded-xl border border-[var(--border-default)] bg-[var(--surface)]">
            {visibleUnusedLinks.map((item) => {
              const isCurrent = state.status === 'ready' && state.linkId === item.linkId;
              const itemRemaining = isCurrent ? remainingMs : shareLinkRemainingMs(item.expiresAt, now);
              return (
                <div
                  key={item.linkId}
                  data-testid="provider-share-dialog-unused-link-row"
                  className="flex items-center justify-between gap-3 px-3 py-2"
                >
                  <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                    <div className="flex flex-wrap items-center gap-1.5 text-12 text-[var(--text-primary)]">
                      <span className="truncate font-medium">
                        {t('providerShare.manage.unusedLinks.createdAt', { time: time.relative(Date.parse(item.createdAt)) })}
                      </span>
                      {isCurrent && visibleUnusedLinks.length > 1 && (
                        <span className="rounded-full bg-[var(--surface-chip)] px-1.5 py-0.5 text-11 text-[var(--text-secondary)]">
                          {t('providerShare.link.currentBadge')}
                        </span>
                      )}
                    </div>
                    <span className="text-12 text-[var(--text-secondary)] [font-variant-numeric:tabular-nums]">
                      {formatShareExpiry(itemRemaining, t)}
                    </span>
                  </div>
                  <Button
                    variant="secondary"
                    size="sm"
                    compact
                    disabled={revokingIds.has(item.linkId)}
                    onClick={() => void revokeLink(item.linkId)}
                  >
                    {t('providerShare.manage.unusedLinks.revoke')}
                  </Button>
                </div>
              );
            })}
          </div>
        </div>
      )}

      <ProviderShareDialogFooter>
        <Button
          variant="secondary"
          tone="quiet"
          size="lg"
          disabled={state.status === 'creating'}
          onClick={() => void create(true)}
        >
          {t('providerShare.link.regenerate')}
        </Button>
        <Button variant="secondary" palette="confirmation" size="lg" onClick={onClose}>
          {t('providerShare.link.back')}
        </Button>
      </ProviderShareDialogFooter>
    </ProviderShareDialog>
  );
}

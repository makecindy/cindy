import { remoteControlSettings } from '@/components/settings/RemoteControlSection.settings-search';
import { settingPath } from '@/components/settings/settingsSearchTypes';
import { Button } from '@/components/ui/button';

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useState,
  useSyncExternalStore,
  type CSSProperties,
} from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router-dom';
import { Eye, MonitorOff, X } from 'lucide-react';

import { showMemberConfirmation } from '@/hooks/memberConfirmationToast';
import { getDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { toast } from '@/lib/toast';
import { createLogger } from '@/lib/logger';
import { useConfirmDialog } from '@/components/ui/confirm-dialog-provider';
import { Tip } from '@/components/ui/tooltip';
import { cn } from '@/lib/utils';

const log = createLogger('ControlledBanner');

interface Controller {
  deviceId: string;
  name: string;
  activity?: 'viewing' | 'executing';
}

let cachedControllers: Controller[] = [];
let pushSubscribed = false;
let controllerRevision = 0;
const controllerListeners = new Set<(c: Controller[]) => void>();

const inlineBannerOwners = new Set<symbol>();
const inlineBannerListeners = new Set<() => void>();
const getInlineBannerSnapshot = () => inlineBannerOwners.size > 0;
function subscribeInlineBanners(listener: () => void) {
  inlineBannerListeners.add(listener);
  return () => {
    inlineBannerListeners.delete(listener);
  };
}

function useInlineBannerPresence(inline: boolean): boolean {
  const hasInlineBanner = useSyncExternalStore(
    subscribeInlineBanners,
    getInlineBannerSnapshot,
    getInlineBannerSnapshot,
  );
  useLayoutEffect(() => {
    if (!inline) return;
    const owner = Symbol();
    inlineBannerOwners.add(owner);
    for (const listener of inlineBannerListeners) listener();
    return () => {
      inlineBannerOwners.delete(owner);
      for (const listener of inlineBannerListeners) listener();
    };
  }, [inline]);
  return hasInlineBanner;
}

const collapsedComposerSessionIds = new Set<string>();
const collapsedComposerListeners = new Set<() => void>();

function subscribeCollapsedComposer(listener: () => void) {
  collapsedComposerListeners.add(listener);
  return () => collapsedComposerListeners.delete(listener);
}

function setComposerCollapsed(sessionId: string, collapsed: boolean) {
  if (collapsedComposerSessionIds.has(sessionId) === collapsed) return;
  if (collapsed) collapsedComposerSessionIds.add(sessionId);
  else collapsedComposerSessionIds.delete(sessionId);
  for (const listener of collapsedComposerListeners) listener();
}

export function useComposerCollapsed(sessionId: string | null): boolean {
  const getSnapshot = useCallback(
    () => sessionId !== null && collapsedComposerSessionIds.has(sessionId),
    [sessionId],
  );
  return useSyncExternalStore(subscribeCollapsedComposer, getSnapshot, getSnapshot);
}

export function __resetControlledBannerForTests(): void {
  cachedControllers = [];
  pushSubscribed = false;
  controllerRevision++;
  controllerListeners.clear();
  collapsedComposerSessionIds.clear();
  collapsedComposerListeners.clear();
  inlineBannerOwners.clear();
  inlineBannerListeners.clear();
}

function emitControllers(next: Controller[]) {
  controllerRevision++;
  cachedControllers = next;
  for (const listener of controllerListeners) listener(next);
}

function ensureControllerSubscription() {
  if (pushSubscribed) return;
  if (typeof window === 'undefined' || !window.electronAPI?.deviceLink) return;
  pushSubscribed = true;
  window.electronAPI.deviceLink.onControlledState((p) => emitControllers(p.controllers ?? []));
  const revision = controllerRevision;
  void window.electronAPI.deviceLink
    .getState()
    .then((s) => {
      if (revision === controllerRevision) emitControllers(s.controlledBy ?? []);
    })
    .catch(() => {});
}

export function useControlledBy(): Controller[] {
  const [controllers, setControllers] = useState<Controller[]>(cachedControllers);
  useEffect(() => {
    ensureControllerSubscription();
    setControllers(cachedControllers);
    controllerListeners.add(setControllers);
    return () => {
      controllerListeners.delete(setControllers);
    };
  }, []);
  return controllers;
}

interface ControlledBannerProps {
  placement?: 'floating' | 'inline' | 'composer';
  maxWidth?: CSSProperties['maxWidth'];
  sessionId?: string | null;
}

export function ControlledBanner({
  placement = 'floating',
  maxWidth,
  sessionId = null,
}: ControlledBannerProps = {}) {
  const { t } = useTranslation();
  const { confirm } = useConfirmDialog();
  const navigate = useNavigate();
  const controllers = useControlledBy();
  const composerSessionId = placement === 'composer' ? sessionId : null;
  const composerCollapsed = useComposerCollapsed(composerSessionId);
  const hasInlineBanner = useInlineBannerPresence(
    placement !== 'floating' && controllers.length > 0,
  );

  if (controllers.length === 0 || (placement === 'floating' && hasInlineBanner)) return null;

  const label =
    controllers.length === 1
      ? t('remoteDevice.controlledBy', { name: controllers[0].name })
      : t('remoteDevice.controlledByMultiple', { count: controllers.length });
  const hasMultipleControllers = controllers.length > 1;

  const onRevoke = async () => {
    const target = controllers[0];
    if (!target) return;
    const owner = getDataOwnerGeneration();
    const ok = await confirm({
      title: t('settings.remoteControl.revokeConfirm.title'),
      description: t('settings.remoteControl.revokeConfirm.description'),
      confirmText: t('settings.remoteControl.revokeConfirm.confirm'),
    });
    if (!ok) return;
    const pending = toast.loading(t('localAgent.revoking'));
    try {
      const state = await window.electronAPI.deviceLink.revoke(target.deviceId);
      showMemberConfirmation(state, t, t('settings.remoteControl.toast.revoked'), owner);
    } catch (err) {
      log.warn('revoke failed', err);
      toast.error(t('settings.remoteControl.toast.revokeFailed'));
    } finally { toast.dismiss(pending); }
  };
  const onViewControllers = () => {
    navigate(settingPath(remoteControlSettings.devices));
  };

  const tooltipContent = (
    <div className="space-y-1">
      <div className="font-medium">{label}</div>
      {hasMultipleControllers && (
        <div>{controllers.map((controller) => controller.name).join(' · ')}</div>
      )}
      <div className="opacity-80">{t('remoteDevice.controlledTooltip')}</div>
    </div>
  );

  const collapsedIndicator = composerSessionId ? (
    <Tip text={tooltipContent}>
      <button
        type="button"
        data-controlled-banner="collapsed"
        aria-label={t('remoteDevice.expandControlledNotice', { label })}
        onClick={() => setComposerCollapsed(composerSessionId, false)}
        className={cn(
          "pointer-events-auto relative flex h-5 w-5 shrink-0 items-center justify-center rounded-full before:absolute before:-inset-1 before:content-['']",
          'text-[var(--text-tertiary)] transition-colors hover:bg-[var(--surface-hover)]',
          'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]',
        )}
      >
        <span
          className="session-status-breathing h-2 w-2 translate-y-[2px] rounded-full"
          style={{ backgroundColor: 'var(--status-bar-accent)' }}
          aria-hidden
        />
      </button>
    </Tip>
  ) : null;

  const chip = (
    <Tip text={tooltipContent}>
      <div
        data-controlled-banner-chip="true"
        className={cn(
          'pointer-events-auto flex h-7 min-w-0 max-w-full select-none items-center gap-2 overflow-hidden rounded-full border border-[var(--border-default)] bg-[var(--surface-elevated)] px-3 py-0',
          placement === 'floating' && 'shadow-[shadow:var(--shadow-menu)]',
        )}
      >
        <span
          className="session-status-breathing h-1.5 w-1.5 rounded-full"
          style={{ backgroundColor: 'var(--status-bar-accent)' }}
          aria-hidden
        />
        <span className="min-w-0 truncate text-12 text-[var(--text-primary)]">{label}</span>
        <Button
          variant="secondary"
          size="sm"
          tone="quiet"
          compact
          type="button"
          onClick={hasMultipleControllers ? onViewControllers : () => void onRevoke()}
          className="min-w-0 max-w-[45%] shrink"
        >
          {hasMultipleControllers ? (
            <Eye size={13} className="shrink-0" />
          ) : (
            <MonitorOff size={13} className="shrink-0" />
          )}
          <span className="min-w-0 truncate">
            {hasMultipleControllers
              ? t('remoteDevice.viewControllers')
              : t('remoteDevice.revokeAccess')}
          </span>
        </Button>
        {composerSessionId && (
          <button
            type="button"
            data-controlled-banner-collapse="true"
            aria-label={t('remoteDevice.collapseControlledNotice')}
            onClick={() => setComposerCollapsed(composerSessionId, true)}
            className={cn(
              'flex h-5 w-5 shrink-0 items-center justify-center rounded-full',
              'text-[var(--text-tertiary)] transition-colors hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]',
              'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]',
            )}
          >
            <X size={13} aria-hidden />
          </button>
        )}
      </div>
    </Tip>
  );

  if (placement === 'inline') {
    return (
      <div className="flex w-full justify-center px-2">
        <div
          className="flex min-w-0 max-w-full justify-center"
          style={maxWidth == null ? undefined : { maxWidth }}
        >
          {chip}
        </div>
      </div>
    );
  }

  if (placement === 'composer') {
    return (
      <div className="pointer-events-auto flex min-w-0 max-w-full shrink justify-end">
        <div
          className="flex min-w-0 max-w-full justify-end"
          style={maxWidth == null ? undefined : { maxWidth }}
        >
          {composerCollapsed && collapsedIndicator ? collapsedIndicator : chip}
        </div>
      </div>
    );
  }

  return (
    <div className="pointer-events-none fixed bottom-4 right-4 z-float flex max-w-[calc(100vw-2rem)]">
      {chip}
    </div>
  );
}

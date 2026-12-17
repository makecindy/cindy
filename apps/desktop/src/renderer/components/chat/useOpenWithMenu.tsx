import { useRef, useState, type ReactElement, type MouseEvent } from 'react';
import { GitPullRequest, Globe, Link2, PanelRight } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { readLocalSessionInFlight } from '@/lib/localSessionReadFlight';

import {
  MAX_STATUS_QUERIES,
  orderSessionPrs,
  parseSessionPrUrl,
  prStatusKey,
  type PrStatusResult,
  type SessionPrRef,
} from '@cindy/maker-shared';
import { usePrActions, usePrRefsForSession, usePrStatuses } from '@/contexts/PrRefsContext';
import {
  getDataOwnerGeneration,
  isDataOwnerGenerationCurrent,
} from '@/contexts/dataOwnerGeneration';
import { sessionsStore } from '@/lib/sessionsStore';
import { getStickySessionDeviceId } from '@/features/device-link/stickySessionOrigin';
import { toast } from '@/lib/toast';
import { extractIpcError } from '@/utils/ipcError';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuFixedAnchor,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuShortcut,
} from '@/components/ui/dropdown-menu';
import { useSidebarTargetSessionId } from '@/features/cc-agent/embeddedSessionNavigation';
import { linkMenuPosition } from './linkInteraction';
import { openInSidebar } from './messageLinkActions';

export {
  activateMessageUrl,
  openUrlByPreference,
  isHtmlFilePath,
  openHtmlFileByPreference,
} from './messageLinkActions';

export interface UseOpenWithMenu {
  openAt: (x: number, y: number, url: string) => void;
  onContextMenu: (event: MouseEvent<HTMLElement>, url: string) => void;
  menu: ReactElement | null;
}

function headerPrKeys(
  refs: SessionPrRef[],
  statusOf: (ref: SessionPrRef) => PrStatusResult | undefined,
): Set<string> {
  return new Set(
    orderSessionPrs(refs, (ref) => ref, statusOf)
      .slice(0, MAX_STATUS_QUERIES)
      .map((ref) => prStatusKey(ref)),
  );
}

export function useOpenWithMenu({ sessionId }: { sessionId?: string }): UseOpenWithMenu {
  const { t } = useTranslation();
  const [state, setState] = useState<{
    x: number;
    y: number;
    url: string;
    sessionId?: string;
    owner: ReturnType<typeof getDataOwnerGeneration>;
  } | null>(null);
  const sidebarTargetSessionId = useSidebarTargetSessionId(sessionId);
  const triggerRef = useRef<HTMLElement | null>(null);
  const refs = usePrRefsForSession(sessionId ?? '');
  const { successfulStatuses } = usePrStatuses(sessionId ?? '');
  const successfulStatusesRef = useRef(successfulStatuses);
  successfulStatusesRef.current = successfulStatuses;
  const { invalidateRemotePrRefs } = usePrActions();
  const adding = useRef(false);
  const [busy, setBusy] = useState(false);
  const pr = state ? parseSessionPrUrl(state.url) : null;
  const statusOf = (ref: SessionPrRef): PrStatusResult | undefined =>
    successfulStatusesRef.current.get(prStatusKey(ref));
  const activeRefs = refs.filter(
    (ref) => ref.removedAt == null && ref.associationSource !== 'legacy',
  );
  const prKey = pr ? prStatusKey(pr) : '';
  const alreadyAdded = prKey
    ? activeRefs.some((ref) => prStatusKey(ref) === prKey)
    : false;
  const inHeader = alreadyAdded && headerPrKeys(activeRefs, statusOf).has(prKey);

  async function handleAddPr(): Promise<void> {
    if (
      !sessionId ||
      !pr ||
      alreadyAdded ||
      adding.current ||
      state?.sessionId !== sessionId ||
      !isDataOwnerGenerationCurrent(state.owner)
    )
      return;
    const requestSessionId = sessionId;
    const owner = state.owner;
    const input = { sessionId: requestSessionId, action: 'add' as const, url: pr.url };
    adding.current = true;
    setBusy(true);
    setState(null);
    try {
      let session = sessionsStore.findById(requestSessionId);
      let deviceId = session?.deviceLinkDeviceId ?? getStickySessionDeviceId(requestSessionId);
      if (!deviceId && !session) {
        session = await readLocalSessionInFlight(requestSessionId);
        if (!session) throw new Error('Task unavailable');
        deviceId = session.deviceLinkDeviceId ?? getStickySessionDeviceId(requestSessionId);
      }
      if (!isDataOwnerGenerationCurrent(owner)) return;
      let result: unknown;
      if (deviceId) {
        result = await window.electronAPI.deviceLink.invoke(
          deviceId,
          'git-context:pr-refs:manage',
          [input],
        );
        if (isDataOwnerGenerationCurrent(owner)) invalidateRemotePrRefs(requestSessionId);
      } else {
        result = await window.electronAPI.gitContext.managePrRefs(input);
      }
      if (isDataOwnerGenerationCurrent(owner)) {
        const nextRefs = Array.isArray(result)
          ? (result as SessionPrRef[]).filter(
              (ref) => ref.removedAt == null && ref.associationSource !== 'legacy',
            )
          : null;
        const visible = !nextRefs || headerPrKeys(nextRefs, statusOf).has(prStatusKey(pr));
        if (visible) toast.success(t('chat.markdownRenderer.prAddedToHeader'));
        else toast.info(t('chat.markdownRenderer.prSavedNotInHeader'));
      }
    } catch (error) {
      if (!isDataOwnerGenerationCurrent(owner)) return;
      const code = extractIpcError(error)?.code;
      const key =
        code === 'ALREADY_EXISTS'
          ? 'duplicate'
          : code === 'INVALID_PARAMS'
            ? 'invalidUrl'
            : code === 'PRECONDITION_FAILED'
              ? 'verifyFailed'
              : code === 'UNSUPPORTED_CAPABILITY' || code === 'DEVICE_LINK_CHANNEL_NOT_ALLOWED'
                ? 'unsupported'
                : code === 'NOT_FOUND'
                  ? 'notFound'
                  : 'failed';
      toast.error(t(`ccAgent.gitContext.pr.manage.errors.${key}`));
    } finally {
      adding.current = false;
      setBusy(false);
    }
  }

  const openAt = (x: number, y: number, url: string): void => {
    setState({ x, y, url, sessionId, owner: getDataOwnerGeneration() });
  };
  const onContextMenu = (event: MouseEvent<HTMLElement>, url: string) => {
    event.preventDefault();
    event.stopPropagation();
    triggerRef.current = event.currentTarget;
    const { x, y } = linkMenuPosition(event);
    openAt(x, y, url);
  };

  async function handleOpenInSidebar(): Promise<void> {
    const target = state;
    setState(null);
    if (!target || !sidebarTargetSessionId) return;
    await openInSidebar(sidebarTargetSessionId, target.url, t);
  }

  async function handleOpenInDefaultBrowser(): Promise<void> {
    const target = state;
    setState(null);
    if (!target) return;
    try {
      const res = await window.electronAPI.openExternal(target.url);
      if (!res.success) toast.error(t('chat.markdownRenderer.openLinkFailed'));
    } catch {
      toast.error(t('chat.markdownRenderer.openLinkFailed'));
    }
  }

  async function handleCopyLink(): Promise<void> {
    const target = state;
    setState(null);
    if (!target) return;
    try {
      await navigator.clipboard.writeText(target.url);
      toast.success(t('chat.markdownRenderer.linkCopied'));
    } catch {
      toast.error(t('chat.media.copyFailed'));
    }
  }

  const menu = (
    <DropdownMenu
      open={state !== null}
      onOpenChange={(open) => {
        if (!open) setState(null);
      }}
    >
      <DropdownMenuFixedAnchor x={state?.x ?? 0} y={state?.y ?? 0} />
      <DropdownMenuContent
        align="start"
        sideOffset={2}
        onClick={(e) => e.stopPropagation()}
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          if (triggerRef.current?.isConnected) triggerRef.current.focus({ preventScroll: true });
        }}
      >
        {sidebarTargetSessionId ? (
          <DropdownMenuItem onClick={handleOpenInSidebar}>
            <PanelRight className="mr-2 h-4 w-4" />
            {t('chat.markdownRenderer.openInSidebarBrowser')}
          </DropdownMenuItem>
        ) : null}
        <DropdownMenuItem onClick={handleOpenInDefaultBrowser}>
          <Globe className="mr-2 h-4 w-4" />
          {t('chat.markdownRenderer.openInDefaultBrowser')}
          <DropdownMenuShortcut aria-hidden>
            {t('chat.markdownRenderer.shiftClick')}
          </DropdownMenuShortcut>
        </DropdownMenuItem>
        {sessionId && pr ? (
          <DropdownMenuItem onClick={handleAddPr} disabled={alreadyAdded || busy}>
            <GitPullRequest className="mr-2 h-4 w-4" />
            {t(
              alreadyAdded
                ? inHeader
                  ? 'chat.markdownRenderer.prAlreadyInHeader'
                  : 'chat.markdownRenderer.prAssociatedNotInHeader'
                : 'chat.markdownRenderer.addPrToHeader',
            )}
          </DropdownMenuItem>
        ) : null}
        <DropdownMenuSeparator />
        <DropdownMenuItem onClick={handleCopyLink}>
          <Link2 className="mr-2 h-4 w-4" />
          {t('chat.markdownRenderer.copyLink')}
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );

  return { openAt, onContextMenu, menu };
}

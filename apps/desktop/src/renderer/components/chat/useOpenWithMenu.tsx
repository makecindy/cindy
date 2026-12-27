import { useRef, useState, type ReactElement, type MouseEvent } from 'react';
import { GitPullRequest, Globe, Link2, PanelRight } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { readLocalSessionInFlight } from '@/lib/localSessionReadFlight';

import { MAX_STATUS_QUERIES, parseSessionPrUrl, prStatusKey } from '@cindy/maker-shared';
import { usePrActions, usePrRefsForSession } from '@/contexts/PrRefsContext';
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
import { isBotGroupSidebarSessionId } from '@/features/bots/botGroupSidebarSession';
import { usePrLinkAdd } from './PrLinkAddScope';
import { activePrRefs, resolvePrHeaderPlacement } from './prHeaderPlacement';
import { linkMenuPosition } from './linkInteraction';
import { useChatSessionFile } from './ChatSessionFileContext';
import { openInSidebar } from './messageLinkActions';
import { resolveTaskWebUrl } from './taskWebLink';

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
  const fileCtx = useChatSessionFile();
  const resolveUrl = (url: string) =>
    resolveTaskWebUrl(url, { origin: fileCtx.origin, sessionId: sessionId ?? fileCtx.sessionId }, t);
  const prRefSessionId =
    sessionId && !isBotGroupSidebarSessionId(sessionId) ? sessionId : undefined;
  const triggerRef = useRef<HTMLElement | null>(null);
  const refs = usePrRefsForSession(prRefSessionId ?? '');
  const { invalidateRemotePrRefs, statusSource } = usePrActions();
  const pr = state ? parseSessionPrUrl(state.url) : null;
  const { busy, begin } = usePrLinkAdd(prRefSessionId, pr ? prStatusKey(pr) : undefined);
  const activeRefs = activePrRefs(refs);
  const associatedIndex = pr
    ? activeRefs.findIndex((ref) => prStatusKey(ref) === prStatusKey(pr))
    : -1;
  const alreadyAdded = associatedIndex >= 0;
  const inHeader = alreadyAdded && associatedIndex < MAX_STATUS_QUERIES;

  async function handleAddPr(): Promise<void> {
    if (
      !prRefSessionId ||
      !pr ||
      alreadyAdded ||
      state?.sessionId !== prRefSessionId ||
      !isDataOwnerGenerationCurrent(state.owner)
    )
      return;
    const requestSessionId = prRefSessionId;
    const owner = state.owner;
    const input = { sessionId: requestSessionId, action: 'add' as const, url: pr.url };
    const request = begin(prStatusKey(pr));
    if (!request) return;
    const current = () => !request.signal.aborted && isDataOwnerGenerationCurrent(owner);
    setState(null);
    try {
      let session = sessionsStore.findById(requestSessionId);
      let deviceId = session?.deviceLinkDeviceId ?? getStickySessionDeviceId(requestSessionId);
      if (!deviceId && !session) {
        session = await readLocalSessionInFlight(requestSessionId);
        if (!session) throw new Error('Task unavailable');
        deviceId = session.deviceLinkDeviceId ?? getStickySessionDeviceId(requestSessionId);
      }
      if (!current()) return;
      const beforeAdd = statusSource.getRawRefs(requestSessionId);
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
      if (!current()) return;
      if (!Array.isArray(result)) {
        toast.success(t('chat.markdownRenderer.prSaved'));
        return;
      }
      const key = prStatusKey(pr);
      const addedMessage = t('chat.markdownRenderer.prAddedToHeader');
      const savedMessage = t('chat.markdownRenderer.prSavedNotInHeader');
      let awaitingRefresh = true;
      const readPlacement = () => {
        const latest = statusSource.getRawRefs(requestSessionId);
        if (latest !== beforeAdd) awaitingRefresh = false;
        return resolvePrHeaderPlacement(
          activePrRefs(awaitingRefresh ? result : latest),
          key,
          statusSource.getSuccessfulStatusesForSession(requestSessionId),
        );
      };
      const placement = readPlacement();
      if (placement === 'visible') {
        toast.success(addedMessage);
      } else if (placement === 'hidden') {
        toast.info(savedMessage);
      } else {
        await new Promise<void>((resolve) => {
          const finish = () => {
            unsubscribe();
            request.signal.removeEventListener('abort', finish);
            resolve();
          };
          const unsubscribe = statusSource.subscribe(() => {
            if (!current()) return finish();
            const next = readPlacement();
            if (next === 'unknown') return;
            finish();
            toast.update(id, next === 'visible' ? addedMessage : savedMessage, {
              variant: next === 'visible' ? 'success' : 'info',
              duration: 2000,
            });
          });
          const id = toast.info(t('chat.markdownRenderer.prAssociated'), { onClose: finish });
          request.signal.addEventListener('abort', finish, { once: true });
        });
      }
    } catch (error) {
      if (!current()) return;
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
      request.finish();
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
    const url = await resolveUrl(target.url);
    if (url !== null) await openInSidebar(sidebarTargetSessionId, url, t);
  }

  async function handleOpenInDefaultBrowser(): Promise<void> {
    const target = state;
    setState(null);
    if (!target) return;
    try {
      const url = await resolveUrl(target.url);
      if (url === null) return;
      const res = await window.electronAPI.openExternal(url);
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
        {prRefSessionId && pr ? (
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

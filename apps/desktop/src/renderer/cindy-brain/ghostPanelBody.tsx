import { DownloadImageMenuItem } from '@/components/chat/DownloadImageMenuItem';
import { Button } from '@/components/ui/button';
import { ErrorNotice } from '@/components/ui/error-notice';
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { Copy, FolderOpen } from 'lucide-react';
import type { ContextMenuEvent, WebviewTag } from 'electron';

import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { createLogger } from '@/lib/logger';
import { toast } from '@/lib/toast';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent } from '@/contexts/dataOwnerGeneration';
import { extractIpcError } from '@/utils/ipcError';
import { ghostInstallErrorKey } from './installErrorKey';
import { trackIndependentPluginView } from './pluginViewUsage';

import { GHOST_SCHEME, ghostInstallApprovalToken, type InstalledGhost } from '../../shared/ghost';
import { pickGhostPanelMediaUri } from '../../shared/ghostPanelMedia';
import {
  appendGhostPanelSlotToken,
  ghostPanelSlotScopeFromUrl,
  installedGhostStoragePart,
  installedGhostWebviewPartitionClaim,
} from '../../shared/pluginIdentity';
import { buildGhostMainViewThemeCss, createGhostThemeInjector, observeHostTheme } from './ghostPanelTheme';
import {
  clearGhostUnread,
  useElementVisible,
  useGhostUnread,
  useHostWindowForeground,
} from './ghostUnreadStore';

const log = createLogger('GhostWebview');

let nextPanelSlotRequestSeq = 0;

type WebviewCloseReason = 'unmount' | 'reload' | 'crash';

function toWebviewCloseReason(crashed: boolean, unmounting: boolean): WebviewCloseReason {
  if (crashed) return 'crash';
  return unmounting ? 'unmount' : 'reload';
}

export function GhostPanelError({
  ghost,
  state,
  onReload,
}: {
  ghost: Pick<InstalledGhost, 'manifest' | 'dir' | 'namespace'> & Partial<Pick<InstalledGhost, 'approval'>>;
  state: string;
  onReload?: () => void;
}): ReactNode {
  const { t } = useTranslation();
  const { manifest } = ghost;
  const instanceId = installedGhostStoragePart(ghost);
  const reload =
    onReload ?? (() => void window.electronAPI.ghosts.reload(instanceId).catch(() => {}));
  return (
    <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 p-4">
      <ErrorNotice className="w-full" message={t(
          state === 'fused'
            ? 'settings.ghosts.panelError.fused'
            : 'settings.ghosts.panelError.crashed',
        )} actions={<>
        <Button variant="secondary" size="sm" compact
          type="button"
          onClick={reload}
        >
          {t('settings.ghosts.panelError.reload')}
        </Button>
        <Button
          variant="secondary"
          size="sm"
          compact
          type="button"
          onClick={() => {
            const owner = getDataOwnerGeneration();
            void window.electronAPI.ghosts.setEnabled(instanceId, false, ghostInstallApprovalToken(ghost.approval))
              .catch(error => {
                const code = extractIpcError(error)?.code;
                if (code === 'GHOST_RESTART_REQUIRED' && isDataOwnerGenerationCurrent(owner)) {
                  toast.error(t(ghostInstallErrorKey(code)));
                }
              });
          }}
        >
          {t('settings.ghosts.panelError.close')}
        </Button>
      </>} />
    </div>
  );
}

export interface GhostPanelMediaMenuState {
  x: number;
  y: number;
  url: string;
  kind: 'image' | 'video';
}

export function GhostPanelMediaMenu({
  menu,
  onClose,
}: {
  menu: GhostPanelMediaMenuState;
  onClose: () => void;
}): ReactNode {
  const { t } = useTranslation();

  async function handleCopy(): Promise<void> {
    const res = await window.electronAPI.copyMediaToClipboard({ url: menu.url });
    if (res.success) {
      toast.success(t(menu.kind === 'video' ? 'chat.media.videoCopied' : 'chat.media.imageCopied'));
    } else {
      toast.error(res.error ?? t('chat.media.copyFailed'));
    }
    onClose();
  }

  async function handleReveal(): Promise<void> {
    const res = await window.electronAPI.showItemInFolder({ url: menu.url });
    if (!res.success) {
      toast.error(res.error ?? t('chat.media.openFolderFailed'));
    }
    onClose();
  }

  return (
    <DropdownMenu
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DropdownMenuTrigger asChild>
        <span
          aria-hidden
          style={{
            position: 'fixed',
            left: menu.x,
            top: menu.y,
            width: 0,
            height: 0,
            pointerEvents: 'none',
          }}
        />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" sideOffset={2}>
        {menu.kind === 'image' && <DownloadImageMenuItem src={menu.url} />}
        <DropdownMenuItem onClick={handleCopy}>
          <Copy className="mr-2 h-4 w-4" />
          {t(menu.kind === 'video' ? 'chat.media.copyVideo' : 'chat.media.copyImage')}
        </DropdownMenuItem>
        <DropdownMenuItem onClick={handleReveal}>
          <FolderOpen className="mr-2 h-4 w-4" />
          {t(menu.kind === 'video' ? 'chat.media.revealVideo' : 'chat.media.revealImage')}
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

export function GhostWebviewBody({
  ghost,
  html,
  query,
  wallpaperCanvas = false,
  active = true,
  allowMultiple = false,
  onHostNode,
}: {
  ghost: Pick<InstalledGhost, 'manifest' | 'dir' | 'namespace'> & Partial<Pick<InstalledGhost, 'approval'>>;
  html: string | undefined;
  query?: string;
  wallpaperCanvas?: boolean;
  active?: boolean;
  allowMultiple?: boolean;
  onHostNode?: (node: HTMLDivElement | null) => void;
}): ReactNode {
  const { manifest } = ghost;
  const instanceId = installedGhostStoragePart(ghost);
  const approvalToken = ghostInstallApprovalToken(ghost.approval);
  const [crashed, setCrashed] = useState(false);
  const partitionClaim = installedGhostWebviewPartitionClaim(ghost);
  const [generation, setGeneration] = useState(0);
  const [mediaMenu, setMediaMenu] = useState<GhostPanelMediaMenuState | null>(null);

  const menuSession = useRef<symbol | null>(null);
  useLayoutEffect(() => {
    if (!active) {
      setMediaMenu(null);
      return;
    }
    menuSession.current = Symbol();
    return () => { menuSession.current = null; };
  }, [active]);

  const [librarySwapping, setLibrarySwapping] = useState(false);
  useEffect(() => window.electronAPI?.ghosts?.onLibraryReplaced?.((payload) => {
    if (payload?.id !== instanceId) return;
    if (payload.phase === 'start') {
      setLibrarySwapping(true);
      return;
    }
    setLibrarySwapping(false);
    setGeneration((value) => value + 1);
  }), [instanceId]);
  const unmountingRef = useRef(false);
  const crashMarkedRef = useRef(false);
  useEffect(() => {
    unmountingRef.current = false;
    return () => {
      unmountingRef.current = true;
    };
  }, []);
  const hostRef = useRef<HTMLDivElement | null>(null);
  const setHostNode = useCallback(
    (el: HTMLDivElement | null) => {
      hostRef.current = el;
      onHostNode?.(el);
    },
    [onHostNode],
  );

  useEffect(() => {
    if (crashed || !html || librarySwapping) return;
    const host = hostRef.current;
    if (!host) return;
    let disposed = false;
    let cleanupWebview: (() => void) | null = null;
    const targetSrc = `${GHOST_SCHEME}://${manifest.id}/${html}${query ? `?${query}` : ''}`;

    const mountWebview = (slotToken?: string): (() => void) => {
      crashMarkedRef.current = false;
      const webview = document.createElement('webview') as WebviewTag;
      webview.setAttribute('partition', partitionClaim);
      webview.setAttribute(
        'src',
        slotToken ? appendGhostPanelSlotToken(targetSrc, slotToken) : targetSrc,
      );
      webview.setAttribute('style', 'display:flex;flex:1 1 auto;width:100%;height:100%;');
      let themeTimer: ReturnType<typeof setTimeout> | null = null;
      const injector = createGhostThemeInjector(webview, wallpaperCanvas ? buildGhostMainViewThemeCss : undefined);
      const scheduleInjectTheme = () => {
        if (themeTimer !== null) return;
        themeTimer = setTimeout(() => {
          themeTimer = null;
          if (!disposed) injector.inject();
        }, 50);
      };
      const onDomReady = () => injector.onDomReady();
      const onGone = () => {
        if (disposed) return;
        crashMarkedRef.current = true;
        setCrashed(true);
      };
      const onFailLoad = (event: Electron.DidFailLoadEvent) => {
        if (disposed || event.errorCode === -3 || !event.isMainFrame) return;
        crashMarkedRef.current = true;
        setCrashed(true);
      };
      const onContextMenu = (e: ContextMenuEvent) => {
        const session = menuSession.current;
        if (!session) return;
        const uri = pickGhostPanelMediaUri(e.params, manifest.id);
        if (!uri) return;
        const pos = { x: e.params.x, y: e.params.y };
        void window.electronAPI.ghosts.resolvePanelMedia(uri, 'menu', instanceId).then(
          ({ url, kind }) => {
            if (disposed || menuSession.current !== session) return;
            const focused = document.activeElement;
            if (focused instanceof HTMLElement) focused.blur();
            setMediaMenu({ ...pos, url, kind: kind ?? 'image' });
          },
          () => {
          },
        );
      };
      webview.addEventListener('dom-ready', onDomReady);
      webview.addEventListener('render-process-gone', onGone);
      webview.addEventListener('did-fail-load', onFailLoad);
      webview.addEventListener('context-menu', onContextMenu);
      const unobserveTheme = observeHostTheme(scheduleInjectTheme);
      host.appendChild(webview);
      const createdAt = Date.now();
      log.info('webview created', { instanceId });
      return () => {
        const reason = toWebviewCloseReason(crashMarkedRef.current, unmountingRef.current);
        crashMarkedRef.current = false;
        log.info('webview destroyed', { instanceId, aliveMs: Date.now() - createdAt, reason });
        injector.dispose();
        if (themeTimer !== null) clearTimeout(themeTimer);
        unobserveTheme();
        webview.removeEventListener('dom-ready', onDomReady);
        webview.removeEventListener('render-process-gone', onGone);
        webview.removeEventListener('did-fail-load', onFailLoad);
        webview.removeEventListener('context-menu', onContextMenu);
        webview.remove();
        setMediaMenu(null);
      };
    };

    const acquirePanelSlot = window.electronAPI?.ghosts?.acquirePanelSlot;
    const releasePanelSlot = window.electronAPI?.ghosts?.releasePanelSlot;
    if (allowMultiple || !acquirePanelSlot) {
      const release = trackIndependentPluginView(instanceId);
      cleanupWebview = mountWebview();
      return () => {
        disposed = true;
        cleanupWebview?.();
        release?.();
        cleanupWebview = null;
      };
    }

    const requestId = `panel-slot-${++nextPanelSlotRequestSeq}`;
    const slotScope = ghostPanelSlotScopeFromUrl(targetSrc);
    let acquiredToken: string | null = null;
    const releasedIds = new Set<string>();
    const releaseId = (id: string) => {
      if (releasedIds.has(id)) return;
      releasedIds.add(id);
      void releasePanelSlot?.(instanceId, id, slotScope)?.catch?.(() => {});
    };

    void acquirePanelSlot(instanceId, requestId, slotScope).then(
      (lease) => {
        if (disposed) {
          if (lease?.acquired && lease.token) releaseId(lease.token);
          return;
        }
        if (!lease?.acquired || !lease.token) {
          setCrashed(true);
          return;
        }
        if (!host.isConnected) {
          releaseId(lease.token);
          return;
        }
        acquiredToken = lease.token;
        cleanupWebview = mountWebview(lease.token);
      },
      (err) => {
        if (disposed) return;
        log.warn('acquire panel slot failed', {
          instanceId,
          error: err instanceof Error ? err.message : String(err),
        });
        setCrashed(true);
      },
    );

    return () => {
      disposed = true;
      cleanupWebview?.();
      cleanupWebview = null;
      if (acquiredToken) {
        releaseId(acquiredToken);
      } else {
        releaseId(requestId);
      }
    };
  }, [allowMultiple, crashed, generation, librarySwapping, instanceId, approvalToken, partitionClaim, manifest.id, manifest.version, manifest.resolvedLocale, html, query, wallpaperCanvas]);

  if (crashed) {
    return (
      <GhostPanelError
        ghost={ghost}
        state="crashed"
        onReload={() => {
          setGeneration((g) => g + 1);
          setCrashed(false);
        }}
      />
    );
  }
  return (
    <>
      <div ref={setHostNode} data-ghost-webview className="flex min-h-0 flex-1" />
      {active && mediaMenu ? (
        <GhostPanelMediaMenu menu={mediaMenu} onClose={() => setMediaMenu(null)} />
      ) : null}
    </>
  );
}

export function GhostChipPanelBody({
  ghost,
  active = true,
}: {
  ghost: Pick<InstalledGhost, 'manifest' | 'dir' | 'namespace'> & Partial<Pick<InstalledGhost, 'approval'>>;
  active?: boolean;
}): ReactNode {
  const { manifest } = ghost;
  const unreadId = installedGhostStoragePart(ghost);
  const unread = useGhostUnread(unreadId);
  const foreground = useHostWindowForeground();
  const { ref: observeHost, visible } = useElementVisible();
  useEffect(() => {
    if (!unread || !foreground || !visible) return;
    clearGhostUnread(unreadId);
  }, [unreadId, unread, foreground, visible]);

  return (
    <GhostWebviewBody
      active={active}
      ghost={ghost}
      html={manifest.panel?.html}
      onHostNode={observeHost}
    />
  );
}

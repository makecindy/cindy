import { Button } from '@/components/ui/button';
import { ErrorNotice } from '@/components/ui/error-notice';
import { Spinner } from '@/components/ui/spinner';
import { Fragment, useEffect, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { LayoutGrid, MoonStar } from 'lucide-react';
import type { WebviewTag } from 'electron';
import { AddRemoteProjectDialog } from '@/components/new-chat/AddRemoteProjectDialog';
import type { RemotePluginSettingsDirectory } from '../../shared/remotePluginSettings';

import { useAuth } from '@/contexts/AuthContext';
import { useWindowShown } from '@/hooks/useWindowVisible';
import {
  getDataOwnerGeneration,
  isDataOwnerGenerationCurrent,
  isDataOwnerPushCurrent,
} from '@/contexts/dataOwnerGeneration';
import { cn } from '@/lib/utils';
import { invokeWebviewAsync } from '@/lib/webviewCall';
import { GHOST_SCHEME, ghostInstallApprovalToken, type InstalledGhost } from '../../shared/ghost';
import { getGhostGithubReleaseRepository } from '@cindy/plugin-protocol';
import { GithubPluginReleaseSettings } from './GithubPluginReleaseSettings';
import { trackIndependentPluginView } from './pluginViewUsage';
import {
  installedGhostLogicalIdentity,
  installedGhostStoragePart,
  installedGhostWebviewPartitionClaim,
  pluginStoragePart,
} from '../../shared/pluginIdentity';
import {
  buildGhostPluginSettingsThemeCss,
  buildGhostSettingsThemeCss,
  createGhostThemeInjector,
  observeHostTheme,
} from './ghostPanelTheme';
import {
  GHOST_SETTINGS_HEIGHT_MIN,
  GHOST_SETTINGS_HEIGHT_MAX,
  loadGhostSettingsHeight,
  saveGhostSettingsHeight,
} from './ghostSettingsHeight';

const AUTO_HEIGHT_PLACEHOLDER = 160;
const AUTO_HEIGHT_MIN = GHOST_SETTINGS_HEIGHT_MIN;
const AUTO_HEIGHT_MAX = GHOST_SETTINGS_HEIGHT_MAX;

const RESPONSIVE_GUEST_CSS =
  'html,body{width:100%!important;max-width:100%!important;overflow-x:hidden!important;}*,*::before,*::after{box-sizing:border-box!important;min-width:0!important;max-width:100%!important;}';
const RESPONSIVE_STYLE_SCRIPT = `(function(){if(document.getElementById('__xdt_settings_w'))return;var s=document.createElement('style');s.id='__xdt_settings_w';s.textContent=${JSON.stringify(RESPONSIVE_GUEST_CSS)};(document.head||document.documentElement).appendChild(s)})()`;
const AUTO_HEIGHT_GUEST_CSS = 'html,body{height:auto !important;min-height:0 !important;}';
const AUTO_HEIGHT_STYLE_SCRIPT = `(function(){if(document.getElementById('__xdt_auto_h'))return;var s=document.createElement('style');s.id='__xdt_auto_h';s.textContent=${JSON.stringify(AUTO_HEIGHT_GUEST_CSS)};(document.head||document.documentElement).appendChild(s)})()`;
const HOST_ACCOUNT_GUEST_CSS =
  '#legacy-account,#host-account,body>.label-row,body>.hint,#test{display:none!important}';
const HOST_ACCOUNT_STYLE_SCRIPT = `(function(){if(document.getElementById('__xdt_host_account'))return;var s=document.createElement('style');s.id='__xdt_host_account';s.textContent=${JSON.stringify(HOST_ACCOUNT_GUEST_CSS)};(document.head||document.documentElement).appendChild(s)})()`;

const AUTO_HEIGHT_MEASURE_SCRIPT = `(function(){var de=document.documentElement,b=document.body;if(!b)return de?de.scrollHeight:0;var sy=window.scrollY||(de?de.scrollTop:0)||0;var r=b.getBoundingClientRect();var bottom=r.bottom+(parseFloat(getComputedStyle(b).marginBottom)||0);var kids=b.children;for(var i=0;i<kids.length;i++){var kr=kids[i].getBoundingClientRect();if(kr.height<=0)continue;var kb=kr.bottom+(parseFloat(getComputedStyle(kids[i]).marginBottom)||0);if(kb>bottom)bottom=kb}var h=sy+bottom;if(de)de.style.overflowY=h>${AUTO_HEIGHT_MAX}?'auto':'hidden';return h})()`;

const GHOST_SETTINGS_RESIZE_PING = '__xdt_ghost_settings_resize__';

function AsleepHint({ appearance }: { appearance: 'settings' | 'plugin' }): ReactNode {
  const { t } = useTranslation();
  return (
    <div className="flex flex-col items-center gap-1.5 px-6 py-9">
      <MoonStar size={20} className="text-[var(--text-tertiary)]" />
      <p
        className={cn(
          'text-center text-[var(--text-tertiary)]',
          appearance === 'plugin' ? 'text-13 leading-5' : 'text-12',
        )}
      >
        {t('settings.ghosts.detail.customSlotAsleep')}
      </p>
    </div>
  );
}

type SettingsFailure = 'crashed' | 'unavailable';

const REMOTE_AUTO_REOPEN_DELAYS_MS = [1_000, 3_000, 10_000] as const;
const REMOTE_HEALTHY_RESET_MS = 60_000;

function RemoteReopening(): ReactNode {
  const { t } = useTranslation();
  return (
    <div
      role="status"
      className="flex items-center justify-center gap-2 px-6 py-9 text-13 text-[var(--text-tertiary)]"
    >
      <Spinner size={15} />
      <span>{t('settings.ghosts.remote.configurationLoading')}</span>
    </div>
  );
}

function SettingsIssue({
  failure,
  writeUnconfirmed,
  onReload,
}: {
  failure: SettingsFailure | null;
  writeUnconfirmed: boolean;
  onReload: () => void;
}): ReactNode {
  const { t } = useTranslation();
  const saveMessage = writeUnconfirmed ? t('settings.ghosts.remote.settingsWriteUnconfirmed') : undefined;
  return (
    <ErrorNotice
      className="m-4"
      message={failure === 'crashed' ? t('settings.ghosts.panelError.crashed')
        : failure === 'unavailable' ? t('settings.ghosts.remote.configurationReadFailed') : saveMessage}
      description={failure && saveMessage}
      role="status"
      actions={(
        <Button size="sm" compact type="button" onClick={onReload}>
          {t(failure === 'crashed' ? 'settings.ghosts.panelError.reload' : 'settings.ghosts.remote.refreshConfiguration')}
        </Button>
      )}
    />
  );
}

function SettingsWebviewBody({
  ghost,
  appearance,
  dataOwnerId,
  hostAccount = false,
  remoteDeviceId,
}: {
  ghost: InstalledGhost;
  appearance: 'settings' | 'plugin';
  dataOwnerId: string | null;
  hostAccount?: boolean;
  remoteDeviceId?: string;
}): ReactNode {
  const [failure, setFailure] = useState<SettingsFailure | null>(null);
  const [writeUnconfirmed, setWriteUnconfirmed] = useState(false);
  const [generation, setGeneration] = useState(0);
  const [autoReopens, setAutoReopens] = useState(0);
  const [showLoading, setShowLoading] = useState(false);
  const [directory, setDirectory] = useState<RemotePluginSettingsDirectory | null>(null);
  const windowShown = useWindowShown();
  const remoteView = useRef<string | null>(null);
  const answeredDirectory = useRef<string | null>(null);
  const { t } = useTranslation();
  const hostRef = useRef<HTMLDivElement | null>(null);
  const { manifest } = ghost;
  const settingsHeightKey =
    (remoteDeviceId ? remoteDeviceId + ':' : '') +
    pluginStoragePart(installedGhostLogicalIdentity(ghost));
  const instanceId = installedGhostStoragePart(ghost);
  const partitionClaim = installedGhostWebviewPartitionClaim(ghost);
  const approvalToken = ghostInstallApprovalToken(ghost.approval);
  const settingsHtml = manifest.settingsHtml;
  const fixedHeight = manifest.settingsHeight;
  const buildSettingsThemeCss =
    appearance === 'plugin' ? buildGhostPluginSettingsThemeCss : buildGhostSettingsThemeCss;
  const [autoHeight, setAutoHeight] = useState(
    () =>
      loadGhostSettingsHeight(dataOwnerId, settingsHeightKey, manifest.version) ??
      AUTO_HEIGHT_PLACEHOLDER,
  );

  useEffect(() => {
    if (failure || !settingsHtml) return;
    const host = hostRef.current;
    if (!host) return;
    const webview = document.createElement('webview') as WebviewTag;
    if (!remoteDeviceId) webview.setAttribute('partition', partitionClaim);
    webview.setAttribute('src', `${GHOST_SCHEME}://${manifest.id}/${settingsHtml}`);
    webview.setAttribute('style', 'display:flex;flex:1 1 auto;width:100%;height:100%;opacity:0;');
    let disposed = false;
    setShowLoading(false);
    const loadingTimer = setTimeout(() => { if (!disposed) setShowLoading(true); }, 300);
    let remoteViewId: string | undefined;
    let themeTimer: ReturnType<typeof setTimeout> | null = null;
    const measureTimers: Array<ReturnType<typeof setTimeout>> = [];
    let healthyTimer: ReturnType<typeof setTimeout> | undefined;
    const injector = createGhostThemeInjector(webview, buildSettingsThemeCss);
    const scheduleInjectTheme = () => {
      if (themeTimer !== null) return;
      themeTimer = setTimeout(() => {
        themeTimer = null;
        if (disposed) return;
        injector.inject();
      }, 50);
    };
    const reveal = () => {
      if (disposed) return;
      clearTimeout(loadingTimer);
      setShowLoading(false);
      webview.style.opacity = '1';
      if (remoteDeviceId && healthyTimer === undefined)
        healthyTimer = setTimeout(() => {
          if (!disposed) setAutoReopens(0);
        }, REMOTE_HEALTHY_RESET_MS);
    };
    const measure = () => {
      if (disposed || fixedHeight !== undefined) return;
      void invokeWebviewAsync(() => webview.executeJavaScript(AUTO_HEIGHT_MEASURE_SCRIPT))
        .then((h: unknown) => {
          if (disposed || typeof h !== 'number' || !Number.isFinite(h)) return;
          const clamped = Math.max(AUTO_HEIGHT_MIN, Math.min(AUTO_HEIGHT_MAX, Math.ceil(h)));
          saveGhostSettingsHeight(dataOwnerId, settingsHeightKey, manifest.version, clamped);
          setAutoHeight((cur) => (cur === clamped ? cur : clamped));
        })
        .catch(() => {})
        .then(reveal);
    };
    let resizeDebounce: ReturnType<typeof setTimeout> | null = null;
    const onConsoleMessage = (event: Electron.ConsoleMessageEvent) => {
      if (disposed || fixedHeight !== undefined) return;
      if (event.message !== GHOST_SETTINGS_RESIZE_PING) return;
      if (resizeDebounce !== null) return;
      resizeDebounce = setTimeout(() => {
        resizeDebounce = null;
        measure();
      }, 80);
    };
    const onDomReady = () => {
      injector.onDomReady();
      if (fixedHeight !== undefined) {
        void invokeWebviewAsync(() => webview.executeJavaScript('void 0')).then(reveal, reveal);
        return;
      }
      const prepareResponsiveLayout = invokeWebviewAsync(() =>
        webview.executeJavaScript(RESPONSIVE_STYLE_SCRIPT),
      )
        .then(() => {
          if (!hostAccount || manifest.id !== 'cindy-github') return;
          return invokeWebviewAsync(() =>
            webview.executeJavaScript(HOST_ACCOUNT_STYLE_SCRIPT),
          );
        })
        .catch(() => {});
      void prepareResponsiveLayout
        .then(() => invokeWebviewAsync(() => webview.executeJavaScript(AUTO_HEIGHT_STYLE_SCRIPT)))
        .catch(() => {})
        .then(measure);
      measureTimers.push(setTimeout(measure, 250), setTimeout(measure, 1000));
      void invokeWebviewAsync(() =>
        webview.executeJavaScript(
          `(function(){if(window.__xdtGhostResizeObserver)return;try{var o=new ResizeObserver(function(){console.log(${JSON.stringify(GHOST_SETTINGS_RESIZE_PING)})});o.observe(document.body);window.__xdtGhostResizeObserver=o}catch(e){}})()`,
        ),
      ).catch(() => {});
    };
    const onGone = (event: Electron.RenderProcessGoneEvent) => {
      if (disposed) return;
      const cleanRemoteExit = remoteDeviceId && event.details?.reason === 'clean-exit';
      setFailure((previous) => previous ?? (cleanRemoteExit ? 'unavailable' : 'crashed'));
    };
    const onFailLoad = (event: Electron.DidFailLoadEvent) => {
      if (remoteDeviceId && !disposed && event.isMainFrame && event.errorCode !== -3)
        setFailure((previous) => previous ?? 'unavailable');
    };
    webview.addEventListener('dom-ready', onDomReady);
    webview.addEventListener('console-message', onConsoleMessage);
    webview.addEventListener('render-process-gone', onGone);
    if (remoteDeviceId) webview.addEventListener('did-fail-load', onFailLoad);
    const unobserveTheme = observeHostTheme(scheduleInjectTheme);
    const unsubscribeDirectory = remoteDeviceId
      ? window.electronAPI.ghosts.onRemoteSettingsDirectory((value) => {
          if (
            !disposed &&
            value.viewId === remoteViewId &&
            value.request.expiresAt > Date.now() &&
            value.request.id !== answeredDirectory.current
          )
            setDirectory((previous) =>
              previous?.request.id === value.request.id ? previous : value,
            );
        })
      : undefined;
    const ownerGeneration = getDataOwnerGeneration();
    const unsubscribeStatus = remoteDeviceId
      ? window.electronAPI.ghosts.onRemoteSettingsStatus((value, ownerStamp) => {
          if (
            disposed ||
            value.viewId !== remoteViewId ||
            !isDataOwnerGenerationCurrent(ownerGeneration) ||
            !isDataOwnerPushCurrent(ownerStamp)
          ) return;
          if (value.status === 'write-unconfirmed') setWriteUnconfirmed(true);
          if (value.status === 'unavailable') setFailure((previous) => previous ?? 'unavailable');
        })
      : undefined;
    if (remoteDeviceId) {
      void window.electronAPI.ghosts
        .openRemoteSettings({
          deviceId: remoteDeviceId,
          instanceId,
          expectedInstalledApproval: approvalToken,
        })
        .then((view) => {
          if (disposed) {
            void window.electronAPI.ghosts.closeRemoteSettings(view.id).catch(() => {});
            return;
          }
          remoteViewId = view.id;
          remoteView.current = view.id;
          webview.setAttribute('partition', view.partition);
          webview.setAttribute('src', view.src);
          host.appendChild(webview);
        })
        .catch(() => {
          if (!disposed) setFailure('unavailable');
        });
    } else host.appendChild(webview);
    const release = remoteDeviceId ? undefined : trackIndependentPluginView(instanceId);
    return () => {
      disposed = true;
      remoteView.current = null;
      unsubscribeDirectory?.();
      unsubscribeStatus?.();
      injector.dispose();
      clearTimeout(loadingTimer);
      if (themeTimer !== null) clearTimeout(themeTimer);
      for (const timer of measureTimers) clearTimeout(timer);
      clearTimeout(healthyTimer);
      unobserveTheme();
      if (resizeDebounce !== null) clearTimeout(resizeDebounce);
      webview.removeEventListener('dom-ready', onDomReady);
      webview.removeEventListener('console-message', onConsoleMessage);
      webview.removeEventListener('render-process-gone', onGone);
      if (remoteDeviceId) webview.removeEventListener('did-fail-load', onFailLoad);
      webview.remove();
      release?.();
      if (remoteViewId)
        void window.electronAPI.ghosts.closeRemoteSettings(remoteViewId).catch(() => {});
    };
  }, [
    failure,
    generation,
    manifest.id,
    manifest.version,
    manifest.resolvedLocale,
    settingsHtml,
    fixedHeight,
    dataOwnerId,
    partitionClaim,
    settingsHeightKey,
    approvalToken,
    hostAccount,
    remoteDeviceId,
    instanceId,
  ]);
  useEffect(() => {
    if (!directory) return;
    const timer = setTimeout(
      () => setDirectory((previous) => (previous === directory ? null : previous)),
      Math.max(0, directory.request.expiresAt - Date.now()),
    );
    return () => clearTimeout(timer);
  }, [directory]);
  const autoReopening =
    failure === 'unavailable' &&
    !!remoteDeviceId &&
    !writeUnconfirmed &&
    autoReopens < REMOTE_AUTO_REOPEN_DELAYS_MS.length;
  useEffect(() => {
    if (!autoReopening || !windowShown) return;
    const timer = setTimeout(() => {
      setAutoReopens((count) => count + 1);
      setGeneration((g) => g + 1);
      setFailure(null);
    }, REMOTE_AUTO_REOPEN_DELAYS_MS[autoReopens]);
    return () => clearTimeout(timer);
  }, [autoReopening, autoReopens, windowShown]);

  const issue = (failure || writeUnconfirmed) && (
    <SettingsIssue
      failure={failure}
      writeUnconfirmed={writeUnconfirmed}
      onReload={() => {
        setAutoReopens(0);
        setGeneration((g) => g + 1);
        setFailure(null);
        setWriteUnconfirmed(false);
      }}
    />
  );
  if (failure) return autoReopening ? <RemoteReopening /> : issue;
  const answerDirectory = async (path: string | null) => {
    if (directory?.request.id === answeredDirectory.current) return;
    if (!directory || remoteView.current !== directory.viewId)
      throw new Error('PLUGIN_PAGE_CLOSED');
    answeredDirectory.current = directory.request.id;
    try {
      await window.electronAPI.ghosts.answerRemoteSettingsDirectory({
        viewId: directory.viewId,
        requestId: directory.request.id,
        path,
      });
      setDirectory((previous) => (previous === directory ? null : previous));
    } catch (error) {
      answeredDirectory.current = null;
      throw error;
    }
  };
  return (
    <>
      {issue}
      <div
        ref={hostRef}
        data-ghost-webview
        className={cn(
          'relative flex w-full min-w-0 max-w-full',
          fixedHeight === undefined && 'overflow-hidden',
        )}
        style={{ height: fixedHeight ?? autoHeight }}
      >
        {showLoading ? <div role="status" className="pointer-events-none absolute inset-0 flex items-center justify-center gap-2 text-13 text-[var(--text-tertiary)]">
          <Spinner size={15} /><span>{t('ccAgent.common.loading')}</span>
        </div> : null}
      </div>
      {directory && directory.viewId === remoteView.current && remoteDeviceId && (
        <AddRemoteProjectDialog
          open
          initialDeviceId={remoteDeviceId}
          fixedDeviceId={remoteDeviceId}
          title={t('settings.ghosts.pick.dialogMessage', { name: manifest.name })}
          confirmText={t('settings.ghosts.pick.dialogTitle')}
          errorText={t('settings.ghosts.errors.generic')}
          onOpenChange={(open) => {
            if (!open) void answerDirectory(null).catch(() => setDirectory(null));
          }}
          onProjectAdded={async (target) => {
            if (target.kind !== 'device-link' || target.deviceId !== remoteDeviceId)
              throw new Error('PLUGIN_PAGE_CLOSED');
            await answerDirectory(target.path);
          }}
        />
      )}
    </>
  );
}

export function GhostSettingsWebview({
  ghost,
  title,
  appearance = 'settings',
  account,
  reloadKey = 0,
  remoteDeviceId,
}: {
  ghost: InstalledGhost;
  title?: string;
  appearance?: 'settings' | 'plugin';
  account?: ReactNode;
  reloadKey?: number;
  remoteDeviceId?: string;
}): ReactNode {
  const { t } = useTranslation();
  const { mode, dataOwnerId } = useAuth();
  const ownerKey = `${mode}:${dataOwnerId ?? ''}`;
  const { manifest } = ghost;
  const settingsHeightKey =
    (remoteDeviceId ? remoteDeviceId + ':' : '') +
    pluginStoragePart(installedGhostLogicalIdentity(ghost));
  if (!manifest.settingsHtml) return null;
  const releaseRepository = getGhostGithubReleaseRepository(manifest);
  return (
    <div
      className="flex min-w-0 max-w-full flex-col gap-3 rounded-xl border border-[var(--settings-theme-card-border)] bg-[var(--settings-theme-card-bg)] px-5 py-4"
    >
      {!account && (
        <div className="flex items-center gap-2">
          <LayoutGrid size={14} className="text-[var(--text-tertiary)]" />
          <p
            className={cn(
              'font-medium text-[var(--text-primary)]',
              appearance === 'plugin' ? 'text-14 leading-[1.571]' : 'text-13',
            )}
          >
            {title ?? t('settings.ghosts.detail.customSlotTitle')}
          </p>
        </div>
      )}
      {!remoteDeviceId && ghost.namespace === 'local' && ghost.namespaceState === 'confirmed' &&
        releaseRepository && (
          <GithubPluginReleaseSettings
            key={JSON.stringify([ownerKey, installedGhostStoragePart(ghost), releaseRepository])}
            ghost={ghost}
            repository={releaseRepository}
          />
        )}
      {ghost.enabled && <Fragment key={`account:${ownerKey}`}>{account}</Fragment>}
      {ghost.enabled && account ? (
        <div
          key={`settings:${ownerKey}`}
          className="flex min-w-0 max-w-full flex-col gap-3 border-t border-[var(--border-default)] pt-3"
        >
          <SettingsWebviewBody
            key={JSON.stringify([ownerKey, settingsHeightKey, manifest.version, reloadKey])}
            ghost={ghost}
            appearance={appearance}
            dataOwnerId={dataOwnerId}
            hostAccount
            remoteDeviceId={remoteDeviceId}
          />
        </div>
      ) : ghost.enabled ? (
        <SettingsWebviewBody
          key={JSON.stringify([ownerKey, settingsHeightKey, manifest.version, reloadKey])}
          ghost={ghost}
          appearance={appearance}
          dataOwnerId={dataOwnerId}
          remoteDeviceId={remoteDeviceId}
        />
      ) : (
        <AsleepHint appearance={appearance} />
      )}
    </div>
  );
}

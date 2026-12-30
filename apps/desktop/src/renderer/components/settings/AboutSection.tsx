import { aboutSettings } from './AboutSection.settings-search';

import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { ChevronRight, ExternalLink, RefreshCw, Users } from 'lucide-react';
import {
  officialCommunityGroupAddress,
  officialCommunityGroupShareUrl,
} from '@cindy/maker-shared/official-community-group';

import { cn } from '@/lib/utils';
import { toast } from '@/lib/toast';
import {
  checkForUpdateWithToast,
  isSameVersionAppUpdate,
  readyUpdateWarningKey,
} from '@/lib/checkForUpdateWithToast';
import { Switch } from '@/components/ui/switch';
import { Select } from '@/components/ui/select';
import { Button } from '@/components/ui/button';
import { DownloadMeter, downloadPercentLabel } from '@/components/ui/download-meter';
import { Spinner } from '@/components/ui/spinner';
import {
  buildAutoUpdateWindowOptions,
  deserializeAutoUpdateWindow,
  serializeAutoUpdateWindow,
} from '@/features/device-link/autoUpdateWindowOptions';
import {
  SETTINGS_HINT,
  SettingsBlock,
  SettingsCard,
  SettingsField,
  SettingsRow,
  SettingsSection,
} from '@/components/ui/settings-rows';
import { useConfirmDialog } from '@/components/ui/confirm-dialog-provider';
import { DropdownMenuItem, DropdownMenuSeparator } from '@/components/ui/dropdown-menu';
import { useExperimentalFlag } from '@/hooks/useExperimentalFeatures';
import { useAutoUpdateSettings } from '@/hooks/useAutoUpdateSettings';
import { useUpdateStatus } from '@/hooks/useUpdateStatus';
import { useAnalyticsSettings } from '@/hooks/useAnalyticsSettings';
import { useLogUploadSettings } from '@/hooks/useLogUploadSettings';
import { useStructuredDiagnosticsStatus } from '@/hooks/useStructuredDiagnosticsStatus';
import { OpenLogsRow, UploadLogsRow } from '@/components/log-support/LogSupportActions';
import type { AutoUpdateWindow } from '@cindy/device-link';
import { useOptionalAuthUser } from '@/contexts/AuthContext';
import { requestPublicGroup } from '@/features/bots/chatInviteQueue';
import { createLogger } from '@/lib/logger';
import { isSecondaryWindow } from '@/lib/secondaryWindow';
import { extractIpcError } from '@/utils/ipcError';
import { PiKernelVersionRow } from './PiKernelVersionRow';
import {
  HARNESS_MENU_ITEM_CLASS,
  HarnessMenuFootnote,
  HarnessVersionMenuItem,
  HarnessVersionMenuRow,
} from './HarnessVersionMenuRow';
import {
  DefaultOverrideControls,
  withDefaultOverride,
  type DefaultOverrideReset,
} from './DefaultOverrideControls';
import { CURRENT_CINDY_REGION } from '../../../shared/brandRegion';
import { LEGAL_LINKS } from '../../../shared/legalLinks';
import type {
  AutoDiagnosticsDefaultSource,
  StructuredDiagnosticsStatusPayload,
} from '../../../shared/logUpload';
import {
  DEFAULT_SCHEDULED_RELAUNCH,
  formatScheduledRelaunchHour,
  SCHEDULED_RELAUNCH_WEEKDAY_ORDER,
  type ScheduledRelaunchSetting,
} from '../../../shared/scheduledRelaunch';

const log = createLogger('settings/AboutSection');

type ManagedCliKind = 'claude-code' | 'codex';
type AgentKind = ManagedCliKind | 'pi';
interface ManagedCliStatus {
  disabled: boolean;
  lockedByEnv: boolean;
}
interface ExternalRefreshRequest {
  tick: number;
  checkLatest: boolean;
}
type ManagedCliStatusChangeHandler = (
  kind: ManagedCliKind,
  status: ManagedCliStatus,
  refreshLocalSource?: boolean,
) => void;

interface AgentVersionState {
  loading: boolean;
  version: string | null;
  latestVersion: string | null;
  updateAvailable: boolean;
  checking: boolean;
  checkFailed: boolean;
  checkedAt: number | null;
  error?: string;
}

const INITIAL: AgentVersionState = {
  loading: true,
  version: null,
  latestVersion: null,
  updateAvailable: false,
  checking: false,
  checkFailed: false,
  checkedAt: null,
};

const DESKTOP_SOCIAL_LINKS = [
  {
    id: 'x',
    labelKey: 'settings.about.social.xLabel',
    descriptionKey: 'settings.about.social.xDescription',
    url: 'https://x.com/making_cindy',
  },
  {
    id: 'xiaohongshu',
    labelKey: 'settings.about.social.xiaohongshuLabel',
    descriptionKey: 'settings.about.social.xiaohongshuDescription',
    url: 'https://xhslink.com/m/XmfveHjLlL',
  },
] as const;

function useAgentBinaryVersion(kind: AgentKind, checkOnMount: boolean): {
  state: AgentVersionState;
  check: () => void;
  refresh: (checkLatest?: boolean) => Promise<void>;
} {
  const [state, setState] = useState<AgentVersionState>(INITIAL);
  const mounted = useRef(false);
  const pendingCheck = useRef<symbol | null>(null);
  const localProbe = useRef(0);

  const check = useCallback(() => {
    if (pendingCheck.current) return;
    const request = Symbol();
    pendingCheck.current = request;
    setState((prev) => ({ ...prev, checking: true }));
    void window.electronAPI.maker.agent
      .getBinaryVersion(kind, { checkLatest: true })
      .then(
        (latest) => {
          if (!mounted.current || pendingCheck.current !== request) return;
          if (latest.error === 'engine_disabled') {
            setState({
              ...INITIAL,
              loading: false,
              error: 'engine_disabled',
            });
            return;
          }
          const probeFailed = !latest.version && latest.error !== 'binary_not_ready';
          const failed = latest.latestCheckFailed || probeFailed;
          setState((prev) => {
            const keepPreviousVersion = probeFailed && Boolean(prev.version);
            return {
              ...prev,
              loading: false,
              version: keepPreviousVersion ? prev.version : latest.version,
              error: keepPreviousVersion ? prev.error : latest.error,
              latestVersion: failed ? prev.latestVersion : latest.latestVersion,
              updateAvailable: failed ? false : latest.updateAvailable,
              checkFailed: failed,
              checkedAt: failed ? prev.checkedAt : Date.now(),
              checking: false,
            };
          });
        },
        () => {
          if (mounted.current && pendingCheck.current === request) {
            setState((prev) => ({
              ...prev,
              checking: false,
              checkFailed: true,
              updateAvailable: false,
            }));
          }
        },
      )
      .finally(() => {
        if (pendingCheck.current === request) pendingCheck.current = null;
      });
  }, [kind]);

  const refresh = useCallback(async (checkLatest = false) => {
    const probe = ++localProbe.current;
    pendingCheck.current = null;
    try {
      const res = await window.electronAPI.maker.agent.getBinaryVersion(kind);
      if (!mounted.current || localProbe.current !== probe) return;
      if (res.error === 'engine_disabled') {
        setState({
          ...INITIAL,
          loading: false,
          error: 'engine_disabled',
        });
        return;
      }
      setState((prev) => ({
        ...prev,
        loading: false,
        version: res.version,
        error: res.error,
        latestVersion: null,
        updateAvailable: false,
        checkFailed: false,
        checkedAt: null,
        checking: false,
      }));
      if (checkLatest) check();
    } catch (err: unknown) {
      if (!mounted.current || localProbe.current !== probe) return;
      const message = err instanceof Error ? err.message : String(err);
      setState((prev) => ({ ...prev, loading: false, version: null, error: message, checking: false }));
    }
  }, [kind, check]);

  useEffect(() => {
    mounted.current = true;
    const probe = ++localProbe.current;
    const isCurrent = () => mounted.current && localProbe.current === probe;
    let disabled = false;
    void window.electronAPI.maker.agent
      .getBinaryVersion(kind)
      .then(
        (res) => {
          if (!isCurrent()) return;
          disabled = res.error === 'engine_disabled';
          setState((prev) => ({ ...prev, loading: false, version: res.version, error: res.error }));
        },
        (err: unknown) => {
          if (!isCurrent()) return;
          const message = err instanceof Error ? err.message : String(err);
          setState((prev) => ({ ...prev, loading: false, version: null, error: message }));
        },
      )
      .then(() => {
        if (isCurrent() && !disabled && checkOnMount) check();
      });
    return () => {
      pendingCheck.current = null;
      mounted.current = false;
    };
  }, [kind, check, checkOnMount]);

  return { state, check, refresh };
}

const SEMVER_RE = /\d+\.\d+\.\d+(?:[-+.\w]*)?/;

function extractSemver(raw: string): string {
  return SEMVER_RE.exec(raw)?.[0] ?? raw;
}

function renderVersion(state: AgentVersionState, t: (key: string) => string): string {
  if (state.loading) return t('settings.about.version.loading');
  if (state.error === 'engine_disabled') return t('settings.about.version.uninstalled');
  if (state.version) return extractSemver(state.version);
  if (state.error === 'binary_not_ready') return t('settings.about.version.notReady');
  return t('settings.about.version.unknown');
}

export function AgentVersionsRows({
  onManagedCliStatusChange,
  onManagedCliAction,
  externalRefreshByKind,
}: {
  onManagedCliStatusChange?: ManagedCliStatusChangeHandler;
  onManagedCliAction?: (kind: ManagedCliKind, active: boolean) => void;
  externalRefreshByKind?: Partial<Record<ManagedCliKind, ExternalRefreshRequest>>;
} = {}) {
  const { t } = useTranslation();
  const hostClient = window.electronAPI.hostClientMode === true;
  const hostLabel = (name: string) => t(aboutSettings.hostVersionLabel.titleKey, { name });
  return (
    <>
      {hostClient && (
        <AppVersionRow
          id={aboutSettings.desktopClientVersionLabel.targetId}
          label={t(aboutSettings.desktopClientVersionLabel.titleKey)}
        />
      )}
      <HarnessVersionBlock kind="claude-code" name="Claude Code"
        id={aboutSettings.hostVersionLabel.targetId}
        label={hostClient ? hostLabel('Claude Code') : t('settings.about.claudeCodeVersionLabel')}
        hostClient={hostClient} onManagedCliStatusChange={onManagedCliStatusChange}
        onManagedCliAction={onManagedCliAction}
        externalRefresh={externalRefreshByKind?.['claude-code']} />
      <HarnessVersionBlock kind="codex" name="Codex"
        label={hostClient ? hostLabel('Codex') : t('settings.about.codexVersionLabel')}
        hostClient={hostClient} onManagedCliStatusChange={onManagedCliStatusChange}
        onManagedCliAction={onManagedCliAction}
        externalRefresh={externalRefreshByKind?.codex} />
      {hostClient ? (
        <HarnessVersionBlock kind="pi" name="Pi" label={hostLabel('Pi')} hostClient />
      ) : (
        <SettingsBlock className="p-0"><PiKernelVersionRow /></SettingsBlock>
      )}
    </>
  );
}

function HarnessVersionBlock({
  kind,
  name,
  id,
  label,
  hostClient,
  onManagedCliStatusChange,
  onManagedCliAction,
  externalRefresh,
}: {
  kind: AgentKind;
  name: string;
  id?: string;
  label: string;
  hostClient: boolean;
  onManagedCliStatusChange?: ManagedCliStatusChangeHandler;
  onManagedCliAction?: (kind: ManagedCliKind, active: boolean) => void;
  externalRefresh?: ExternalRefreshRequest;
}) {
  const { state, check, refresh } = useAgentBinaryVersion(kind, !hostClient);
  return (
    <SettingsBlock id={id} className="p-0">
      <AgentVersionRow kind={kind} name={name} label={label}
        state={state} onCheck={check} onRefresh={refresh} hostClient={hostClient}
        onManagedCliStatusChange={onManagedCliStatusChange}
        onManagedCliAction={onManagedCliAction}
        externalRefresh={externalRefresh} />
    </SettingsBlock>
  );
}

function AgentVersionRow({
  kind,
  name,
  label,
  state,
  onCheck,
  onRefresh,
  hostClient,
  onManagedCliStatusChange,
  onManagedCliAction,
  externalRefresh,
}: {
  kind: AgentKind;
  name: string;
  label: string;
  state: AgentVersionState;
  onCheck: () => void;
  onRefresh: (checkLatest?: boolean) => Promise<void>;
  hostClient: boolean;
  onManagedCliStatusChange?: ManagedCliStatusChangeHandler;
  onManagedCliAction?: (kind: ManagedCliKind, active: boolean) => void;
  externalRefresh?: ExternalRefreshRequest;
}) {
  const { t, i18n } = useTranslation();
  const { confirm } = useConfirmDialog();
  const [preparing, setPreparing] = useState(false);
  const [managingAction, setManagingAction] = useState<'uninstalling' | 'installing' | null>(null);
  const [lockedByEnv, setLockedByEnv] = useState(false);
  const [hasResidualFiles, setHasResidualFiles] = useState(false);
  const preparingRef = useRef(false);
  const latestManagedActionRef = useRef<symbol | null>(null);
  const installRequestRef = useRef<Promise<unknown> | null>(null);
  const prevExternalRefreshTick = useRef(externalRefresh?.tick ?? 0);
  const wasDisabledRef = useRef(false);
  const active = useRef(true);
  useEffect(() => {
    active.current = true;
    return () => { active.current = false; };
  }, []);
  const managedCliApi = !hostClient && kind !== 'pi' ? window.electronAPI.engineRoot?.managedCli : undefined;
  const isDisabled = state.error === 'engine_disabled';
  const externalRefreshTick = externalRefresh?.tick ?? 0;
  useEffect(() => {
    if (hostClient || kind === 'pi' || !externalRefresh) return;
    if (externalRefresh.tick === prevExternalRefreshTick.current) return;
    prevExternalRefreshTick.current = externalRefresh.tick;
    void onRefresh(externalRefresh.checkLatest);
  }, [externalRefresh, hostClient, kind, onRefresh]);
  useEffect(() => {
    if (hostClient || kind === 'pi' || state.loading) return;
    if (!isDisabled) {
      const recoveredFromDisabled = wasDisabledRef.current;
      wasDisabledRef.current = false;
      setLockedByEnv(false);
      setHasResidualFiles(false);
      onManagedCliStatusChange?.(kind, { disabled: false, lockedByEnv: false }, recoveredFromDisabled);
      return;
    }
    wasDisabledRef.current = true;
    if (!managedCliApi) {
      setLockedByEnv(false);
      setHasResidualFiles(false);
      onManagedCliStatusChange?.(kind, { disabled: true, lockedByEnv: false }, false);
      return;
    }
    let cancelled = false;
    void managedCliApi(kind, 'get').then(
      async (res) => {
        if (cancelled) return;
        if (!res.disabled) {
          const versionRes = await window.electronAPI.maker?.agent?.getBinaryVersion(kind).catch(() => null);
          if (cancelled) return;
          if (versionRes && versionRes.error !== 'engine_disabled' && versionRes.error !== 'binary_not_ready') {
            void onRefresh(!hostClient);
            return;
          }
        }
        setLockedByEnv(res.lockedByEnv);
        setHasResidualFiles(Boolean(res.hasResidualFiles));
        onManagedCliStatusChange?.(kind, { disabled: true, lockedByEnv: res.lockedByEnv }, false);
      },
      () => {
        if (!cancelled) {
          setLockedByEnv(false);
          setHasResidualFiles(false);
          onManagedCliStatusChange?.(kind, { disabled: true, lockedByEnv: false }, false);
        }
      },
    );
    return () => { cancelled = true; };
  }, [externalRefreshTick, hostClient, isDisabled, kind, managedCliApi, onManagedCliStatusChange, onRefresh, state.loading]);
  const stateRef = useRef(state);
  stateRef.current = state;
  const currentVersion = state.version ? extractSemver(state.version) : null;
  const latestVersion = state.latestVersion ? extractSemver(state.latestVersion) : null;
  const updateAvailable = Boolean(!isDisabled && state.updateAvailable && currentVersion && latestVersion);
  const busy = preparing || managingAction !== null;
  const installing = managingAction === 'installing';
  const canUninstall = !busy || installing;
  const canUpdate = () => {
    const next = stateRef.current;
    return Boolean(
      active.current && !next.checking &&
        next.error !== 'engine_disabled' &&
        next.updateAvailable &&
        next.version &&
        next.latestVersion &&
        extractSemver(next.version) &&
        extractSemver(next.latestVersion),
    );
  };
  const status = managingAction === 'uninstalling'
    ? t('settings.about.harnessUninstalling')
    : managingAction === 'installing'
      ? t('settings.about.harnessInstalling')
      : preparing
        ? t('settings.about.piKernel.download')
        : state.checking
          ? t('settings.about.harnessChecking')
          : state.checkFailed
            ? t('settings.about.harnessCheckFailed')
            : updateAvailable
              ? t('settings.about.harnessUpdateAvailable')
              : '';

  const handleUpdate = async () => {
    if (hostClient || kind === 'pi') return;
    if (preparingRef.current || !canUpdate() || !currentVersion || !latestVersion) return;
    const targetVersion = stateRef.current.latestVersion;
    if (!targetVersion) return;
    preparingRef.current = true;
    setPreparing(true);
    let appliedWithoutRelaunch = false;
    try {
      const prepared = await window.electronAPI.prepareHarnessUpdate(kind, targetVersion);
      appliedWithoutRelaunch = prepared?.applied === true;
    } catch {
      toast.error(t('settings.about.harnessUpdateFailed'));
      return;
    } finally {
      preparingRef.current = false;
      if (active.current) setPreparing(false);
    }
    if (appliedWithoutRelaunch) {
      if (active.current) onCheck();
      return;
    }
    if (!canUpdate() || stateRef.current.latestVersion !== targetVersion) return;
    const confirmed = await confirm({
      title: t('settings.about.harnessUpdateTitle', { name }),
      description: t('settings.about.harnessUpdateDescription', {
        name,
        currentVersion,
        latestVersion,
      }),
      confirmText: t('settings.about.harnessUpdateConfirm', { name }),
      cancelText: t('settings.about.harnessUpdateCancel'),
      autoFocusConfirm: true,
    });
    if (!confirmed) return;
    if (!canUpdate()) return;

    let hasInFlight = true;
    try {
      hasInFlight = await window.electronAPI.anyActivityBlockingRelaunch();
    } catch {
      hasInFlight = true;
    }
    if (hasInFlight) {
      const interrupt = await confirm({
        title: t('settings.about.harnessUpdateTitle', { name }),
        description: t('settings.about.harnessUpdateBusyDescription', { name }),
        confirmText: t('settings.about.harnessUpdateConfirm', { name }),
        cancelText: t('settings.about.harnessUpdateCancel'),
      });
      if (!interrupt) return;
    }
    if (!canUpdate()) return;

    try {
      await window.electronAPI.relaunchForHarnessUpdate(kind, targetVersion);
    } catch {
      toast.error(t('settings.about.harnessUpdateFailed'));
    }
  };

  const beginManagedAction = (action: 'uninstalling' | 'installing') => {
    const token = Symbol(action);
    latestManagedActionRef.current = token;
    setManagingAction(action);
    return () => latestManagedActionRef.current === token;
  };

  const endManagedAction = (isLatestAction: () => boolean) => {
    if (kind === 'pi' || !isLatestAction()) return;
    onManagedCliAction?.(kind, false);
    if (active.current) setManagingAction(null);
  };

  const refreshResidualFiles = async (isLatestAction: () => boolean) => {
    if (!managedCliApi || kind === 'pi') return;
    const current = await managedCliApi(kind, 'get').catch((error: unknown) => {
      if (active.current && isLatestAction()) {
        log.warn('Managed CLI state refresh failed', { kind, code: extractIpcError(error)?.code ?? 'UNKNOWN' });
      }
      return null;
    });
    if (!current || !active.current || !isLatestAction()) return;
    setLockedByEnv(current.lockedByEnv);
    setHasResidualFiles(Boolean(current.hasResidualFiles));
  };

  const followInstall = async (request: Promise<unknown>) => {
    if (kind === 'pi') return;
    const isLatestAction = beginManagedAction('installing');
    const releaseRequest = () => {
      if (isLatestAction()) installRequestRef.current = null;
    };
    onManagedCliAction?.(kind, true);
    try {
      await request.finally(releaseRequest);
      if (!active.current || !isLatestAction()) return;
      setLockedByEnv(false);
      setHasResidualFiles(false);
      onManagedCliStatusChange?.(kind, { disabled: false, lockedByEnv: false }, true);
      await onRefresh(true);
      if (active.current && isLatestAction()) toast.success(t('settings.about.harnessInstalledToast', { name }));
    } catch {
      if (!active.current || !isLatestAction()) return;
      toast.error(t('settings.about.harnessInstallFailed', { name }));
      await refreshResidualFiles(isLatestAction);
    } finally {
      endManagedAction(isLatestAction);
    }
  };

  const runManagedCliUninstall = async (action: 'uninstall' | 'cleanup') => {
    if (!managedCliApi || kind === 'pi' || !canUninstall) return;
    const isLatestAction = beginManagedAction('uninstalling');
    onManagedCliAction?.(kind, true);
    try {
      const result = await managedCliApi(kind, action);
      installRequestRef.current = null;
      if (!active.current) return;
      setLockedByEnv(result.lockedByEnv);
      setHasResidualFiles(Boolean(result.hasResidualFiles ?? result.cleanupIncomplete));
      onManagedCliStatusChange?.(kind, { disabled: true, lockedByEnv: result.lockedByEnv }, true);
      await onRefresh(false);
      if (!active.current) return;
      if (result.cleanupIncomplete) {
        toast.warning(t('settings.about.harnessUninstallPartialToast', { name }));
      } else {
        toast.success(t('settings.about.harnessUninstalledToast', { name }));
      }
    } catch {
      if (active.current) toast.error(t('settings.about.harnessUninstallFailed', { name }));
      if (installRequestRef.current) void followInstall(installRequestRef.current);
      else await refreshResidualFiles(isLatestAction);
    } finally {
      endManagedAction(isLatestAction);
    }
  };

  const handleUninstall = async () => {
    if (!managedCliApi || kind === 'pi' || !canUninstall) return;
    const confirmed = await confirm({
      title: t('settings.about.harnessUninstallTitle', { name }),
      description: t('settings.about.harnessUninstallDescription', { name }),
      confirmText: t('settings.about.harnessUninstallConfirm', { name }),
      cancelText: t('settings.about.harnessUpdateCancel'),
      confirmVariant: 'destructive',
    });
    if (!confirmed || !active.current) return;
    await runManagedCliUninstall('uninstall');
  };

  const handleInstall = async () => {
    if (!managedCliApi || kind === 'pi' || busy || lockedByEnv) return;
    const request = managedCliApi(kind, 'install');
    installRequestRef.current = request;
    await followInstall(request);
  };

  return (
    <HarnessVersionMenuRow
      label={label}
      manageLabel={t('settings.about.harnessManage', { name })}
      version={renderVersion(state, t)}
      status={status}
      pending={state.checking || busy}
    >
      {isDisabled && managedCliApi ? (
        <>
          <DropdownMenuItem
            className={HARNESS_MENU_ITEM_CLASS}
            disabled={busy || lockedByEnv}
            onSelect={() => void handleInstall()}
          >
            {managingAction === 'installing'
              ? t('settings.about.harnessInstalling')
              : t('settings.about.harnessInstallButton', { name })}
          </DropdownMenuItem>
          {(installing || hasResidualFiles) && (
            <>
              <DropdownMenuSeparator />
              <DropdownMenuItem
                variant="danger"
                className={HARNESS_MENU_ITEM_CLASS}
                disabled={!canUninstall}
                onSelect={() => void (installing || lockedByEnv ? handleUninstall() : runManagedCliUninstall('cleanup'))}
              >
                {managingAction === 'uninstalling'
                  ? t('settings.about.harnessUninstalling')
                  : installing
                    ? t('settings.about.harnessUninstallButton', { name })
                    : t('settings.about.harnessCleanupResidualButton')}
              </DropdownMenuItem>
            </>
          )}
          <HarnessMenuFootnote>
            {t(lockedByEnv ? 'settings.about.harnessEnvDisabledFootnote' : 'settings.about.harnessUninstalledFootnote')}
          </HarnessMenuFootnote>
        </>
      ) : (
        <>
          <HarnessVersionMenuItem
            label={t('settings.about.harnessUpdateButton', { name })}
            version={latestVersion}
            disabled={hostClient || !updateAvailable || state.checking || busy}
            onSelect={() => void handleUpdate()}
          />
          {hostClient && <HarnessMenuFootnote>{t('settings.about.hostHarnessUpdateUnavailable')}</HarnessMenuFootnote>}
          <DropdownMenuSeparator />
          <DropdownMenuItem className={HARNESS_MENU_ITEM_CLASS} disabled={state.checking || busy} onSelect={onCheck}>
            {state.checking ? t('settings.about.harnessChecking') : t('settings.about.harnessCheck')}
          </DropdownMenuItem>
          {state.checkedAt && (
            <HarnessMenuFootnote>
              {t('settings.about.harnessCheckedAt', {
                time: new Date(state.checkedAt).toLocaleString(i18n.language),
              })}
            </HarnessMenuFootnote>
          )}
          {managedCliApi && (
            <>
              <DropdownMenuSeparator />
              <DropdownMenuItem
                variant="danger"
                className={HARNESS_MENU_ITEM_CLASS}
                disabled={busy || state.checking}
                onSelect={() => void handleUninstall()}
              >
                {managingAction === 'uninstalling'
                  ? t('settings.about.harnessUninstalling')
                  : t('settings.about.harnessUninstallButton', { name })}
              </DropdownMenuItem>
            </>
          )}
        </>
      )}
    </HarnessVersionMenuRow>
  );
}

function LocalEngineRow({
  kind,
  cliStatus,
  refreshTick = 0,
  onCliStatusChange,
}: {
  kind: ManagedCliKind;
  cliStatus?: ManagedCliStatus;
  refreshTick?: number;
  onCliStatusChange?: (kind: ManagedCliKind, status: ManagedCliStatus) => void;
}) {
  const { t } = useTranslation();
  const [source, setSource] = useState<{ path: string; invalid: boolean }>();
  const [busy, setBusy] = useState(false);
  const active = useRef(true);
  const api = window.electronAPI.engineRoot;
  const name = kind === 'codex' ? 'Codex' : 'Claude Code';
  const hasManagedCliApi = typeof api.managedCli === 'function';
  const disabled = Boolean(cliStatus?.disabled);
  const lockedByEnv = Boolean(cliStatus?.lockedByEnv);
  const chooseDisabled = busy || !source || (hasManagedCliApi && !cliStatus) || disabled;

  useEffect(() => {
    active.current = true;
    return () => { active.current = false; };
  }, []);

  useEffect(() => {
    let disposed = false;
    void api.source(kind, 'get').then(value => {
      if (!disposed) setSource(value);
    }).catch(() => {
      if (!disposed) setSource({ path: '', invalid: true });
    });
    return () => { disposed = true; };
  }, [api, kind, refreshTick]);

  async function change(action: 'choose' | 'reset') {
    if (action === 'choose' && chooseDisabled) return;
    setBusy(true);
    try {
      const next = await api.source(kind, action);
      if (active.current) setSource(next);
    } catch (error) {
      if (!active.current) return;
      const ipcError = extractIpcError(error);
      if (
        action === 'choose' &&
        ipcError?.code === 'PRECONDITION_FAILED' &&
        ipcError.message.trim() === 'managed cli is uninstalled'
      ) {
        const cliState = api.managedCli ? await api.managedCli(kind, 'get').catch(() => null) : null;
        if (!active.current) return;
        let nextDisabled = cliState ? Boolean(cliState.disabled) : true;
        const nextLockedByEnv = Boolean(cliState?.lockedByEnv);
        if (!nextDisabled) {
          const versionRes = await window.electronAPI.maker?.agent?.getBinaryVersion(kind).catch(() => null);
          if (!active.current) return;
          if (!versionRes || versionRes.error === 'engine_disabled' || versionRes.error === 'binary_not_ready') {
            nextDisabled = true;
          }
        }
        onCliStatusChange?.(kind, { disabled: nextDisabled, lockedByEnv: nextLockedByEnv });
        void api.source(kind, 'get').then(value => {
          if (active.current) setSource(value);
        }).catch(() => {});
        toast.error(
          `${name} — ${t(nextLockedByEnv ? 'settings.about.harnessEnvDisabledFootnote' : 'settings.about.harnessUninstalledError')}`,
        );
        return;
      }
      toast.error(t('settings.about.storage.localEngineError'));
    } finally {
      if (active.current) setBusy(false);
    }
  }

  return (
    <SettingsRow wrap title={name}
      hint={<><span className="[overflow-wrap:anywhere]">{disabled ? (source?.path || t('settings.about.version.uninstalled')) : (source?.path || (source && !source.invalid && t('settings.about.storage.managedEngine')))}</span>
        <br />{source?.invalid && <>{t('settings.about.storage.localEngineError')}<br /></>}
        {disabled
          ? t(lockedByEnv ? 'settings.about.harnessEnvDisabledFootnote' : 'settings.about.harnessUninstalledError')
          : t('settings.about.storage.engineRootHint')}</>}
      trailing={<div className="flex flex-wrap gap-2">
        <Button data-settings-search-action="Choose a local Windows engine executable" variant="secondary" size="sm" disabled={chooseDisabled}
          aria-label={name + ' — ' + t('settings.about.storage.localEngine')} onClick={() => void change('choose')}>
          {t('settings.about.storage.localEngine')}
        </Button>
        {(source?.path || source?.invalid) && <Button data-settings-search-action="Restore the managed Windows engine" variant="secondary" size="sm" disabled={busy}
          aria-label={name + ' — ' + t('settings.about.storage.managedEngine')} onClick={() => void change('reset')}>
          {t('settings.about.storage.managedEngine')}
        </Button>}
      </div>}
    />
  );
}

function EngineRootRow({
  cliStatusByKind,
  refreshTickByKind,
  onCliStatusChange,
}: {
  cliStatusByKind?: Partial<Record<ManagedCliKind, ManagedCliStatus>>;
  refreshTickByKind?: Partial<Record<ManagedCliKind, number>>;
  onCliStatusChange?: (kind: ManagedCliKind, status: ManagedCliStatus) => void;
} = {}) {
  const { t } = useTranslation();
  const [root, setRoot] = useState('');
  const [busy, setBusy] = useState(true);
  const api = window.electronAPI.engineRoot;
  useEffect(() => {
    let disposed = false;
    void api.get().then(value => {
      if (!disposed) setRoot(value);
    }).catch(() => {
      if (!disposed) toast.error(t('settings.about.storage.engineRootError'));
    }).finally(() => { if (!disposed) setBusy(false); });
    return () => { disposed = true; };
  }, [api, t]);

  async function change(action: 'choose' | 'reset') {
    setBusy(true);
    try {
      setRoot(await api[action]());
    } catch {
      toast.error(t('settings.about.storage.engineRootError'));
    } finally {
      setBusy(false);
    }
  }

  return (
    <SettingsBlock id={aboutSettings.engineRoot.targetId} className="p-0">
      <SettingsRow wrap title={t(aboutSettings.engineRoot.titleKey)}
        hint={<><span className="[overflow-wrap:anywhere]">{root || t('settings.about.storage.projectsRootDefault')}</span>
          <br />{t(aboutSettings.engineRoot.descriptionKey)}</>}
        trailing={<div className="flex flex-wrap gap-2">
          <Button data-settings-search-action="Choose the local download folder for Claude Code and Codex"
            variant="secondary" size="sm" disabled={busy} onClick={() => void change('choose')}>
            {t('settings.about.storage.projectsRootChoose')}
          </Button>
          {root && <Button data-settings-search-action="Restore the default local engine download folder"
            variant="secondary" size="sm" disabled={busy} onClick={() => void change('reset')}>
            {t('settings.about.storage.projectsRootDefault')}
          </Button>}
        </div>}
      />
      {window.electronAPI.platform === 'win32' && <>
        <LocalEngineRow
          kind="claude-code"
          cliStatus={cliStatusByKind?.['claude-code']}
          refreshTick={refreshTickByKind?.['claude-code']}
          onCliStatusChange={onCliStatusChange}
        />
        <LocalEngineRow
          kind="codex"
          cliStatus={cliStatusByKind?.codex}
          refreshTick={refreshTickByKind?.codex}
          onCliStatusChange={onCliStatusChange}
        />
      </>}
    </SettingsBlock>
  );
}

export function AboutSection() {
  const { t } = useTranslation();
  const [managedCliByKind, setManagedCliByKind] = useState<Partial<Record<ManagedCliKind, ManagedCliStatus>>>({});
  const managedCliByKindRef = useRef<Partial<Record<ManagedCliKind, ManagedCliStatus>>>({});
  const [localEngineRefreshTick, setLocalEngineRefreshTick] = useState<Record<ManagedCliKind, number>>({
    'claude-code': 0,
    codex: 0,
  });
  const [externalRefreshByKind, setExternalRefreshByKind] = useState<Partial<Record<ManagedCliKind, ExternalRefreshRequest>>>({});
  const localManagedCliActionRef = useRef<Record<ManagedCliKind, boolean>>({
    'claude-code': false,
    codex: false,
  });
  const authSyncSeqRef = useRef<Record<ManagedCliKind, number>>({
    'claude-code': 0,
    codex: 0,
  });
  const updateManagedCliStatus = useCallback((kind: ManagedCliKind, status: ManagedCliStatus) => {
    managedCliByKindRef.current[kind] = status;
    setManagedCliByKind(prev =>
      prev[kind]?.disabled === status.disabled && prev[kind]?.lockedByEnv === status.lockedByEnv
        ? prev
        : { ...prev, [kind]: status },
    );
  }, []);
  const handleManagedCliStatusChange = useCallback<ManagedCliStatusChangeHandler>(
    (kind, status, refreshLocalSource = false) => {
      updateManagedCliStatus(kind, status);
      if (refreshLocalSource) {
        setLocalEngineRefreshTick(prev => ({ ...prev, [kind]: prev[kind] + 1 }));
      }
    },
    [updateManagedCliStatus],
  );
  const handleManagedCliAction = useCallback((kind: ManagedCliKind, active: boolean) => {
    localManagedCliActionRef.current[kind] = active;
  }, []);
  const handleLocalEngineStatusChange = useCallback((kind: ManagedCliKind, status: ManagedCliStatus) => {
    const prevDisabled = managedCliByKindRef.current[kind]?.disabled;
    updateManagedCliStatus(kind, status);
    if (prevDisabled !== status.disabled) {
      setExternalRefreshByKind(prev => ({
        ...prev,
        [kind]: { tick: (prev[kind]?.tick ?? 0) + 1, checkLatest: !status.disabled },
      }));
    }
  }, [updateManagedCliStatus]);

  useEffect(() => {
    if (window.electronAPI.hostClientMode) return undefined;
    const onAuthStateChanged = window.electronAPI.maker?.auth?.onStateChanged;
    const managedCliApi = window.electronAPI.engineRoot?.managedCli;
    if (typeof onAuthStateChanged !== 'function' || typeof managedCliApi !== 'function') {
      return undefined;
    }
    let disposed = false;
    const unsubscribe = onAuthStateChanged((payload) => {
      const agentKind = payload?.agentKind;
      if (agentKind !== 'claude-code' && agentKind !== 'codex') return;
      if (localManagedCliActionRef.current[agentKind]) return;
      const seq = ++authSyncSeqRef.current[agentKind];
      const isCurrent = () =>
        !disposed && authSyncSeqRef.current[agentKind] === seq && !localManagedCliActionRef.current[agentKind];
      void managedCliApi(agentKind, 'get')
        .then(async (cliState) => {
          if (!isCurrent()) return;
          const prev = managedCliByKindRef.current[agentKind];
          const nextStatus: ManagedCliStatus = {
            disabled: Boolean(cliState.disabled),
            lockedByEnv: Boolean(cliState.lockedByEnv),
          };
          if (!prev) {
            if (!nextStatus.disabled) return;
          } else if (prev.disabled === nextStatus.disabled && prev.lockedByEnv === nextStatus.lockedByEnv) {
            return;
          }
          if (prev?.disabled && !nextStatus.disabled) {
            const versionRes = await window.electronAPI.maker.agent.getBinaryVersion(agentKind).catch(() => null);
            if (!isCurrent()) return;
            if (!versionRes || versionRes.error === 'engine_disabled' || versionRes.error === 'binary_not_ready') {
              return;
            }
          }
          updateManagedCliStatus(agentKind, nextStatus);
          if (!prev || prev.disabled !== nextStatus.disabled) {
            setExternalRefreshByKind(current => ({
              ...current,
              [agentKind]: {
                tick: (current[agentKind]?.tick ?? 0) + 1,
                checkLatest: !nextStatus.disabled,
              },
            }));
            setLocalEngineRefreshTick(current => ({
              ...current,
              [agentKind]: current[agentKind] + 1,
            }));
          }
        })
        .catch(() => {});
    });
    return () => {
      disposed = true;
      unsubscribe?.();
    };
  }, [updateManagedCliStatus]);

  return (
    <AboutSectionView
      card={
        <>
        {!window.electronAPI.hostClientMode && (
          <AppVersionRow label={t(aboutSettings.appVersionLabel.titleKey)} />
        )}
        <AutoUpdateToggleRow showScheduledRelaunch />
        <AnalyticsToggleRow />
        {!window.electronAPI.hostClientMode && window.electronAPI.engineRoot && (
          <EngineRootRow
            cliStatusByKind={managedCliByKind}
            refreshTickByKind={localEngineRefreshTick}
            onCliStatusChange={handleLocalEngineStatusChange}
          />
        )}
        <AgentVersionsRows
          onManagedCliStatusChange={handleManagedCliStatusChange}
          onManagedCliAction={handleManagedCliAction}
          externalRefreshByKind={externalRefreshByKind}
        />
        <DebugLogToggleRow />
        <SettingsBlock id={aboutSettings.logsDirLabel.targetId} className="p-0">
          <OpenLogsRow />
        </SettingsBlock>
        <CrashAutoUploadToggleRow />
        <SettingsBlock id={aboutSettings.logUploadUploadLabel.targetId} className="p-0">
          <UploadLogsRow />
        </SettingsBlock>
        <LegalLinksRows />
        </>
      }
    >
      <SocialLinksPanel />
    </AboutSectionView>
  );
}

export function AboutSectionView({
  card,
  children,
  headingStatus,
}: {
  card: ReactNode;
  children?: ReactNode;
  headingStatus?: ReactNode;
}) {
  const { t } = useTranslation();

  return (
    <SettingsSection variant="page" title={t('settings.about.title')} description={t('settings.about.description')} action={headingStatus}>
      <SettingsCard id={aboutSettings.appVersionLabel.targetId}>{card}</SettingsCard>

      {children}
    </SettingsSection>
  );
}

export function LegalLinksRows() {
  const { t } = useTranslation();

  return (
    <>
      <LegalLinkRow
        label={t('settings.about.legal.termsOfServiceLabel')}
        url={LEGAL_LINKS.termsOfService}
      />
      <LegalLinkRow
        label={t('settings.about.legal.privacyPolicyLabel')}
        url={LEGAL_LINKS.privacyPolicy}
      />
    </>
  );
}

function LegalLinkRow({ label, url }: { label: string; url: string }) {
  const { t } = useTranslation();

  const handleOpen = async () => {
    try {
      const result = await window.electronAPI.openExternal(url);
      if (!result.success) {
        toast.error(t('settings.about.legal.openFailed'));
      }
    } catch {
      toast.error(t('settings.about.legal.openFailed'));
    }
  };

  return (
    <SettingsRow
      title={<span className="select-none">{label}</span>}
      trailing={
        <Button data-settings-search-action="Open the selected help link or legal document"
          variant="secondary"
          size="lg"
          aria-label={t('settings.about.legal.viewDocument', { document: label })}
          className="-mr-1 select-none"
          onClick={() => void handleOpen()}
          title={url}
          type="button"
        >
          {t('settings.about.legal.viewDocument', { document: label })}
          <ExternalLink aria-hidden size={13} strokeWidth={1.7} />
        </Button>
      }
    />
  );
}

function SocialLinksPanel() {
  const { t } = useTranslation();
  const authUser = useOptionalAuthUser();
  const canOpenInApp = Boolean(authUser) && !isSecondaryWindow();
  const officialGroupAddress = officialCommunityGroupAddress(CURRENT_CINDY_REGION);
  const officialGroupShareUrl = officialCommunityGroupShareUrl(CURRENT_CINDY_REGION);

  const handleSocialLinkClick = async (url: string) => {
    try {
      const result = await window.electronAPI.openExternal(url);
      if (!result.success) {
        toast.error(t('settings.about.social.openFailed'));
      }
    } catch {
      toast.error(t('settings.about.social.openFailed'));
    }
  };

  const handleOfficialGroupClick = () => {
    if (canOpenInApp) {
      requestPublicGroup(officialGroupAddress);
      return;
    }
    void handleSocialLinkClick(officialGroupShareUrl);
  };

  const cardClassName = cn(
    'group flex min-h-[68px] min-w-0 select-none items-center gap-3 rounded-full px-6 py-2.5 text-left',
    'border border-[var(--settings-theme-card-border)]',
    'bg-[var(--settings-theme-card-bg)]',
    'transition-colors hover:bg-[var(--surface-hover)] active:scale-[0.98] active:bg-[var(--settings-social-card-pressed-bg)]',
    'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--focus-ring-soft)]',
  );

  return (
    <div className="flex flex-col gap-2.5">
      <h3 className="text-13 font-medium text-[var(--settings-section-title)]">
        {t('settings.about.social.title')}
      </h3>

      <div className="grid grid-cols-[repeat(auto-fit,minmax(240px,1fr))] gap-2.5">
        <button
          id={aboutSettings.officialGroup.targetId}
          data-settings-search-action="Open the selected help link or legal document"
          className={cardClassName}
          onClick={handleOfficialGroupClick}
          title={officialGroupShareUrl}
          type="button"
        >
          <Users
            aria-hidden
            className="h-[20px] w-[20px] shrink-0 text-[var(--settings-section-sublabel)]"
            strokeWidth={1.75}
          />
          <span className="flex min-w-0 flex-1 flex-col gap-0.5">
            <span className="truncate text-13 font-medium text-[var(--settings-section-title)]">
              {t('settings.about.social.officialGroupLabel')}
            </span>
            <span className="truncate text-12 text-[var(--settings-section-sublabel)]">
              {t('settings.about.social.officialGroupDescription')}
            </span>
          </span>
          {canOpenInApp ? (
            <ChevronRight
              aria-hidden
              className="shrink-0 text-[var(--text-tertiary)] transition-colors duration-[var(--motion-fast,150ms)] group-hover:text-[var(--settings-section-sublabel)]"
              size={14}
              strokeWidth={1.7}
            />
          ) : (
            <ExternalLink
              aria-hidden
              className="shrink-0 text-[var(--text-tertiary)] transition-colors duration-[var(--motion-fast,150ms)] group-hover:text-[var(--settings-section-sublabel)]"
              size={13}
              strokeWidth={1.7}
            />
          )}
        </button>

        {DESKTOP_SOCIAL_LINKS.map((link) => (
          <button data-settings-search-action="Open the selected help link or legal document"
            className={cardClassName}
            key={link.id}
            onClick={() => void handleSocialLinkClick(link.url)}
            title={link.url}
            type="button"
          >
            <SocialPlatformIcon id={link.id} />
            <span className="flex min-w-0 flex-1 flex-col gap-0.5">
              <span className="truncate text-13 font-medium text-[var(--settings-section-title)]">
                {t(link.labelKey)}
              </span>
              <span className="truncate text-12 text-[var(--settings-section-sublabel)]">
                {t(link.descriptionKey)}
              </span>
            </span>
            <ExternalLink
              aria-hidden
              className="shrink-0 text-[var(--text-tertiary)] transition-colors duration-[var(--motion-fast,150ms)] group-hover:text-[var(--settings-section-sublabel)]"
              size={13}
              strokeWidth={1.7}
            />
          </button>
        ))}
      </div>
    </div>
  );
}

function SocialPlatformIcon({ id }: { id: (typeof DESKTOP_SOCIAL_LINKS)[number]['id'] }) {
  const iconClassName = 'h-[20px] w-[20px] shrink-0 text-[var(--settings-section-sublabel)]';

  if (id === 'xiaohongshu') {
    return (
      <svg aria-hidden className={iconClassName} fill="currentColor" viewBox="0 0 24 24">
        <path
          clipRule="evenodd"
          d="M18.1894 7.49403C18.7133 7.48949 19.2372 7.48946 19.7611 7.49392L19.7492 7.9958C19.9604 7.99675 20.1729 7.99939 20.3839 8.00189C21.2954 8.01266 22.0692 8.65369 22.1913 9.56744C22.2509 10.0111 22.2321 10.4537 22.2147 10.8991C23.3595 10.9176 24.0591 11.5844 23.9821 12.7594C23.9405 13.3955 24.065 14.3247 23.95 14.919C23.9092 15.1236 23.8186 15.315 23.6864 15.4765C23.4406 15.781 23.1173 15.9416 22.7282 15.9837C21.7545 16.0891 20.9431 15.7434 20.8444 14.649L22.3771 14.6506L22.3749 12.9554C22.3801 12.3815 21.6226 12.5229 21.2121 12.523L19.7548 12.5228C19.784 13.6396 19.7565 14.8614 19.7624 15.9896C19.2645 15.9728 18.694 15.985 18.1906 15.985L18.1927 12.5263L16.5985 12.5249C16.5702 12.0555 16.594 11.3836 16.6007 10.8979C17.0033 10.9284 17.7591 10.9075 18.1899 10.9148L18.192 9.63481C17.8569 9.621 17.5213 9.62233 17.1864 9.63887C17.1693 9.1158 17.1816 8.53295 17.1814 8.0054C17.5146 7.99882 17.8622 8.00399 18.1966 8.00467L18.1894 7.49403ZM19.7583 9.62207C20.0471 9.62272 20.2742 9.61742 20.5593 9.67016C20.6128 9.93698 20.6158 10.6197 20.5908 10.9092L19.7559 10.9099L19.7583 9.62207Z"
          fillRule="evenodd"
        />
        <path d="M12.3625 8.01013L16.0376 8.01239L16.0398 9.66914L15.0051 9.66557L15.0067 14.4409L16.5776 14.4387L16.5769 15.9907C16.1688 15.975 15.6998 15.9852 15.2871 15.9846L12.5545 15.9833C12.1898 15.9831 11.428 15.9627 11.0908 16.0019C11.3545 15.4795 11.6047 14.9534 11.874 14.4325C12.375 14.446 12.9165 14.4369 13.4206 14.4379L13.422 9.66612L12.3635 9.67071C12.3496 9.13465 12.3619 8.5499 12.3625 8.01013Z" />
        <path d="M3.10738 7.49112C3.64361 7.48797 4.17987 7.48979 4.71607 7.49664C4.69129 9.18045 4.71362 10.9197 4.714 12.6081L4.71422 13.9959C4.71427 14.7912 4.77784 15.8682 3.71047 15.9847C2.68215 16.0101 2.14377 15.8236 2.04102 14.6805C2.39332 14.6732 2.74571 14.6715 3.09808 14.6754C3.10102 12.3028 3.06549 9.85575 3.10738 7.49112Z" />
        <path d="M9.77661 7.4856L11.3216 7.49696C10.9484 8.14626 10.6076 8.84533 10.2581 9.50814C10.1946 9.6285 10.1815 9.86682 10.349 9.9179C10.4165 9.87865 10.4758 9.76504 10.5203 9.69399C10.8849 9.64996 11.6761 9.67387 12.0728 9.6755C11.9051 10.0744 10.6608 12.306 10.7505 12.4937C10.9298 12.5724 11.5573 12.5481 11.7795 12.5473C11.6438 12.7747 11.5178 13.0131 11.3913 13.2462L11.0527 13.8496C8.5795 13.8222 8.26684 14.1877 9.62875 11.5422C9.69199 11.4193 9.75809 11.2902 9.82361 11.1677C8.93102 11.1783 7.84899 11.4147 8.46736 10.1164C8.5891 9.86075 8.71699 9.60519 8.84257 9.35159C9.15073 8.72799 9.46208 8.10598 9.77661 7.4856Z" />
        <path d="M5.80664 9.6782C6.35231 9.67213 6.89803 9.67205 7.4437 9.67793C7.41057 11.1935 7.44495 12.0326 7.82843 13.4954C7.74321 13.7142 7.36466 14.3735 7.23486 14.6121L6.93513 15.1565C5.86185 14.2884 5.81194 10.996 5.80664 9.6782Z" />
        <path d="M0.394686 9.67566L2.02073 9.67585C1.99173 11.1948 1.95474 13.387 1.26402 14.7592C1.14592 14.9245 1.04349 15.0266 0.902274 15.1729C0.609367 14.6179 0.295409 14.0698 0 13.5141C0.378774 11.9432 0.41873 11.2816 0.394686 9.67566Z" />
        <path d="M8.60402 14.2864C8.89157 14.4466 9.36451 14.4027 9.69622 14.4015L11.0633 14.3967C10.7832 14.9277 10.4988 15.4565 10.2103 15.9829L10.1933 15.9947C10.0744 16.011 9.6891 16.0034 9.55588 15.9946C9.03817 15.9603 8.2661 16.0811 7.80176 15.8737C8.04459 15.37 8.39298 14.7815 8.60402 14.2864Z" />
        <path d="M23.0022 8.01733C23.2013 7.99764 23.3161 8.00088 23.4964 8.08816C23.6958 8.18325 23.8489 8.3537 23.9224 8.56188C23.9882 8.7501 23.9757 8.957 23.8876 9.13589C23.7766 9.3589 23.5963 9.47778 23.3681 9.555C23.1524 9.60325 22.6424 9.58873 22.3984 9.58702C22.3922 8.86412 22.2445 8.36961 23.0022 8.01733Z" />
      </svg>
    );
  }

  return (
    <svg aria-hidden className={iconClassName} fill="currentColor" viewBox="0 0 24 24">
      <path d="M5.03544 20.6025L10.3112 13.1079L4 3H9.00462L12.9738 9.36055L17.4361 3H19.0385L13.7134 10.5686L20 20.6025H14.9954L11.0755 14.3405L6.6379 20.6025H5.03544ZM15.7103 19.2958H17.6579L8.28968 4.30663H6.34206L15.7103 19.2958Z" />
    </svg>
  );
}

const SCHEDULED_RELAUNCH_HOURS = Array.from({ length: 24 }, (_, hour) => hour);

function ScheduledRelaunchWeekdays({
  weekdays,
  disabled,
  onChange,
}: {
  weekdays: readonly number[];
  disabled: boolean;
  onChange: (weekdays: number[]) => void;
}) {
  const { t } = useTranslation();
  return (
    <div
      id={aboutSettings.scheduledRelaunchDaysLabel.targetId}
      role="group"
      aria-label={t(aboutSettings.scheduledRelaunchDaysLabel.titleKey)}
      className="flex flex-wrap items-center gap-1"
    >
      {SCHEDULED_RELAUNCH_WEEKDAY_ORDER.map((day) => {
        const active = weekdays.includes(day);
        const lastSelected = active && weekdays.length === 1;
        return (
          <button
            key={day}
            type="button"
            data-setting-id={aboutSettings.scheduledRelaunchDaysLabel.id}
            aria-pressed={active}
            aria-label={t(`scheduler.presentation.weekday.full.${day}`)}
            disabled={disabled || lastSelected}
            onClick={() =>
              onChange(active ? weekdays.filter((item) => item !== day) : [...weekdays, day].sort((a, b) => a - b))
            }
            className={cn(
              'flex h-7 min-w-8 items-center justify-center rounded-full border px-1.5 text-12 transition-colors',
              'disabled:cursor-default',
              active
                ? 'border-transparent bg-[var(--accent-cta-bg)] font-medium text-[var(--surface-on-card)]'
                : 'border-[var(--border-default)] text-[var(--text-secondary)] enabled:hover:bg-[var(--surface-hover)]',
            )}
          >
            {t(`scheduler.presentation.weekday.short.${day}`)}
          </button>
        );
      })}
    </div>
  );
}

function ScheduledRelaunchRows({
  setting,
  timeZone,
  disabled,
  onSave,
}: {
  setting: ScheduledRelaunchSetting | null;
  timeZone: string | null;
  disabled: boolean;
  onSave: (setting: ScheduledRelaunchSetting | null, successKey: string) => Promise<void>;
}) {
  const { t } = useTranslation();
  const { confirm } = useConfirmDialog();

  const handleToggle = async (next: boolean) => {
    if (!next) {
      await onSave(null, 'settings.about.scheduledRelaunchDisabledToast');
      return;
    }
    const confirmed = await confirm({
      title: t('settings.about.scheduledRelaunchConfirmTitle'),
      description: t('settings.about.scheduledRelaunchConfirmDescription', {
        time: formatScheduledRelaunchHour(DEFAULT_SCHEDULED_RELAUNCH.hour),
      }),
      confirmText: t('settings.about.scheduledRelaunchConfirm'),
      confirmVariant: 'destructive',
    });
    if (!confirmed) return;
    await onSave(
      { hour: DEFAULT_SCHEDULED_RELAUNCH.hour, weekdays: [...DEFAULT_SCHEDULED_RELAUNCH.weekdays] },
      'settings.about.scheduledRelaunchEnabledToast',
    );
  };

  const handleHourChange = async (value: string) => {
    const hour = Number(value);
    if (!setting || !Number.isInteger(hour) || hour < 0 || hour > 23) return;
    await onSave({ ...setting, hour }, 'settings.about.scheduledRelaunchTimeSavedToast');
  };

  const handleWeekdaysChange = async (weekdays: number[]) => {
    if (!setting || weekdays.length === 0) return;
    await onSave({ ...setting, weekdays }, 'settings.about.scheduledRelaunchDaysSavedToast');
  };

  const hourOptions = SCHEDULED_RELAUNCH_HOURS.map((option) => ({
    value: String(option),
    label: formatScheduledRelaunchHour(option),
  }));

  return (
    <SettingsField
      title={
        <span id={aboutSettings.scheduledRelaunchLabel.targetId}>
          {t(aboutSettings.scheduledRelaunchLabel.titleKey)}
        </span>
      }
      hint={t(aboutSettings.scheduledRelaunchLabel.descriptionKey)}
      action={
        <Switch
          data-setting-id={aboutSettings.scheduledRelaunchLabel.id}
          checked={setting !== null}
          disabled={disabled}
          onCheckedChange={handleToggle}
          aria-label={t(aboutSettings.scheduledRelaunchLabel.titleKey)}
        />
      }
    >
      {setting !== null && (
        <div className="flex flex-col gap-1.5">
          <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2">
            <ScheduledRelaunchWeekdays
              weekdays={setting.weekdays}
              disabled={disabled}
              onChange={handleWeekdaysChange}
            />
            <div id={aboutSettings.scheduledRelaunchTimeLabel.targetId} className="shrink-0">
              <Select
                data-setting-id={aboutSettings.scheduledRelaunchTimeLabel.id}
                label={t(aboutSettings.scheduledRelaunchTimeLabel.titleKey)}
                value={String(setting.hour)}
                options={hourOptions}
                onValueChange={handleHourChange}
                disabled={disabled}
                size="compact"
                width="sm"
              />
            </div>
          </div>
          <p className={SETTINGS_HINT}>
            {timeZone
              ? t('settings.about.scheduledRelaunchTimeDescriptionWithTimezone', { timeZone })
              : t(aboutSettings.scheduledRelaunchTimeLabel.descriptionKey)}
          </p>
        </div>
      )}
    </SettingsField>
  );
}

export function AutoUpdateToggleRow({ showScheduledRelaunch = false }: { showScheduledRelaunch?: boolean } = {}) {
  const { t } = useTranslation();
  const isLinux = window.electronAPI?.platform === 'linux';
  const {
    state,
    setAutoRelaunchOnIdle,
    setAutoUpdateWindow,
    setScheduledRelaunch,
    reset,
  } = useAutoUpdateSettings();
  const [saving, setSaving] = useState(false);

  if (isLinux && state.unattendedInstallSupported !== true) {
    return (
      <SettingsRow
        title={<span id={aboutSettings.autoUpdateLabel.targetId}>{t(aboutSettings.autoUpdateLabel.titleKey)}</span>}
        hint={state.unattendedInstallSupported === false ? t('settings.about.linuxUpdateDescription') : undefined}
      />
    );
  }

  const handleToggle = async (next: boolean) => {
    setSaving(true);
    try {
      await setAutoRelaunchOnIdle(next);
      toast.success(
        next
          ? t('settings.about.autoUpdateEnabledToast')
          : t('settings.about.autoUpdateDisabledToast'),
      );
    } catch (err) {
      toast.error(err instanceof Error ? err.message : t('settings.about.autoUpdateSaveFailed'));
    } finally {
      setSaving(false);
    }
  };

  const handleWindowChange = async (value: string) => {
    setSaving(true);
    try {
      const nextWindow = deserializeAutoUpdateWindow(value);
      await setAutoUpdateWindow(nextWindow);
      toast.success(t('settings.about.autoUpdateWindowSavedToast'));
    } catch (err) {
      toast.error(err instanceof Error ? err.message : t('settings.about.autoUpdateSaveFailed'));
    } finally {
      setSaving(false);
    }
  };

  const handleReset = async () => {
    setSaving(true);
    try {
      await reset();
      toast.success(t('settings.defaults.restored'));
    } catch (err) {
      toast.error(err instanceof Error ? err.message : t('settings.defaults.restoreFailed'));
    } finally {
      setSaving(false);
    }
  };

  const saveScheduledRelaunch = async (setting: ScheduledRelaunchSetting | null, successKey: string) => {
    setSaving(true);
    try {
      await setScheduledRelaunch(setting);
      toast.success(t(successKey));
    } catch (err) {
      toast.error(err instanceof Error ? err.message : t('settings.about.autoUpdateSaveFailed'));
    } finally {
      setSaving(false);
    }
  };

  const disabled = state.loading || saving;

  return (
    <>
      <AutoUpdatePolicyRowsView
        enabled={state.autoRelaunchOnIdle}
        autoUpdateWindow={state.autoUpdateWindow}
        timeZone={state.timeZone}
        disabled={disabled}
        onToggle={(next) => void handleToggle(next)}
        onWindowChange={(value) => void handleWindowChange(value)}
        reset={{ customized: state.isCustomized, disabled, onReset: () => void handleReset() }}
      />
      {showScheduledRelaunch && (
        <ScheduledRelaunchRows
          setting={state.scheduledRelaunch ?? null}
          timeZone={state.timeZone}
          disabled={disabled}
          onSave={saveScheduledRelaunch}
        />
      )}
    </>
  );
}

export function AutoUpdatePolicyRowsView({
  enabled,
  autoUpdateWindow,
  timeZone,
  disabled,
  onToggle,
  onWindowChange,
  reset,
}: {
  enabled: boolean;
  autoUpdateWindow: AutoUpdateWindow | null;
  timeZone?: string | null;
  disabled: boolean;
  onToggle(next: boolean): void;
  onWindowChange(value: string): void;
  reset?: DefaultOverrideReset;
}) {
  const { t } = useTranslation();
  const windowOptions = buildAutoUpdateWindowOptions(t, autoUpdateWindow);
  return (
    <>
      <SettingsRow
        title={<span id={aboutSettings.autoUpdateLabel.targetId}>{t(aboutSettings.autoUpdateLabel.titleKey)}</span>}
        hint={t(aboutSettings.autoUpdateLabel.descriptionKey)}
        trailing={withDefaultOverride(
          <Switch data-setting-id={aboutSettings.autoUpdateLabel.id}
            checked={enabled}
            disabled={disabled}
            onCheckedChange={onToggle}
            aria-label={t(aboutSettings.autoUpdateLabel.titleKey)}
          />,
          reset,
        )}
      />
      {enabled && (
        <SettingsRow
          title={
            <span id={aboutSettings.autoUpdateWindowLabel.targetId}>
              {t(aboutSettings.autoUpdateWindowLabel.titleKey)}
            </span>
          }
          hint={
            timeZone
              ? t('settings.about.autoUpdateWindowDescriptionWithTimezone', { timeZone })
              : t(aboutSettings.autoUpdateWindowLabel.descriptionKey)
          }
          trailing={
            <Select
              data-setting-id={aboutSettings.autoUpdateWindowLabel.id}
              label={t(aboutSettings.autoUpdateWindowLabel.titleKey)}
              value={serializeAutoUpdateWindow(autoUpdateWindow)}
              options={windowOptions}
              onValueChange={onWindowChange}
              disabled={disabled}
              size="compact"
              width="sm"
            />
          }
        />
      )}
    </>
  );
}

function AnalyticsToggleRow() {
  const { t } = useTranslation();
  const { state, setAnalyticsEnabled, resetAnalyticsEnabled } = useAnalyticsSettings();
  const [saving, setSaving] = useState(false);

  const handleToggle = async (next: boolean) => {
    setSaving(true);
    try {
      await setAnalyticsEnabled(next);
      toast.success(
        next
          ? t('settings.about.analyticsEnabledToast')
          : t('settings.about.analyticsDisabledToast'),
      );
    } catch {
      toast.error(t('settings.about.analyticsSaveFailed'));
    } finally {
      setSaving(false);
    }
  };

  const handleReset = async () => {
    setSaving(true);
    try {
      await resetAnalyticsEnabled();
      toast.success(t('settings.defaults.restored'));
    } catch {
      toast.error(t('settings.defaults.restoreFailed'));
    } finally {
      setSaving(false);
    }
  };

  return (
    <AnalyticsToggleView
      customized={state.analyticsEnabledCustomized}
      enabled={state.analyticsEnabled}
      disabled={state.loading || saving}
      handleReset={handleReset}
      handleToggle={handleToggle}
    />
  );
}

export function AnalyticsToggleView({
  customized,
  enabled,
  disabled,
  handleReset,
  handleToggle,
}: {
  customized: boolean;
  enabled: boolean;
  disabled: boolean;
  handleReset: () => Promise<void>;
  handleToggle: (next: boolean) => Promise<void>;
}) {
  const { t } = useTranslation();
  return (
    <SettingsRow
      title={<span id={aboutSettings.analyticsLabel.targetId}>{t(aboutSettings.analyticsLabel.titleKey)}</span>}
      hint={t(aboutSettings.analyticsLabel.descriptionKey)}
      trailing={
        <div className="flex shrink-0 items-center gap-2">
          <DefaultOverrideControls
            isCustomized={customized}
            disabled={disabled}
            onReset={handleReset}
          />
          <Switch data-setting-id={aboutSettings.analyticsLabel.id}
            checked={enabled}
            disabled={disabled}
            onCheckedChange={handleToggle}
            aria-label={t(aboutSettings.analyticsLabel.titleKey)}
          />
        </div>
      }
    />
  );
}

function DebugLogToggleRow() {
  const { enabled, setEnabled } = useExperimentalFlag('debug-network');
  const lockedOn = import.meta.env.DEV;
  const effectiveEnabled = lockedOn ? true : enabled;

  useEffect(() => {
    void window.electronAPI?.ccSetDebugNet?.(effectiveEnabled);
  }, [effectiveEnabled]);

  return <DebugLogToggleView enabled={effectiveEnabled} disabled={lockedOn} onChange={setEnabled} />;
}

export function DebugLogToggleView({
  enabled,
  disabled,
  onChange,
  reset,
}: {
  enabled: boolean;
  disabled: boolean;
  onChange: (next: boolean) => void;
  reset?: DefaultOverrideReset;
}) {
  const { t } = useTranslation();
  return (
    <SettingsRow
      title={<span id={aboutSettings.debugLogLabel.targetId}>{t(aboutSettings.debugLogLabel.titleKey)}</span>}
      hint={t(aboutSettings.debugLogLabel.descriptionKey)}
      trailing={withDefaultOverride(
        <Switch data-setting-id={aboutSettings.debugLogLabel.id}
          checked={enabled}
          disabled={disabled}
          onCheckedChange={onChange}
          aria-label={t(aboutSettings.debugLogLabel.titleKey)}
        />,
        reset,
      )}
    />
  );
}

function CrashAutoUploadToggleRow() {
  const { t } = useTranslation();
  const { state, setCrashAutoUpload, resetCrashAutoUpload } = useLogUploadSettings();
  const [saving, setSaving] = useState(false);

  const handleToggle = async (next: boolean) => {
    setSaving(true);
    try {
      await setCrashAutoUpload(next);
      toast.success(
        next
          ? t('settings.about.logUpload.crashAutoEnabledToast')
          : t('settings.about.logUpload.crashAutoDisabledToast'),
      );
    } catch {
      toast.error(t('settings.about.logUpload.saveFailed'));
    } finally {
      setSaving(false);
    }
  };

  const handleReset = async () => {
    setSaving(true);
    try {
      await resetCrashAutoUpload();
      toast.success(t('settings.defaults.restored'));
    } catch {
      toast.error(t('settings.defaults.restoreFailed'));
    } finally {
      setSaving(false);
    }
  };

  const blocked = !state.targetConfigured || !state.privacyConsentAccepted;
  const disabled = state.loading || saving || blocked;
  const statusVisible = !state.loading && !blocked && state.crashAutoUploadEnabled;

  return (
    <CrashAutoUploadToggleView
      customized={state.crashAutoUploadCustomized}
      enabled={state.crashAutoUploadEnabled}
      disabled={disabled}
      resetting={state.loading || saving}
      handleReset={handleReset}
      handleToggle={handleToggle}
      defaultSource={state.autoDiagnosticsDefaultSource}
      footer={statusVisible ? <StructuredDiagnosticsStatusBar refreshKey={state.crashAutoUploadEnabled} /> : null}
    />
  );
}

export function CrashAutoUploadToggleView({
  customized,
  enabled,
  disabled,
  resetting,
  handleReset,
  handleToggle,
  defaultSource,
  footer,
}: {
  customized: boolean;
  enabled: boolean;
  disabled: boolean;
  resetting: boolean;
  handleReset: () => Promise<void>;
  handleToggle: (next: boolean) => Promise<void>;
  defaultSource?: AutoDiagnosticsDefaultSource;
  footer?: ReactNode;
}) {
  const { t } = useTranslation();
  const followsPrereleaseDefault = !customized && defaultSource !== undefined && defaultSource !== 'stable';
  const title = (
    <span id={aboutSettings.logUploadCrashAutoLabel.targetId}>{t(aboutSettings.logUploadCrashAutoLabel.titleKey)}</span>
  );
  const hint = followsPrereleaseDefault
    ? t('settings.about.logUpload.crashAutoPrereleaseDefault')
    : t('settings.about.logUpload.crashAutoDescription');
  const trailing = (
    <div className="flex shrink-0 items-center gap-2">
      <DefaultOverrideControls
        isCustomized={customized}
        disabled={resetting}
        onReset={handleReset}
      />
      <Switch data-setting-id={aboutSettings.logUploadCrashAutoLabel.id}
        checked={enabled}
        disabled={disabled}
        onCheckedChange={handleToggle}
        aria-label={t(aboutSettings.logUploadCrashAutoLabel.titleKey)}
      />
    </div>
  );
  if (footer === undefined) {
    return <SettingsRow title={title} hint={hint} trailing={trailing} />;
  }
  return (
    <SettingsField title={title} hint={hint} action={trailing}>
      {footer}
    </SettingsField>
  );
}

function formatDiagnosticsTime(timestamp: number, locale: string): string {
  const date = new Date(timestamp);
  const sameDay = new Date().toDateString() === date.toDateString();
  return sameDay
    ? date.toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit' })
    : date.toLocaleString(locale, { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });
}

export function StructuredDiagnosticsStatusSummary({
  status,
  locale,
}: {
  status: StructuredDiagnosticsStatusPayload;
  locale: string;
}) {
  const { t } = useTranslation();
  const parts: string[] = [t('settings.about.logUpload.status.pending', { count: status.pendingCount })];
  if (status.uploading) {
    parts.push(t('settings.about.logUpload.status.uploading'));
  } else if (status.pendingCount > 0 && status.lastError === 'network') {
    parts.push(t('settings.about.logUpload.status.awaitingNetwork'));
  }
  if (status.lastUploadedAt !== null && status.lastBatchId) {
    parts.push(
      t('settings.about.logUpload.status.lastUploaded', {
        time: formatDiagnosticsTime(status.lastUploadedAt, locale),
        batchId: status.lastBatchId,
      }),
    );
  } else if (!status.uploading) {
    parts.push(t('settings.about.logUpload.status.noUploads'));
  }
  return (
    <span className="min-w-0 truncate" title={parts.join(' · ')}>
      {parts.join(' · ')}
    </span>
  );
}

function StructuredDiagnosticsStatusBar({ refreshKey }: { refreshKey: unknown }) {
  const { t, i18n } = useTranslation();
  const status = useStructuredDiagnosticsStatus(refreshKey);
  const [sending, setSending] = useState(false);
  const sendingRef = useRef(false);

  if (!status || !status.targetConfigured) return null;

  const handleSnapshot = async () => {
    if (sendingRef.current) return;
    sendingRef.current = true;
    setSending(true);
    try {
      const receipt = await window.electronAPI.sendStructuredDiagnosticsSnapshot();
      if (receipt.state === 'sent') {
        toast.success(t('settings.about.logUpload.status.snapshotSent', { batchId: receipt.batchId }));
      } else if (receipt.state === 'queued') {
        toast.info(t('settings.about.logUpload.status.snapshotQueued'));
      } else {
        toast.error(t('settings.about.logUpload.status.snapshotUnavailable'));
      }
    } catch {
      toast.error(t('settings.about.logUpload.status.snapshotUnavailable'));
    } finally {
      sendingRef.current = false;
      setSending(false);
    }
  };

  return (
    <div
      role="status"
      aria-label={t('settings.about.logUpload.status.aria')}
      className="flex min-w-0 items-center justify-between gap-3 rounded-lg bg-[var(--surface-chip)] px-3 py-1.5 text-12 text-[var(--text-secondary)]"
    >
      <StructuredDiagnosticsStatusSummary status={status} locale={i18n.language} />
      <Button
        type="button"
        data-settings-search-action="Send a current diagnostics status snapshot"
        variant="secondary"
        size="sm"
        compact
        className="shrink-0"
        disabled={sending || status.uploading || !status.enabled}
        title={t('settings.about.logUpload.status.snapshotTooltip')}
        onClick={() => void handleSnapshot()}
      >
        {sending ? t('settings.about.logUpload.status.uploading') : t('settings.about.logUpload.status.snapshotButton')}
      </Button>
    </div>
  );
}

function AppVersionRow({
  id,
  label,
}: {
  id?: string;
  label: string;
}) {
  const { t } = useTranslation();
  const { status, version, errorCode, download, downloadingVersion } = useUpdateStatus();
  const [checking, setChecking] = useState(false);
  const checkingRef = useRef(false);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const versionDisplay = window.electronAPI?.appDisplayVersion ?? '';
  const versionDetail = window.electronAPI?.appDisplayVersionDetail ?? versionDisplay;
  const canCheckForUpdates = typeof window.electronAPI?.checkForUpdate === 'function';
  const isDownloading = status === 'downloading' || status === 'superseding';
  const isReady = status === 'ready';
  const isChecking = !isDownloading && (checking || status === 'checking');
  const readyWarningKey = isReady ? readyUpdateWarningKey(errorCode) : undefined;
  const isNativeBuildSwitch = isReady && !readyWarningKey && isSameVersionAppUpdate(version);
  const rawDownloadingTarget = isDownloading
    ? (downloadingVersion ?? (status === 'downloading' ? version : undefined))
    : undefined;
  const downloadingTarget =
    rawDownloadingTarget && !isSameVersionAppUpdate(rawDownloadingTarget)
      ? rawDownloadingTarget
      : undefined;
  const toastTargetVersion = status === 'superseding'
    ? downloadingTarget
    : (version ?? (status === 'downloading' ? downloadingVersion : undefined));
  const trustedDownload = download
    ? typeof download.total === 'number' && download.total > 0
      ? download
      : { ...download, percent: null }
    : undefined;
  const progressPercent = trustedDownload ? downloadPercentLabel(trustedDownload.percent) : null;

  const readyHint = isReady
    ? isNativeBuildSwitch
      ? `${t('update.banner.nativeBuildTitle')} · ${t('update.banner.nativeBuildSubtitle')}`
      : readyWarningKey
        ? t(readyWarningKey)
        : version
          ? t('settings.about.checkForUpdates.readyTooltipVersion', { version })
          : t('settings.about.checkForUpdates.readyTooltip')
    : undefined;

  const buttonLabel = isChecking
    ? t('settings.about.checkForUpdates.checking')
    : isDownloading
      ? progressPercent !== null
        ? t('settings.about.checkForUpdates.downloadingProgress', { progress: progressPercent })
        : t('settings.about.checkForUpdates.downloading')
      : t('settings.about.checkForUpdates.button');

  const buttonTooltip = isDownloading
    ? downloadingTarget
      ? t('settings.about.checkForUpdates.downloadingTooltipVersion', { version: downloadingTarget })
      : t('settings.about.checkForUpdates.downloadingTooltip')
    : t('settings.about.checkForUpdates.tooltip');

  const handleCheck = async () => {
    if (!canCheckForUpdates || checkingRef.current) return;
    if (!isDownloading) {
      checkingRef.current = true;
      setChecking(true);
    }
    try {
      await checkForUpdateWithToast(t, {
        version: toastTargetVersion,
        onDownloading: () => {
          checkingRef.current = false;
          if (mountedRef.current) setChecking(false);
        },
      });
    } finally {
      checkingRef.current = false;
      if (mountedRef.current) setChecking(false);
    }
  };

  const trailing = (
    <div className="flex min-w-0 items-center gap-2.5">
      <span
        title={versionDetail}
        className="truncate text-13 font-medium tabular-nums text-[var(--settings-section-title)]"
      >
        {versionDisplay}
      </span>
      {canCheckForUpdates && (
        <Button
          type="button"
          data-settings-search-action="Check for app updates immediately"
          variant="secondary"
          size="sm"
          compact
          className="-mr-1 tabular-nums"
          disabled={isChecking}
          aria-busy={isChecking || undefined}
          title={buttonTooltip}
          onClick={() => void handleCheck()}
        >
          {isChecking || isDownloading ? (
            <Spinner size={12} />
          ) : (
            <RefreshCw size={12.5} strokeWidth={1.75} aria-hidden />
          )}
          <span>{buttonLabel}</span>
        </Button>
      )}
    </div>
  );

  if (isDownloading && trustedDownload) {
    const progressLabel = downloadingTarget
      ? t('settings.about.checkForUpdates.downloadingProgressLabelVersion', {
          version: downloadingTarget,
        })
      : t('settings.about.checkForUpdates.downloadingProgressLabel');
    return (
      <SettingsField
        id={id}
        title={<span title={versionDetail}>{label}</span>}
        action={trailing}
      >
        <DownloadMeter label={progressLabel} progress={trustedDownload} />
      </SettingsField>
    );
  }

  return (
    <SettingsRow
      id={id}
      title={<span title={versionDetail}>{label}</span>}
      hint={readyHint}
      trailing={trailing}
    />
  );
}

export function InfoRow({
  id,
  label,
  value,
  title = value,
  dim = false,
}: {
  id?: string;
  label: string;
  value: string;
  title?: string;
  dim?: boolean;
}) {
  return (
    <SettingsRow
      id={id}
      title={<span title={title}>{label}</span>}
      trailing={
        <span
          title={title}
          className={cn(
            'truncate text-13 font-medium',
            dim
              ? 'text-[var(--text-secondary)]'
              : 'text-[var(--settings-section-title)]',
          )}
        >
          {value}
        </span>
      }
    />
  );
}

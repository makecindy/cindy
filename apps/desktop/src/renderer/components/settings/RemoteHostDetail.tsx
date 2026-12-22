import { Button } from '@/components/ui/button';
import { Select } from '@/components/ui/select';

import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router-dom';
import { CheckCircle2, AlertCircle, Play, Upload, Sparkles, Waypoints } from 'lucide-react';

import { toast } from '@/lib/toast';
import { mapIpcErrorToI18nKey } from '@/utils/ipcError';
import { useConfirmDialog } from '@/components/ui/confirm-dialog-provider';
import { Spinner } from '@/components/ui/spinner';
import * as sessionService from '@/lib/sessionService';
import { buildCodexSyncWarning } from '@/utils/codexAuthSync';
import { remoteSshHostsStore } from '@/lib/remoteSshHostsStore';
import {
  loadSshSessionModelSelection,
  sshModelSelectionErrorKeys,
} from '@/features/cc-agent/sshSessionModelSelection';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent } from '@/contexts/dataOwnerGeneration';

type AgentKind = RemoteAgentKind;
const AGENT_KINDS: ReadonlyArray<AgentKind> = ['claude-code', 'codex', 'pi'];

interface AgentRowState {
  loading: boolean;
  probe: RemoteAgentProbe | null;
  installing: boolean;
  installLog: string[];
}

const EMPTY_AGENT_STATE: AgentRowState = {
  loading: false,
  probe: null,
  installing: false,
  installLog: [],
};

interface Props {
  hostId: string;
}

export function RemoteHostDetail({ hostId }: Props) {
  const { t } = useTranslation();
  const { confirm } = useConfirmDialog();
  const [agents, setAgents] = useState<Record<AgentKind, AgentRowState>>(() => ({
    'claude-code': { ...EMPTY_AGENT_STATE },
    codex: { ...EMPTY_AGENT_STATE },
    pi: { ...EMPTY_AGENT_STATE },
  }));
  const [codexSyncBusy, setCodexSyncBusy] = useState(false);

  const updateAgent = useCallback(
    (kind: AgentKind, patch: Partial<AgentRowState>) => {
      setAgents((prev) => ({ ...prev, [kind]: { ...prev[kind], ...patch } }));
    },
    [],
  );

  const probe = useCallback(
    async (kind: AgentKind) => {
      updateAgent(kind, { loading: true });
      try {
        const { probe: result } = await window.electronAPI.remoteSsh.probeAgent(hostId, kind);
        updateAgent(kind, { loading: false, probe: result });
      } catch (err) {
        updateAgent(kind, { loading: false });
        toast.error(
          t(mapIpcErrorToI18nKey(err, { fallback: 'settings.remote.toast.probeFailed' })),
        );
      }
    },
    [hostId, t, updateAgent],
  );

  useEffect(() => {
    void probe('claude-code');
    void probe('codex');
    void probe('pi');
  }, [probe]);

  useEffect(() => {
    const off = window.electronAPI.remoteSsh.onInstallProgress((payload) => {
      if (payload.hostId !== hostId) return;
      const kind = payload.agentKind;
      const ev = payload.event;
      setAgents((prev) => {
        const cur = prev[kind];
        const nextLog = [...cur.installLog, formatProgressLine(ev)];
        return { ...prev, [kind]: { ...cur, installLog: nextLog } };
      });
    });
    return () => off();
  }, [hostId]);

  const install = useCallback(
    async (kind: AgentKind) => {
      updateAgent(kind, { installing: true, installLog: [] });
      try {
        const { result } = await window.electronAPI.remoteSsh.installAgent(hostId, kind);
        updateAgent(kind, {
          installing: false,
          probe: {
            agentKind: kind,
            nodeReady: result.nodeVersion != null,
            nodeVersion: result.nodeVersion,
            installed: result.installed,
            installedVersion: result.installedVersion,
            installDir: result.installDir,
            binaryPath: result.binaryPath,
            error: result.error,
          },
        });
        toast.success(t('settings.remote.toast.installed', { name: agentDisplayName(kind, t) }));
      } catch (err) {
        updateAgent(kind, { installing: false });
        toast.error(
          t(mapIpcErrorToI18nKey(err, { fallback: 'settings.remote.toast.installFailed' })),
        );
      }
    },
    [hostId, t, updateAgent],
  );

  const uninstall = useCallback(
    async (kind: AgentKind) => {
      updateAgent(kind, { loading: true });
      try {
        await window.electronAPI.remoteSsh.uninstallAgent(hostId, kind);
        await probe(kind);
        toast.success(t('settings.remote.toast.uninstalled'));
      } catch (err) {
        updateAgent(kind, { loading: false });
        toast.error(
          t(mapIpcErrorToI18nKey(err, { fallback: 'settings.remote.toast.uninstallFailed' })),
        );
      }
    },
    [hostId, probe, t, updateAgent],
  );

  const installedKinds = useMemo<AgentKind[]>(
    () => AGENT_KINDS.filter((k) => agents[k].probe?.installed),
    [agents],
  );

  const syncCodexAuth = useCallback(async () => {
    if (codexSyncBusy) return;
    setCodexSyncBusy(true);
    try {
      const status = await window.electronAPI.remoteSsh.checkCodexAuth(hostId);
      if (!status.localExists) {
        toast.error(t('settings.remote.toast.codexSyncNoLocal'));
        return;
      }

      const description = buildCodexSyncWarning(
        hostId,
        status.remoteExists,
        status.remoteMtime,
        t,
      );
      const ok = await confirm({
        title: t('settings.remote.codexSync.confirmTitle'),
        description,
        confirmText: status.remoteExists
          ? t('settings.remote.codexSync.confirmOverwrite')
          : t('settings.remote.codexSync.confirmPush'),
        cancelText: t('settings.remote.add.cancel'),
        autoFocusConfirm: false,
      });
      if (!ok) return;

      const syncResult = await window.electronAPI.remoteSsh.syncCodexAuth(hostId);
      if (!syncResult.daemonRestart.ok) {
        toast.error(t('settings.remote.toast.codexSyncDoneDaemonRestartFailed'));
      } else if (syncResult.daemonRestart.deferred) {
        toast.success(t('settings.remote.toast.codexSyncDeferred'));
      } else {
        toast.success(t('settings.remote.toast.codexSyncDone'));
      }
    } catch (err) {
      toast.error(
        t(mapIpcErrorToI18nKey(err, { fallback: 'settings.remote.toast.codexSyncFailed' })),
      );
    } finally {
      setCodexSyncBusy(false);
    }
  }, [codexSyncBusy, hostId, confirm, t]);

  return (
    <div
      className="flex flex-col gap-4 px-5 py-4"
      style={{ borderTop: '1px solid var(--settings-theme-card-border)' }}
    >
      <div className="flex flex-col gap-3">
        <p
          className="text-13 font-medium"
          style={{ color: 'var(--settings-section-sublabel)' }}
        >
          {t('settings.remote.detail.agentSetupTitle')}
        </p>
        {AGENT_KINDS.map((kind) => (
          <AgentInstallRow
            key={kind}
            kind={kind}
            state={agents[kind]}
            onInstall={() => install(kind)}
            onUninstall={() => uninstall(kind)}
            onProbe={() => probe(kind)}
            onSyncAuth={
              kind === 'codex' && agents.codex.probe?.installed
                ? syncCodexAuth
                : null
            }
            syncAuthBusy={kind === 'codex' && codexSyncBusy}
          />
        ))}
      </div>

      {installedKinds.length > 0 && (
        <QuickTestPanel hostId={hostId} availableKinds={installedKinds} />
      )}

      <AgentProxyTunnelCard hostId={hostId} />

      {agents.codex.probe?.installed && (
        <StartRemoteSessionPanel hostId={hostId} />
      )}
    </div>
  );
}

function AgentProxyTunnelCard({ hostId }: { hostId: string }) {
  const { t } = useTranslation();
  const snap = useSyncExternalStore(
    (cb) => remoteSshHostsStore.subscribe(cb),
    () => remoteSshHostsStore.get()?.find((h) => h.config.id === hostId) ?? null,
  );
  useEffect(() => {
    void remoteSshHostsStore.ensure().catch(() => {});
  }, []);

  const pref = snap?.agentProxy ?? null;
  const tunnel = snap?.agentProxyTunnel ?? null;
  if (!pref && !tunnel?.lastError) return null;
  const localTarget = pref?.mode === 'tunnel' ? `${pref.localHost}:${pref.localPort}` : '';

  let icon;
  let text: string;
  let isError = false;
  if (!pref) {
    icon = <AlertCircle size={14} />;
    text = t('settings.remote.detail.agentProxyError', { message: tunnel?.lastError ?? '' });
    isError = true;
  } else if (pref.mode === 'env') {
    if (tunnel?.phase === 'error' && tunnel.lastError) {
      icon = <AlertCircle size={14} />;
      text = t('settings.remote.detail.agentProxyError', { message: tunnel.lastError });
      isError = true;
    } else if (snap?.status === 'ready' && tunnel?.phase === 'active') {
      icon = <CheckCircle2 size={14} />;
      text = t('settings.remote.detail.agentProxyEnvInfo', { url: pref.proxyUrl });
    } else {
      icon = <Spinner size={12} />;
      text = t('settings.remote.detail.agentProxyEnvPending', { url: pref.proxyUrl });
    }
  } else if (tunnel?.phase === 'active' && tunnel.remotePort != null) {
    icon = <CheckCircle2 size={14} />;
    text = t('settings.remote.detail.agentProxyActive', {
      port: tunnel.remotePort,
      target: localTarget,
    });
  } else if (snap?.status !== 'ready' || tunnel?.phase === 'paused') {
    icon = <AlertCircle size={14} />;
    text = t('settings.remote.detail.agentProxyWaiting', { target: localTarget });
  } else if (tunnel?.phase === 'port-busy') {
    icon = <Spinner size={12} />;
    text = t('settings.remote.detail.agentProxyPortBusy', {
      port: tunnel.remotePort ?? pref.remotePort,
    });
  } else if (tunnel?.lastError && tunnel.phase === 'error') {
    icon = <AlertCircle size={14} />;
    text = t('settings.remote.detail.agentProxyError', { message: tunnel.lastError });
    isError = true;
  } else {
    icon = <Spinner size={12} />;
    text = t('settings.remote.detail.agentProxyPending', { target: localTarget });
  }

  return (
    <div className="flex flex-col gap-2">
      <p
        className="text-13 font-medium"
        style={{ color: 'var(--settings-section-sublabel)' }}
      >
        {t('settings.remote.detail.agentProxyTitle')}
      </p>
      <div
        className="flex items-center gap-2 rounded-lg p-3 text-12"
        style={{
          border: '1px solid var(--settings-theme-card-border)',
          color: isError ? 'var(--error-fg)' : 'var(--settings-integration-subtitle)',
        }}
      >
        <Waypoints size={14} className="shrink-0" />
        {icon}
        <span className="break-all">{text}</span>
      </div>
    </div>
  );
}

interface StartRemoteSessionPanelProps {
  hostId: string;
}

export function StartRemoteSessionPanel({ hostId }: StartRemoteSessionPanelProps) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const { confirm } = useConfirmDialog();
  const [workdir, setWorkdir] = useState<string>('~');
  const [busy, setBusy] = useState(false);

  const handleStart = useCallback(async () => {
    if (busy) return;
    const dir = workdir.trim();
    if (!dir) {
      toast.error(t('settings.remote.startSession.errorWorkdirEmpty'));
      return;
    }
    setBusy(true);
    try {
      const owner = getDataOwnerGeneration();
      const resolveSelection = () => loadSshSessionModelSelection(hostId);
      const initialSelection = await resolveSelection();
      if (!isDataOwnerGenerationCurrent(owner)) return;
      if (!initialSelection.ok) {
        toast.error(t(sshModelSelectionErrorKeys[initialSelection.reason]));
        return;
      }
      const stat = await window.electronAPI.remoteSsh.statRemotePath(hostId, dir);
      let resolvedPath = stat.resolvedPath;
      if (stat.kind === 'file') {
        toast.error(t('settings.remote.startSession.errorWorkdirIsFile', { path: resolvedPath }));
        return;
      }
      if (stat.kind === 'missing') {
        const ok = await confirm({
          title: t('settings.remote.startSession.confirmCreateTitle'),
          description: t('settings.remote.startSession.confirmCreateDescription', {
            path: resolvedPath,
            hostId,
          }),
          confirmText: t('settings.remote.startSession.confirmCreateOk'),
          cancelText: t('settings.remote.add.cancel'),
        });
        if (!ok) return;
        const mk = await window.electronAPI.remoteSsh.mkdirPRemote(hostId, dir);
        resolvedPath = mk.resolvedPath;
      }
      if (!isDataOwnerGenerationCurrent(owner)) return;
      const selection = await resolveSelection();
      if (!isDataOwnerGenerationCurrent(owner)) return;
      if (!selection.ok) {
        toast.error(t(sshModelSelectionErrorKeys[selection.reason]));
        return;
      }
      const session = await sessionService.create({
        agentKind: 'codex',
        workingDir: resolvedPath,
        workspaceKind: 'project',
        permissionMode: 'auto',
        model: selection.model,
        providerId: selection.providerId,
        effort: selection.effort ?? '',
        fastMode: selection.fastMode,
        remoteHostId: hostId,
      });
      toast.success(t('settings.remote.startSession.created', { hostId }));
      navigate(`/cc-agent/${session.id}`);
    } catch (err) {
      toast.error(
        t(mapIpcErrorToI18nKey(err, { fallback: 'settings.remote.startSession.createFailed' })),
      );
    } finally {
      setBusy(false);
    }
  }, [hostId, workdir, navigate, t, confirm, busy]);

  return (
    <div
      className="flex flex-col gap-3 rounded-lg p-3"
      style={{ border: '1px solid var(--settings-theme-card-border)' }}
    >
      <div className="flex flex-col gap-0.5">
        <p
          className="text-13 font-medium leading-tight flex items-center gap-1.5"
          style={{ color: 'var(--settings-section-title)' }}
        >
          <Sparkles size={14} />
          {t('settings.remote.startSession.title')}
        </p>
        <p
          className="text-11"
          style={{ color: 'var(--settings-integration-subtitle)' }}
        >
          {t('settings.remote.startSession.hint')}
        </p>
      </div>
      <div className="flex items-center gap-2">
        <input data-settings-search-action="Enter the remote working directory for this run"
          type="text"
          value={workdir}
          onChange={(e) => setWorkdir(e.target.value)}
          disabled={busy}
          placeholder="~/projects/my-repo"
          className="flex-1 h-8 rounded-full border bg-transparent px-3 text-12 outline-none"
          style={{
            borderColor: 'var(--settings-theme-card-border)',
            color: 'var(--settings-section-title)',
            fontFamily: 'var(--app-font-code, var(--app-font-code-default))',
          }}
        />
        <Button
          variant="secondary"
          size="md"
          compact
          loading={busy}
          type="button"
          onClick={handleStart}
          disabled={busy || !workdir.trim()}
        >
          <Play size={12} />
          {t('settings.remote.startSession.start')}
        </Button>
      </div>
    </div>
  );
}

interface AgentRowProps {
  kind: AgentKind;
  state: AgentRowState;
  onInstall: () => void;
  onUninstall: () => void;
  onProbe: () => void;
  onSyncAuth: (() => void) | null;
  syncAuthBusy: boolean;
}

function AgentInstallRow({
  kind,
  state,
  onInstall,
  onUninstall,
  onProbe,
  onSyncAuth,
  syncAuthBusy,
}: AgentRowProps) {
  const { t } = useTranslation();
  const { probe, installing, loading, installLog } = state;
  const installed = probe?.installed ?? false;
  const busy = installing || loading;

  let statusIcon;
  let statusText: string;
  if (installing) {
    statusIcon = <Spinner size={14} />;
    statusText = t('settings.remote.detail.statusInstalling');
  } else if (loading) {
    statusIcon = <Spinner size={14} />;
    statusText = t('settings.remote.detail.statusProbing');
  } else if (installed) {
    statusIcon = <CheckCircle2 size={14} />;
    statusText = probe?.installedVersion ?? t('settings.remote.detail.statusInstalled');
  } else if (probe?.error) {
    statusIcon = <AlertCircle size={14} />;
    statusText = probe.error;
  } else {
    statusIcon = null;
    statusText = t('settings.remote.detail.statusNotInstalled');
  }

  return (
    <div
      className="flex flex-col gap-2 rounded-lg p-3"
      style={{ border: '1px solid var(--settings-theme-card-border)' }}
    >
      <div className="flex items-center gap-3">
        <div className="flex flex-1 flex-col gap-0.5 min-w-0">
          <span
            className="text-13 font-medium leading-tight"
            style={{ color: 'var(--settings-section-title)' }}
          >
            {agentDisplayName(kind, t)}
          </span>
          <div
            className="flex items-center gap-1.5 text-12"
            style={{ color: 'var(--settings-integration-subtitle)' }}
          >
            {statusIcon}
            <span className="truncate">{statusText}</span>
          </div>
        </div>
        <div className="flex items-center gap-2">
          {onSyncAuth && (
            <Button
              variant="secondary"
              size="sm"
              compact
              loading={syncAuthBusy}
              type="button"
              onClick={onSyncAuth}
              disabled={busy || syncAuthBusy}
              title={t('settings.remote.detail.button.syncAuthTip')}
            >
              <Upload size={12} />
              <span className="relative top-px">{t('settings.remote.detail.button.syncAuth')}</span>
            </Button>
          )}
          {installed && (
            <Button
              variant="secondary"
              size="sm"
              compact
              type="button"
              onClick={onUninstall}
              disabled={busy}
            >
              <span className="relative top-px">{t('settings.remote.detail.button.uninstall')}</span>
            </Button>
          )}
          <Button
            variant="secondary"
            size="sm"
            compact
            type="button"
            onClick={onInstall}
            disabled={busy}
          >
            <span className="relative top-px">{installed
              ? t('settings.remote.detail.button.reinstall')
              : t('settings.remote.detail.button.install')}</span>
          </Button>
          {!installing && !installed && (
            <Button
              variant="secondary"
              size="sm"
              compact
              type="button"
              onClick={onProbe}
              disabled={busy}
            >
              <span className="relative top-px">{t('settings.remote.detail.button.refresh')}</span>
            </Button>
          )}
        </div>
      </div>

      {(installing || installLog.length > 0) && (
        <pre
          className="max-h-32 overflow-auto rounded-lg border p-2 text-11 leading-tight"
          style={{
            backgroundColor: 'var(--settings-input-bg, #faf9f5)',
            borderColor: 'var(--settings-input-border, #d7d7d4)',
            color: 'var(--settings-input-text, #262626)',
            fontFamily: 'var(--app-font-code, var(--app-font-code-default))',
            margin: 0,
          }}
        >
          {installLog.join('\n')}
        </pre>
      )}
    </div>
  );
}

interface QuickTestPanelProps {
  hostId: string;
  availableKinds: AgentKind[];
}

function QuickTestPanel({ hostId, availableKinds }: QuickTestPanelProps) {
  const { t } = useTranslation();
  const [pickedKind, setPickedKind] = useState<AgentKind>(availableKinds[0]);
  const [prompt, setPrompt] = useState('Say "hello from remote" and nothing else.');
  const [running, setRunning] = useState(false);
  const [result, setResult] = useState<RemoteAgentOneShotResult | null>(null);
  useEffect(() => {
    if (!availableKinds.includes(pickedKind) && availableKinds.length > 0) {
      setPickedKind(availableKinds[0]);
    }
  }, [availableKinds, pickedKind]);

  const run = useCallback(async () => {
    if (!prompt.trim()) return;
    setRunning(true);
    setResult(null);
    try {
      const { result: r } = await window.electronAPI.remoteSsh.runAgentOneShot(
        hostId,
        pickedKind,
        prompt,
      );
      setResult(r);
    } catch (err) {
      toast.error(
        t(mapIpcErrorToI18nKey(err, { fallback: 'settings.remote.toast.oneShotFailed' })),
      );
    } finally {
      setRunning(false);
    }
  }, [hostId, pickedKind, prompt, t]);

  return (
    <div className="flex flex-col gap-3">
      <p
        className="text-13 font-medium"
        style={{ color: 'var(--settings-section-sublabel)' }}
      >
        {t('settings.remote.detail.quickTestTitle')}
      </p>

      <div
        className="flex flex-col gap-2 rounded-lg p-3"
        style={{ border: '1px solid var(--settings-theme-card-border)' }}
      >
        <div className="flex items-center gap-2">
          <Select data-settings-search-action="Choose the agent for the one-shot quick test"
            size="compact"
            width="sm"
            value={pickedKind}
            onValueChange={(value) => setPickedKind(value as AgentKind)}
            disabled={running}
            label={t('settings.auxiliaryModels.chooseAgent')}
            options={availableKinds.map((k) => ({ value: k, label: agentDisplayName(k, t) }))}
          />
          <input data-settings-search-action="Enter the one-shot quick test prompt"
            type="text"
            value={prompt}
            onChange={(e) => setPrompt(e.target.value)}
            disabled={running}
            placeholder={t('settings.remote.detail.quickTestPromptPlaceholder')}
            className="h-8 flex-1 rounded-full border bg-transparent px-3 text-13 outline-none"
            style={{
              borderColor: 'var(--settings-theme-card-border)',
              color: 'var(--settings-section-title)',
            }}
            onKeyDown={(e) => { if (e.key === 'Enter' && !e.nativeEvent.isComposing && !running) void run(); }}
          />
          <Button
            variant="secondary"
            size="md"
            compact
            loading={running}
            type="button"
            onClick={run}
            disabled={running || !prompt.trim()}
          >
            <Play size={14} />
            <span className="relative top-px">{t('settings.remote.detail.button.run')}</span>
          </Button>
        </div>

        {result && <QuickTestResult result={result} />}
      </div>
    </div>
  );
}

function QuickTestResult({ result }: { result: RemoteAgentOneShotResult }) {
  const { t } = useTranslation();
  const isOk = result.exitCode === 0;
  const hasStderr = result.stderr.trim().length > 0;

  return (
    <div className="flex flex-col gap-2">
      <div
        className="flex items-center gap-2 text-11"
        style={{ color: 'var(--settings-integration-subtitle)' }}
      >
        {isOk ? (
          <CheckCircle2 size={12} />
        ) : (
          <AlertCircle size={12} />
        )}
        <span>
          {t('settings.remote.detail.quickTestExit', {
            code: result.exitCode ?? 'n/a',
            ms: result.durationMs,
          })}
        </span>
      </div>
      <pre
        className="max-h-64 overflow-auto rounded-lg border p-2 text-12 leading-snug whitespace-pre-wrap"
        style={{
          backgroundColor: 'var(--settings-input-bg, #faf9f5)',
          borderColor: 'var(--settings-input-border, #d7d7d4)',
          color: 'var(--settings-input-text, #262626)',
          fontFamily: 'var(--app-font-code, var(--app-font-code-default))',
          margin: 0,
        }}
      >
        {result.stdout || t('settings.remote.detail.quickTestNoOutput')}
      </pre>
      {hasStderr && (
        <details>
          <summary
            className="cursor-pointer text-11"
            style={{ color: 'var(--settings-integration-subtitle)' }}
          >
            {t('settings.remote.detail.quickTestStderr')}
          </summary>
          <pre
            className="mt-1 max-h-32 overflow-auto rounded-lg border p-2 text-11 whitespace-pre-wrap"
            style={{
              backgroundColor: 'var(--settings-input-bg, #faf9f5)',
              borderColor: 'var(--settings-input-border, #d7d7d4)',
              color: 'var(--error-fg)',
              fontFamily: 'var(--app-font-code, var(--app-font-code-default))',
              margin: 0,
            }}
          >
            {result.stderr}
          </pre>
        </details>
      )}
    </div>
  );
}

function agentDisplayName(kind: AgentKind, t: (k: string) => string): string {
  if (kind === 'codex') return 'Codex';
  if (kind === 'pi') return t('settings.remote.detail.piName');
  return t('settings.remote.detail.claudeCodeName');
}

function formatProgressLine(ev: RemoteAgentInstallProgress): string {
  switch (ev.kind) {
    case 'probe':              return '[probe] starting…';
    case 'install-dir':        return `[dir]   ${ev.path}`;
    case 'node-cached':        return `[node]  cached ${ev.version} (reusing)`;
    case 'node-install-start': return `[node]  downloading bundled Node v${ev.version}…`;
    case 'node-download':      return `[node]  ${ev.url}`;
    case 'node-extract':       return `[node]  extracting ${ev.basename}`;
    case 'node-install-done':  return `[node]  ready (${ev.version})`;
    case 'already-installed':  return `[skip]  already installed (${ev.version})`;
    case 'install-start':      return `[npm]   installing ${ev.pkg}`;
    case 'install-log':        return `[npm]   ${ev.line}`;
    case 'install-done':       return '[npm]   done';
    case 'ready':              return `[done]  ${ev.version}`;
    case 'error':              return `[ERR]   ${ev.message}`;
  }
}

import { i18n } from '@/i18n';

import { toast } from './toast';

const TOAST_DURATION_FAILED_MS = 8000;

interface ToastKey {
  hostId: string;
  agentKind: 'codex' | 'claude-code' | 'pi';
}

function makeKey(k: ToastKey): string {
  return `${k.hostId}::${k.agentKind}`;
}

const activeToastIds = new Map<string, string>();

function friendlyAgentName(agentKind: 'codex' | 'claude-code' | 'pi'): string {
  if (agentKind === 'codex') return 'Codex';
  if (agentKind === 'pi') return 'Pi';
  return 'Claude Code';
}

function phaseText(eventKind: string | undefined, hostId: string, agentKind: 'codex' | 'claude-code' | 'pi'): string | null {
  switch (eventKind) {
    case 'node-install-start':
    case 'node-download':
    case 'node-extract':
      return i18n.t('settings.remote.silentInstall.preparingRuntime', { hostId });
    case 'install-start':
    case 'install-log':
    case 'install-done':
      return i18n.t('settings.remote.silentInstall.installingAgent', {
        hostId,
        agent: friendlyAgentName(agentKind),
      });
    default:
      return null;
  }
}

export function handleSilentInstallStatus(payload: RemoteAgentSilentInstallStatusPush): void {
  const key = makeKey(payload);
  const existingId = activeToastIds.get(key);

  switch (payload.phase) {
    case 'started': {
      if (existingId) return;
      const msg = i18n.t('settings.remote.silentInstall.starting', {
        hostId: payload.hostId,
        agent: friendlyAgentName(payload.agentKind),
      });
      const id = toast.success(msg, { duration: 0 });
      activeToastIds.set(key, id);
      return;
    }
    case 'progress': {
      if (!existingId) return;
      const next = phaseText(payload.eventKind, payload.hostId, payload.agentKind);
      if (next) toast.update(existingId, next);
      return;
    }
    case 'done': {
      if (existingId) {
        toast.dismiss(existingId);
        activeToastIds.delete(key);
      }
      return;
    }
    case 'failed': {
      if (existingId) {
        toast.dismiss(existingId);
        activeToastIds.delete(key);
      }
      const failedMsg = i18n.t('settings.remote.silentInstall.failed', {
        hostId: payload.hostId,
        agent: friendlyAgentName(payload.agentKind),
        message: payload.message ?? '',
      });
      toast.error(failedMsg, { duration: TOAST_DURATION_FAILED_MS });
      return;
    }
  }
}

export function installSilentInstallToastListener(): () => void {
  return window.electronAPI.remoteSsh.onSilentInstallStatus(handleSilentInstallStatus);
}

import { localEngine } from '../agent-binaries/windows-local.js';
import { getReadyBinaryPath, invalidateCodexBinary, isManagedCliDisabled } from '../agent-binaries/index.js';
import { ensureCodexCliLauncher } from '../agent-binaries/codex-cli-launcher.js';
import { usesCustomEngineRoot } from '../agent-binaries/managed-root.js';
import { t } from '../i18n.desktop.js';

function engineDirectoryUnavailable(name: string): Error {
  return Object.assign(new Error(`${name} — ${t('settings.about.storage.engineRootUnavailable')}`), {
    code: 'ENGINE_DIRECTORY_UNAVAILABLE',
  });
}

export function createLaunchBinaryResolver() {
  let codexLauncherFor: string | undefined;
  return (kind: 'claude-code' | 'codex'): string => {
    const name = kind === 'claude-code' ? 'Claude Code' : 'Codex';
    if (isManagedCliDisabled(kind)) {
      throw new Error(`${name} — ${t('settings.about.harnessUninstalledError')}`);
    }
    const local = localEngine(kind);
    if (local === null) throw new Error(t('settings.about.storage.localEngineError'));
    if (local) return local.binary;
    const binary = getReadyBinaryPath(kind);
    if (!binary) {
      if (usesCustomEngineRoot()) {
        throw engineDirectoryUnavailable(name);
      }
      throw new Error(`${name} is not installed. Connect to the network, then open Settings → About to install it.`);
    }
    if (kind === 'codex' && (usesCustomEngineRoot() || codexLauncherFor !== binary)) {
      if (ensureCodexCliLauncher(binary) === 'failed' && usesCustomEngineRoot()) {
        codexLauncherFor = undefined;
        invalidateCodexBinary(binary);
        throw engineDirectoryUnavailable('Codex');
      }
      codexLauncherFor = binary;
    }
    return binary;
  };
}

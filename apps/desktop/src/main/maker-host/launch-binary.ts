import { getReadyBinaryPath, invalidateCodexBinary } from '../agent-binaries/index.js';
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
    const binary = getReadyBinaryPath(kind);
    if (!binary) {
      const name = kind === 'claude-code' ? 'Claude Code' : 'Codex';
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

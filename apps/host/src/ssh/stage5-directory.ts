import { readSshConfigDetailed, type HostSnapshot, type SshConfigDiagnostic } from '@cindy/maker-remote-ssh';
import type { AgentProxyTunnelState } from '../../../desktop/src/shared/agentProxyConfig.js';
import type { SshHostDeviceLabel } from '../../../desktop/src/shared/sshAccess.js';
import { readSshHostPrefsSnapshot } from '../../../desktop/src/main/remote-ssh/sshHostPrefsCore.js';
import { reconcileSshDirectory } from '../../../desktop/src/main/remote-ssh/remoteSshReloadCore.js';
import { isDeviceHost, projectSshHost } from '../../../desktop/src/main/remote-ssh/remoteSshSnapshotCore.js';
import type { createHostSshPool } from './pool.js';
import { sshDirectoryPaths } from './directory-write-lease.js';

export interface SshDirectoryRuntime {
  invalidate(id: string, check: () => void): Promise<void>;
  refreshDevices?(check: () => void): Promise<void>;
  device(id: string): SshHostDeviceLabel | null;
  tunnel(id: string): AgentProxyTunnelState | null;
  warn(message: string, context: Record<string, unknown>): void;
}

export function createStage5Directory(profileDir: string, homeDir: string,
  pool: ReturnType<typeof createHostSshPool>['directory'], runtime: SshDirectoryRuntime) {
  const files = sshDirectoryPaths(profileDir, homeDir);
  let warningCount = 0;
  let diagnostic: SshConfigDiagnostic['kind'] | null = null;
  let hydrated = false;
  let pins = new Set<string>();
  const reportFailure = (error: unknown) => runtime.warn('failed to reload SSH config', { error: String(error) });
  async function hydrate(check: () => void) {
    check();
    const config = await readSshConfigDetailed(pool.configFiles?.user ?? files.userConfig, { managedConfigPath: pool.configFiles?.managed ?? files.managedConfig })
      .catch(error => { check(); diagnostic = 'io'; throw error; });
    check();
    warningCount = config.warnings.length;
    diagnostic = config.diagnostic?.kind ?? null;
    if (config.diagnostic) throw new Error(config.diagnostic.message);
    await reconcileSshDirectory(config.hosts, pool, runtime.invalidate, check);
    check();
    hydrated = true;
  }
  function project(row: HostSnapshot, prefs = readSshHostPrefsSnapshot(profileDir, runtime).prefs) {
    const { id } = row.config;
    const pref = prefs[id];
    return projectSshHost(row, {
      displayName: pref?.displayName?.trim() || id, autoConnect: pref?.autoConnect === true,
      proxy: pref?.agentProxy?.enabled ? pref.agentProxy : null, tunnel: runtime.tunnel(id),
      device: isDeviceHost(row.config) ? runtime.device(id) : null,
      pinned: isDeviceHost(row.config) && row.config.strictHostKeyChecking === true && pins.has(row.config.hostKeyAlias!),
    });
  }
  return {
    hydrate, reportFailure, project,
    async ensureHydrated(check: () => void) {
      if (hydrated) return;
      try { await hydrate(check); }
      catch (error) { check(); reportFailure(error); }
    },
    async refreshPinned(check: () => void) {
      const aliases = new Set(pool.list().flatMap(({ config }) => isDeviceHost(config) ? [config.hostKeyAlias!] : []));
      const next = new Set<string>();
      if (aliases.size) {
        await runtime.refreshDevices?.(check);
        check();
        pool.reloadTrust();
      }
      for (const alias of aliases) {
        check();
        if (await pool.pinned(alias).catch(() => false)) next.add(alias);
      }
      check();
      pins = next;
    },
    snapshot() {
      const { prefs } = readSshHostPrefsSnapshot(profileDir, runtime);
      const hosts = pool.list().map(row => project(row, prefs));
      return { hosts, warningCount, diagnostic: diagnostic ? { kind: diagnostic } : null };
    },
  };
}

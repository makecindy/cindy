import { stat } from 'node:fs/promises';
import type { Maker } from '@cindy/maker-core';
import {
  BUNDLED_NODE_INSTALL_SH, ensurePiManagerDaemon, installCcManagerBundle, installPiManagerBundle,
  installRemoteAgent, probeCcManager, probePiManager, REMOTE_CC_MGR_BUNDLE_PATH, REMOTE_CC_MGR_PID_PATH,
  REMOTE_CC_MGR_SOCK_PATH, type RemoteHost,
} from '@cindy/maker-remote-ssh';
import { CC_MGR_BUNDLE_VERSION, PROTOCOL_VERSION as CC_PROTOCOL } from '@cindy/maker-cc-manager/protocol';
import { PI_MANAGER_BUNDLE_VERSION, PROTOCOL_VERSION as PI_PROTOCOL } from '@cindy/maker-pi-manager/protocol';
import { ensureCcDaemon } from '../../../desktop/src/main/maker-host/ccDaemonCore.js';
import * as pi from '../../../desktop/src/main/maker-host/piManagerRpcCore.js';
import { cleanupPiDaemons } from '../../../desktop/src/main/remote-ssh/piCleanupCore.js';
import { shellQuoteSh } from '../../../desktop/src/main/remote-ssh/remoteSshAgentTransportCore.js';
import { withRehydrateCloseSuppressed } from '../../../desktop/src/main/maker-host/rehydrateCloseSuppression.js';
import { managedSshTransport } from './managed-transport.js';

type Agent = 'cc' | 'pi';
export type UpgradeEntry = { hostId: string; agent: Agent; currentVersion: string; availableVersion: string };
export type ManagerLogger = Parameters<typeof pi.piManagerList>[1];
type ManagerHost = ReturnType<typeof managedSshTransport>;

export function ccManagerProcessScript(stop: boolean) {
  return `PID=$(cat "${REMOTE_CC_MGR_PID_PATH}" 2>/dev/null || true)
case "$PID" in *[!0-9]*|"") exit 0;; esac
ours() { case "$(ps -p "$PID" -o command= 2>/dev/null || true)" in *"${REMOTE_CC_MGR_BUNDLE_PATH}"*"--socket ${REMOTE_CC_MGR_SOCK_PATH}"*) return 0;; *) return 1;; esac; }
ours || exit 0
${stop ? 'kill "$PID" 2>/dev/null; i=0; while ours; do if [ "$i" -eq 25 ]; then ours || exit 0; kill -9 "$PID" 2>/dev/null; fi; [ "$i" -lt 40 ] || exit 1; sleep 0.1; i=$((i+1)); done' : 'echo ALIVE'}`;
}

async function ccProcess(io: ManagerHost, stop = false) {
  const script = ccManagerProcessScript(stop);
  const result = await io.exec(`bash -c ${shellQuoteSh(script)}`, { timeoutMs: stop ? 15_000 : 5_000, label: stop ? 'cc-mgr-upgrade-stop' : 'cc-mgr-alive' });
  if (result.exitCode !== 0) throw new Error('Could not verify the CC manager process');
  return result.stdout.trim() === 'ALIVE';
}

export function createOwnedManagers(ports: {
  maker(): Maker | undefined;
  bundle: Record<Agent, string>;
  log: ManagerLogger;
  installProxy(host: RemoteHost, check: () => void): () => Promise<string>;
  pending(entry: UpgradeEntry): void;
  clear(id: string, agent: Agent): void;
}) {
  return {
    async observe(host: RemoteHost, check: () => void, signal: AbortSignal) {
      const io = managedSshTransport(host, check, signal);
      await Promise.all((['cc', 'pi'] as const).map(async agent => {
        let version: string | null;
        let available: string;
        if (agent === 'cc') {
          const probe = await probeCcManager(io);
          if (!probe.ccManagerInstalled || !probe.nodeReady || probe.ccManagerProtocolVersion !== CC_PROTOCOL) return;
          version = probe.ccManagerVersion;
          available = CC_MGR_BUNDLE_VERSION;
          if (!version || version === available || !await ccProcess(io)) return;
        } else {
          const probe = await probePiManager(io);
          if (!probe.piManagerInstalled || !probe.nodeReady || probe.piManagerProtocolVersion !== PI_PROTOCOL) return;
          version = probe.piManagerVersion;
          available = PI_MANAGER_BUNDLE_VERSION;
          if (!version || version.replace(/^v/, '') === available.replace(/^v/, '') || !await pi.checkPiManagerDaemonAlive(io, probe.installDir)) return;
        }
        check();
        ports.pending({ hostId: host.id, agent, currentVersion: version, availableVersion: available });
      }));
    },
    cleanup(host: RemoteHost, check: () => void, signal?: AbortSignal) {
      return cleanupPiDaemons(managedSshTransport(host, check, signal), ports.log, () => ports.maker()?.listActiveSessions() ?? [], pi);
    },
    actions(host: RemoteHost, check: () => void, signal?: AbortSignal) {
      const io = managedSshTransport(host, check, signal);
      return {
        async closeSessions(agent: Agent, sessionId?: string) {
          const maker = ports.maker();
          if (!maker) throw new Error('SSH task runtime is unavailable');
          const asset = await stat(ports.bundle[agent]);
          if (!asset.isFile() || !asset.size) throw new Error('SSH manager bundle is unavailable');
          check();
          for (const session of maker.listActiveSessions()) {
            if (session.remoteHostId !== host.id || session.agentKind !== (agent === 'pi' ? 'pi' : 'claude-code') ||
                (sessionId && session.id !== sessionId)) continue;
            check();
            await withRehydrateCloseSuppressed(session.id, () => maker.closeSessionIfCurrent(session, 'requested'));
          }
        },
        async upgrade(agent: Agent) {
          const proxy = ports.installProxy(host, check);
          if (agent === 'cc') {
            await ccProcess(io, true);
            const runtime = await installRemoteAgent(io, 'claude-code', () => {}, proxy);
            if (!runtime.ready) throw new Error('CC runtime installation failed');
            const bundle = await installCcManagerBundle(io, { ccManagerBundlePath: ports.bundle.cc });
            if (!bundle.ready || bundle.probe.ccManagerVersion !== CC_MGR_BUNDLE_VERSION) throw new Error('CC manager upgrade failed');
          } else {
            await pi.killRemotePiManagerDaemon(io);
            if (!(await probePiManager(io)).nodeReady) {
              const node = await io.exec('bash -s', { input: await proxy() + BUNDLED_NODE_INSTALL_SH, timeoutMs: 300_000, label: 'pi-manager-node-install' });
              if (node.exitCode !== 0) throw new Error('Pi manager runtime installation failed');
            }
            const bundle = await installPiManagerBundle(io, { piManagerBundlePath: ports.bundle.pi });
            if (!bundle.ready || bundle.probe.piManagerVersion?.replace(/^v/, '') !== PI_MANAGER_BUNDLE_VERSION.replace(/^v/, '')) throw new Error('Pi manager upgrade failed');
          }
          check();
          ports.clear(host.id, agent);
        },
        async ensureDaemon(agent: Agent) {
          if (agent === 'cc') await ensureCcDaemon(io, ports.log);
          else await ensurePiManagerDaemon(io, { protocolVersion: PI_PROTOCOL });
        },
        reportDaemonFailure(agent: Agent) { ports.log.warn('SSH manager upgrade committed, daemon unavailable', { hostId: host.id, agent }); },
      };
    },
  };
}

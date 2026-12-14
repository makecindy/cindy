import type { ExecResult, ProbeResult, RemoteAgentKind } from '@cindy/maker-remote-ssh';
import { throwIpcError } from '../utils/ipcValidate.js';

export interface SshAgentExecuteOptions {
  installDir?: string;
  fromPath?: boolean;
  runtimeBinDir?: string | null;
}

export interface SshAgentActions {
  assertCurrent(): void;
  probe(kind: RemoteAgentKind): Promise<ProbeResult>;
  prepareEnvironment(kind: RemoteAgentKind): Promise<string | null>;
  execute(
    kind: RemoteAgentKind,
    binary: string,
    env: string | null,
    prompt: string,
    options?: SshAgentExecuteOptions,
  ): Promise<ExecResult>;
  uninstall(kind: RemoteAgentKind): Promise<void>;
  closeSessions(agent: 'cc' | 'pi', sessionId?: string): Promise<void>;
  upgrade(agent: 'cc' | 'pi'): Promise<void>;
  ensureDaemon(agent: 'cc' | 'pi'): Promise<void>;
  reportDaemonFailure(agent: 'cc' | 'pi', error: unknown): void;
}

export function createSshAgentActions(hostId: string, target: SshAgentActions, checkAdmission?: () => void) {
  const check = () => { checkAdmission?.(); target.assertCurrent(); };
  return {
    async probe(kind: RemoteAgentKind) {
      check();
      try {
        const {
          agentKind,
          nodeReady,
          nodeVersion,
          installed,
          installedVersion,
          installDir,
          binaryPath,
          error,
        } = await target.probe(kind);
        check();
        return {
          probe: {
            agentKind,
            nodeReady,
            nodeVersion,
            installed,
            installedVersion,
            installDir,
            binaryPath,
            error,
          },
        };
      } catch (err) {
        check();
        throwIpcError('SSH_EXEC_FAILED', `probe failed: ${String((err as Error).message ?? err)}`);
      }
    },
    async oneShot(kind: RemoteAgentKind, prompt: string) {
      check();
      const probe = await target.probe(kind);
      check();
      if (!probe.installed || !probe.binaryPath) {
        throwIpcError('SSH_AGENT_NOT_INSTALLED', `${kind} is not installed on ${hostId}; click Install first`);
      }
      const env = await target.prepareEnvironment(kind);
      check();
      const started = Date.now();
      try {
        const { stdout, stderr, exitCode, signal } = await target.execute(kind, probe.binaryPath, env, prompt, {
          installDir: probe.installDir,
          fromPath: probe.fromPath,
          runtimeBinDir: probe.runtimeBinDir,
        });
        check();
        return { result: { stdout, stderr, exitCode, signal, durationMs: Date.now() - started } };
      } catch (err) {
        check();
        throwIpcError('SSH_EXEC_FAILED', String((err as Error).message ?? err));
      }
    },
    async uninstall(kind: RemoteAgentKind) {
      check();
      try {
        await target.uninstall(kind);
        check();
        return { ok: true as const };
      } catch (err) {
        check();
        throwIpcError('SSH_EXEC_FAILED', String((err as Error).message ?? err));
      }
    },
    async forceUpgrade(agent: 'cc' | 'pi', sessionId?: string) {
      check();
      try {
        await target.closeSessions(agent, sessionId);
        check();
        await target.upgrade(agent);
        check();
        try {
          await target.ensureDaemon(agent);
        } catch (error) {
          check();
          target.reportDaemonFailure(agent, error);
          return { ok: true as const, daemonReady: false };
        }
        check();
        return { ok: true as const, daemonReady: true };
      } catch (err) {
        check();
        throwIpcError('SSH_INSTALL_FAILED', `${agent}-mgr upgrade failed: ${String((err as Error)?.message ?? err)}`);
      }
    },
  };
}

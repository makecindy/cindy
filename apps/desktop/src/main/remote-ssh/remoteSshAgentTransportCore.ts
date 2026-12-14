import {
  probeRemoteAgent,
  REMOTE_SERVER_SCHEMA_VERSION,
  uninstallRemoteAgent,
  type RemoteAgentKind,
  type RemoteHost,
} from '@cindy/maker-remote-ssh';
import { throwIpcError } from '../utils/ipcValidate.js';
import { serializeEnvBlock } from './env-block.js';
import type { SshAgentActions, SshAgentExecuteOptions } from './remoteSshActionsCore.js';

export interface SshAgentPlatform {
  getRemoteClaudeEnv(): Record<string, string> | null;
  readClaudeApiKey(): string | null;
  claudeUpstreamEndpoint(): string;
  proxyEnv(host: RemoteHost, check: () => void): Promise<Record<string, string> | null>;
  reconcileCodexProxy(host: RemoteHost, check: () => void): Promise<{ deferredForLiveTurn?: boolean; markerChanged: boolean; daemonRestarted: boolean }>;
  cleanupPi(host: RemoteHost, check: () => void): Promise<void>;
  reportCleanupFailure(hostId: string, error: unknown): void;
  forgetInstalled(hostId: string, kind: RemoteAgentKind): void;
}

export function createSshAgentTransport(
  host: RemoteHost, platform: SshAgentPlatform, check: () => void, signal?: AbortSignal,
): Pick<SshAgentActions, 'probe' | 'execute' | 'prepareEnvironment' | 'uninstall'> {
  const transport: Pick<RemoteHost, 'exec'> = {
    exec(command, options) {
      check();
      return host.exec(command, { ...options, signal, beforeDispatch: check, beforeInput: check });
    },
  };
  return {
    probe: kind => probeRemoteAgent(transport, kind),
    async prepareEnvironment(agentKind) {
      let envBlock: string | null = null;
      if (agentKind === 'claude-code') {
        const env = platform.getRemoteClaudeEnv();
        if (!env) {
          throwIpcError(
            'SSH_AGENT_NOT_INSTALLED',
            'Cindy AI is not connected in Cindy; connect it in Settings → Model Providers first',
          );
        }
        const proxyEnv = await platform.proxyEnv(host, check);
        const envWithProxy = proxyEnv ? { ...env, ...proxyEnv } : env;
        envBlock = serializeEnvBlock(envWithProxy);
      } else if (agentKind === 'pi') {
        const apiKey = platform.readClaudeApiKey();
        const endpoint = platform.claudeUpstreamEndpoint().trim();
        if (!apiKey || !endpoint) {
          throwIpcError(
            'SSH_AGENT_NOT_INSTALLED',
            'Cindy AI is not connected in Cindy; connect it in Settings → Model Providers first',
          );
        }
        if (/[\r\n]/.test(endpoint)) {
          throwIpcError('SSH_EXEC_FAILED', 'pi endpoint contains newline — refusing to build remote models.json');
        }
        const modelsDir = '$HOME/.xdt-server/v1/pi-oneshot';
        const modelsJson = buildRemotePiQuickTestModelsJson(endpoint);
        const mkModelsCmd = [
          `mkdir -p ${modelsDir}`,
          `cat > ${modelsDir}/models.json <<'PIEOF'`,
          modelsJson,
          'PIEOF',
        ].join('\n');
        const mkResult = await transport.exec(`bash -c ${shellQuoteSh(mkModelsCmd)}`, {
          timeoutMs: 15_000,
          label: 'pi-oneshot-mkmodels',
        });
        if (mkResult.exitCode !== 0) {
          throwIpcError('SSH_EXEC_FAILED', `pi models.json write failed: ${mkResult.stderr.trim().slice(0, 200)}`);
        }
        const proxyEnv = await platform.proxyEnv(host, check);
        envBlock = serializeEnvBlock({
          CINDY_PI_API_KEY: apiKey,
          PI_CODING_AGENT_DIR: modelsDir,
          ...(proxyEnv ?? {}),
        });
      } else {
        const reconciled = await platform.reconcileCodexProxy(host, check);
        if (reconciled.deferredForLiveTurn) {
          throwIpcError(
            'INTERNAL',
            'agent-proxy settings changed while a remote turn is running; quick test deferred — retry after the current task finishes',
          );
        }
        if (reconciled.markerChanged && !reconciled.daemonRestarted) {
          throwIpcError(
            'INTERNAL',
            'codex daemon survived pkill after agent-proxy env change; quick test would run with the wrong network route (retry or restart the host)',
          );
        }
      }
      return envBlock;
    },
    execute(kind, binary, env, prompt, options) {
      const cmd = oneShotCommand(kind, binary, env != null, options);
      return transport.exec(cmd, {
        input: env == null ? prompt : `${env}\n\n${prompt}`,
        timeoutMs: 120_000,
        label: `${kind} one-shot`,
      });
    },
    async uninstall(agentKind) {
      if (agentKind === 'pi') {
        try {
          await platform.cleanupPi(host, check);
        } catch (err) {
          check();
          platform.reportCleanupFailure(host.id, err);
        }
      }
      await uninstallRemoteAgent(transport, agentKind);
      check();
      platform.forgetInstalled(host.id, agentKind);
    },
  };
}

export function buildRemotePiQuickTestModelsJson(endpoint: string): string {
  const trimmed = endpoint.trim().replace(/\/+$/, '');
  const baseUrl = trimmed.endsWith('/v1') ? trimmed : `${trimmed}/v1`;
  return JSON.stringify({
    providers: {
      cindy: {
        baseUrl,
        api: 'openai-responses',
        apiKey: '$CINDY_PI_API_KEY',
        models: [{ id: 'dummy-quick', name: 'Quick Test' }],
      },
    },
  });
}

function oneShotCommand(
  agentKind: RemoteAgentKind,
  binaryPath: string,
  expectEnvBlock: boolean,
  options?: SshAgentExecuteOptions,
): string {
  let envSetup: string;
  if (agentKind === 'codex') {
    const codexHome = binaryPath.replace(/\/packages\/standalone\/current\/codex$/, '');
    const installRoot = codexHome.replace(/\/codex-home$/, '');
    const markerPath = `${installRoot}/agent-proxy.env`;
    envSetup = [
      `export CODEX_HOME=${shellQuoteSh(codexHome)}`,
      `if [ -f ${shellQuoteSh(markerPath)} ]; then . ${shellQuoteSh(markerPath)}; fi`,
    ].join('\n');
  } else if (agentKind === 'pi') {
    envSetup = '';
  } else if (!options?.fromPath && /\/node_modules\/\.bin\/[^/]+$/.test(binaryPath)) {
    const installDir = binaryPath.replace(/\/node_modules\/\.bin\/[^/]+$/, '');
    const nodeBinDir = `${installDir}/node/bin`;
    envSetup = `export PATH=${shellQuoteSh(nodeBinDir)}:"$PATH"`;
  } else {
    const pathEntries: string[] = [];
    const addDir = (dir: string | null | undefined) => {
      if (!dir || !dir.startsWith('/')) return;
      const quoted = shellQuoteSh(dir);
      if (!pathEntries.includes(quoted)) pathEntries.push(quoted);
    };
    addDir(options?.runtimeBinDir);
    const lastSlash = binaryPath.lastIndexOf('/');
    if (lastSlash > 0) addDir(binaryPath.slice(0, lastSlash));
    const npmPrefix = binaryPath.replace(/\/lib\/node_modules\/.+$/, '');
    if (npmPrefix !== binaryPath && npmPrefix.startsWith('/')) {
      addDir(`${npmPrefix}/bin`);
    }
    if (options?.installDir && options.installDir.startsWith('/')) {
      addDir(`${options.installDir}/node/bin`);
    } else {
      const bundledFallback = `"$HOME/.xdt-server/${REMOTE_SERVER_SCHEMA_VERSION}/node/bin"`;
      if (!pathEntries.includes(bundledFallback)) pathEntries.push(bundledFallback);
    }
    envSetup = pathEntries.length > 0 ? `export PATH=${pathEntries.join(':')}:"$PATH"` : '';
  }

  const agentArgs = agentKind === 'codex' ? 'exec --skip-git-repo-check -' : agentKind === 'pi' ? '--print --model cindy/dummy-quick --offline' : '--print';
  const exec = `exec ${shellQuoteSh(binaryPath)} ${agentArgs}`;

  let script: string;
  if (expectEnvBlock) {
    script = `
      while IFS= read -r LINE; do
        [ -z "$LINE" ] && break
        # 轮 42 P2(codex-connector):export "$LINE" 赋值时不递归展开 \$HOME,
        # 值为 \$HOME/... 的 env(如 PI_CODING_AGENT_DIR)会以字面 \$HOME 传给
        # 远端 agent(找不到 models.json → Unknown provider)。对 \$HOME/ 前缀
        # 显式展开为 \$HOME/... (只改前缀, 无 eval, 注入安全)。
        # 注意: pattern 用纯 POSIX glob(*=\$HOME/*), **禁用 extglob**(?(...)
        # 在 Bash 默认 extglob=off 时是语法错误, 会让整个 wrapper 失败)。
        # 注意2(轮 42 P2 fresh evidence):pattern/参数展开里的 \$HOME 必须转义成
        # 字面 \$ —— 不转义时 bash 会把 pattern 里的 \$HOME 先展开成 /home/user,
        # 匹配不到 env 值里的字面 \$HOME 前缀(KEY 取整行, models.json 仍找不到)。
        # KEY/value 里的 \$KEY / \$HOME 保持展开(前者取变量名, 后者取实际 home)。
        # 转义层级:JS 模板里反斜杠+左花括号输出参数展开标记, 反斜杠+反斜杠+美元符
        # 输出字面美元符(bash 不展开)。
        case "$LINE" in
          *=\\$HOME/*)
            KEY="\${LINE%%=\\$HOME/*}"
            export "\$KEY"="$HOME/\${LINE#*=\\$HOME/}"
            ;;
          *) export "$LINE" ;;
        esac
      done
      ${envSetup}
      ${exec}
    `;
  } else {
    script = `
      ${envSetup}
      ${exec}
    `;
  }
  return `bash -c ${shellQuoteSh(script.trim())}`;
}

export function shellQuoteSh(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

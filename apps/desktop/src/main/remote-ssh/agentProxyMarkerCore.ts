import { REMOTE_AGENT_PROXY_ENV_PATH, REMOTE_INSTALL_ROOT, type RemoteHost } from '@cindy/maker-remote-ssh';
import type { SshHostAgentProxyPref } from '../../shared/agentProxyConfig.js';
import { shellQuoteSh } from './remoteSshAgentTransportCore.js';

export function resolveAgentProxyUrl(pref: SshHostAgentProxyPref): string {
  return pref.mode === 'env' ? pref.proxyUrl : `http://127.0.0.1:${pref.remotePort}`;
}

export function buildAgentProxyEnv(proxyUrl: string): Record<string, string> {
  const noProxy = 'localhost,127.0.0.1,::1';
  return {
    HTTPS_PROXY: proxyUrl,
    HTTP_PROXY: proxyUrl,
    NO_PROXY: noProxy,
    https_proxy: proxyUrl,
    http_proxy: proxyUrl,
    no_proxy: noProxy,
  };
}

export function buildAgentProxyEnvUppercase(proxyUrl: string): Record<string, string> {
  const { HTTPS_PROXY, HTTP_PROXY, NO_PROXY } = buildAgentProxyEnv(proxyUrl);
  return { HTTPS_PROXY, HTTP_PROXY, NO_PROXY };
}

export function buildAgentProxyMarkerContent(proxyUrl: string): string {
  const lines = ['# Written by Cindy — agent proxy tunnel env. Sourced by the codex daemon wrapper.'];
  for (const [key, value] of Object.entries(buildAgentProxyEnv(proxyUrl))) {
    lines.push(`export ${key}='${value}'`);
  }
  lines.push('');
  return lines.join('\n');
}

export async function readRemoteMarker(host: Pick<RemoteHost, 'exec'>): Promise<string | null> {
  const result = await host.exec(
    `bash -c 'cat "${REMOTE_AGENT_PROXY_ENV_PATH}" 2>/dev/null || true'`,
    { timeoutMs: 10_000, label: 'read-agent-proxy-marker' },
  );
  const content = result.stdout.trim();
  return content ? content : null;
}

export async function writeRemoteMarker(host: Pick<RemoteHost, 'exec'>, content: string | null): Promise<void> {
  if (content == null) {
    const result = await host.exec(`bash -c 'rm -f "${REMOTE_AGENT_PROXY_ENV_PATH}"'`, {
      timeoutMs: 10_000,
      label: 'delete-agent-proxy-marker',
    });
    if (result.exitCode !== 0) {
      throw new Error(
        `delete agent-proxy marker failed (exit ${result.exitCode}): ${result.stderr.trim().slice(0, 200)}`,
      );
    }
    return;
  }
  const result = await host.exec(
    `bash -c 'mkdir -p "${REMOTE_INSTALL_ROOT}" && cat > "${REMOTE_AGENT_PROXY_ENV_PATH}"'`,
    { timeoutMs: 10_000, label: 'write-agent-proxy-marker', input: content },
  );
  if (result.exitCode !== 0) {
    throw new Error(
      `write agent-proxy marker failed (exit ${result.exitCode}): ${result.stderr.trim().slice(0, 200)}`,
    );
  }
}

export async function stopProxyCodexDaemon(host: Pick<RemoteHost, 'exec'>) {
  const killScript = `
USER_NAME=$(id -un 2>/dev/null)
if [ -z "$USER_NAME" ]; then echo "id -un returned empty" >&2; exit 2; fi
PAT='\\.xdt-server.*codex-home.*[c]odex app-server'
pkill -u "$USER_NAME" -f "$PAT"
rc=$?
case "$rc" in
  0) ;;
  1) exit 0 ;;
  *) echo "pkill rc=$rc" >&2; exit "$rc" ;;
esac
i=0
while [ $i -lt 5 ]; do
  pgrep -u "$USER_NAME" -f "$PAT" >/dev/null 2>&1 || exit 0
  i=$((i+1)); sleep 1
done
pkill -9 -u "$USER_NAME" -f "$PAT" 2>/dev/null || true
i=0
while [ $i -lt 2 ]; do
  pgrep -u "$USER_NAME" -f "$PAT" >/dev/null 2>&1 || exit 0
  i=$((i+1)); sleep 1
done
echo "daemon still alive after TERM(5s)+KILL(2s)" >&2
exit 3
`;
  return host.exec(`bash -c ${shellQuoteSh(killScript)}`, { timeoutMs: 15_000, label: 'kill-codex-daemon' });
}

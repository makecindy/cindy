import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

const ENDPOINT_FILE = 'host-endpoint.json';

/** Called only while holding the profile's service lease. */
export function publishHostEndpoint(profile, baseUrl, instanceId, pid = process.pid) {
  const file = path.join(profile, ENDPOINT_FILE);
  const record = { pid, baseUrl, instanceId };
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temporary, JSON.stringify(record), { mode: 0o600 });
    fs.renameSync(temporary, file);
  } finally {
    fs.rmSync(temporary, { force: true });
  }
  return () => {
    try {
      const current = JSON.parse(fs.readFileSync(file, 'utf8'));
      // A late cleanup must never remove a replacement process's endpoint.
      if (current.instanceId === instanceId && current.pid === pid) fs.rmSync(file, { force: true });
    } catch (error) { if (error?.code !== 'ENOENT') throw error; }
  };
}

export function readHostEndpoint(profile) {
  let record;
  try { record = JSON.parse(fs.readFileSync(path.join(profile, ENDPOINT_FILE), 'utf8')); }
  catch (error) { if (error?.code === 'ENOENT') return null; throw error; }
  const url = new URL(record.baseUrl);
  if (url.protocol !== 'http:' || !['127.0.0.1', '[::1]'].includes(url.hostname)
      || url.username || url.password || url.origin !== record.baseUrl || !url.port
      || !Number.isSafeInteger(record.pid) || record.pid < 1) throw new Error('Invalid local Host endpoint');
  return record;
}

async function controlRequest(profile, endpoint, pathname, body, timeoutMs = 5_000) {
  const token = fs.readFileSync(path.join(profile, 'host-api-token'), 'utf8').trim();
  const response = await fetch(`${endpoint.baseUrl}${pathname}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { authorization: `Bearer ${token}`,
      ...(endpoint.instanceId ? { 'x-cindy-host-instance': endpoint.instanceId } : {}),
      ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    redirect: 'error', signal: AbortSignal.timeout(timeoutMs),
  });
  if (!response.ok) {
    const failure = await response.json().catch(() => null);
    const code = failure && typeof failure.error === 'string' ? failure.error : null;
    throw new Error(code
      ? `Host control request failed (${response.status}): ${code}`
      : `Host control request failed (${response.status})`);
  }
  return response.json();
}

export async function readHostProcessStatus(profile) {
  const endpoint = readHostEndpoint(profile);
  if (!endpoint) return { running: false };
  try {
    const health = await controlRequest(profile, endpoint, '/health');
    if (endpoint.instanceId && health.instanceId !== endpoint.instanceId) throw new Error('Host endpoint belongs to another instance');
    if (health.clientProtocol === 1 && health.pid !== endpoint.pid) throw new Error('Host process identity changed');
    return { running: true, pid: endpoint.pid, baseUrl: endpoint.baseUrl, runtime: health.runtime, instanceId: health.instanceId,
      // The running Host's edition (a release's build region), so a client can refuse the other edition.
      ...(typeof health.region === 'string' ? { region: health.region } : {}),
      ...(typeof health.clientHandoffReady === 'boolean' ? { clientHandoffReady: health.clientHandoffReady } : {}),
      // How the running Host finds its outbound proxy (row 28; never an address or a setting).
      ...(health.outboundProxy && typeof health.outboundProxy === 'object' ? { outboundProxy: health.outboundProxy } : {}),
      ...(health.legacyPluginApprovals === undefined ? {} : { legacyPluginApprovals: health.legacyPluginApprovals }),
      ...(health.pluginChromium === undefined ? {} : { pluginChromium: health.pluginChromium }),
      ...(health.clientProtocol === undefined ? {} : { clientProtocol: health.clientProtocol }) };
  } catch (error) {
    // An unresponsive service is not proof that its process has exited.
    return { running: null, pid: endpoint.pid, baseUrl: endpoint.baseUrl, error: error instanceof Error ? error.message : String(error) };
  }
}

export async function requestHostStop(profile) {
  const endpoint = readHostEndpoint(profile);
  if (!endpoint) return { stopping: false, running: false };
  if (typeof endpoint.instanceId !== 'string' || !endpoint.instanceId) throw new Error('This Host does not support managed stop; stop its foreground process');
  return controlRequest(profile, endpoint, '/control/stop', { instanceId: endpoint.instanceId });
}

export async function requestHostRemote(profile, action, deviceId, extra = {}) {
  const endpoint = readHostEndpoint(profile);
  if (!endpoint?.instanceId) throw new Error('Start Cindy Host first using the same data directory');
  // 「重新加入」 waits on two service requests (Device Link, then Agent-Net enrollment, up to 10 s each); `agent-net-on` asks the
  // service once more (up to 3 s) and may rejoin first when this Host was removed from the account.
  // SSH access commands rewrite the authorized keys file and may end SSH sessions (a 2 s grace period).
  return controlRequest(profile, endpoint, '/control/remote', { ...extra, instanceId: endpoint.instanceId, action, deviceId },
    action === 'rejoin' || action.startsWith('ssh-') ? 30_000 : action === 'agent-net-on' ? 35_000 : undefined);
}

export async function requestHostTelegram(profile, action, input) {
  const endpoint = readHostEndpoint(profile);
  if (!endpoint?.instanceId) throw new Error('Start Cindy Host first using the same data directory');
  return controlRequest(profile, endpoint, '/control/telegram', { action, ...input }, 45_000);
}

export async function requestHostFeishu(profile, action, input) {
  const endpoint = readHostEndpoint(profile);
  if (!endpoint?.instanceId) throw new Error('Start Cindy Host first using the same data directory');
  return controlRequest(profile, endpoint, '/control/feishu', { action, ...input }, 45_000);
}

export async function requestHostDiscord(profile, action, input) {
  const endpoint = readHostEndpoint(profile);
  if (!endpoint?.instanceId) throw new Error('Start Cindy Host first using the same data directory');
  return controlRequest(profile, endpoint, '/control/discord', { action, ...input }, 45_000);
}

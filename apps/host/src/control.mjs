import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { hostPackagedReleaseIdentity } from './runtime-layout.mjs';

const ENDPOINT_FILE = 'host-endpoint.json';

export function publishHostEndpoint(profile, baseUrl, instanceId, pid = process.pid, release = hostPackagedReleaseIdentity()) {
  const file = path.join(profile, ENDPOINT_FILE);
  const record = {
    pid,
    baseUrl,
    instanceId,
    ...(release && typeof release.version === 'string' && release.version ? { version: release.version } : {}),
    ...(release && typeof release.commit === 'string' && release.commit ? { commit: release.commit } : {}),
    ...(release && typeof release.region === 'string' && release.region ? { region: release.region } : {}),
  };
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

export async function controlRequest(profile, endpoint, pathname, body, timeoutMs = 5_000, headers = {}) {
  const token = fs.readFileSync(path.join(profile, 'host-api-token'), 'utf8').trim();
  const response = await fetch(`${endpoint.baseUrl}${pathname}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { ...headers, authorization: `Bearer ${token}`,
      ...(endpoint.instanceId ? { 'x-cindy-host-instance': endpoint.instanceId } : {}),
      ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    redirect: 'error', signal: AbortSignal.timeout(timeoutMs),
  });
  if (!response.ok) {
    const failure = await response.json().catch(() => null);
    const reported = failure?.error;
    const code = typeof reported === 'string' ? reported
      : reported && typeof reported.code === 'string' && /^[A-Za-z0-9_]{1,64}$/.test(reported.code) ? reported.code : null;
    const error = new Error(code
      ? `Host control request failed (${response.status}): ${code}`
      : `Host control request failed (${response.status})`);
    if (pathname === '/api/providers' && response.status === 409 && code === 'owner_runtime_unavailable'
      && failure.reason === 'HOST_PROFILE_IN_USE_BY_DESKTOP') {
      Object.assign(error, { reason: failure.reason });
    }
    throw error;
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
      ...(typeof health.version === 'string' ? { version: health.version } : {}),
      ...(typeof health.commit === 'string' ? { commit: health.commit } : {}),
      ...(typeof health.region === 'string' ? { region: health.region } : {}),
      ...(health.outboundProxy && typeof health.outboundProxy === 'object' ? { outboundProxy: health.outboundProxy } : {}),
      ...(health.legacyPluginApprovals === undefined ? {} : { legacyPluginApprovals: health.legacyPluginApprovals }),
      ...(health.pluginChromium === undefined ? {} : { pluginChromium: health.pluginChromium }),
      ...(health.clientProtocol === undefined ? {} : { clientProtocol: health.clientProtocol }) };
  } catch (error) {
    return { running: null, pid: endpoint.pid, baseUrl: endpoint.baseUrl, error: error instanceof Error ? error.message : String(error) };
  }
}

export const MAINTENANCE_PREPARE_TIMEOUT_MS = 20_000;

export function pinMaintenanceControl(profile, expectedInstance, options = {}) {
  const endpoint = readHostEndpoint(profile);
  if (!expectedInstance || endpoint?.instanceId !== expectedInstance) throw new Error('Maintenance Host changed');
  const defaultTimeoutMs = options.timeoutMs ?? 5_000;
  const prepareTimeoutMs = options.prepareTimeoutMs ?? MAINTENANCE_PREPARE_TIMEOUT_MS;
  return body => {
    const timeoutMs = body && typeof body === 'object' && body.action === 'prepare'
      ? prepareTimeoutMs
      : defaultTimeoutMs;
    return controlRequest(profile, endpoint, '/control/maintenance-restart', body, timeoutMs);
  };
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

export async function requestHostProviders(profile) {
  const endpoint = readHostEndpoint(profile);
  if (!endpoint?.instanceId) throw new Error('Start Cindy Host first using the same data directory');
  return controlRequest(profile, endpoint, '/api/providers', {}, 30_000);
}

export async function requestHostDiscord(profile, action, input) {
  const endpoint = readHostEndpoint(profile);
  if (!endpoint?.instanceId) throw new Error('Start Cindy Host first using the same data directory');
  return controlRequest(profile, endpoint, '/control/discord', { action, ...input }, 45_000);
}

export async function requestHostPlugins(profile, payload) {
  const endpoint = readHostEndpoint(profile);
  if (!endpoint?.instanceId) throw new Error('Start Cindy Host first using the same data directory');
  return controlRequest(profile, endpoint, '/control/plugins', { ...payload, instanceId: endpoint.instanceId }, 120_000);
}

export async function requestHostTeammates(profile, action, input = {}) {
  const endpoint = readHostEndpoint(profile);
  if (!endpoint?.instanceId) throw new Error('Start Cindy Host first using the same data directory');
  return controlRequest(profile, endpoint, '/control/teammates', { action, ...input }, 30_000);
}

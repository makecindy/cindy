import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { turnMarkerPath } from '../../../../remote-daemon/src/credentials/recovery.js';
import { DESKTOP_TURN_PATH, enableTurnProof, requestDesktopTurn, validateTurnGrant } from '../../../../remote-daemon/src/credentials/desktopTurn.js';
import type { DesktopTurnGrant, RemoteDaemonEdgeConfig } from '../../../../remote-daemon/src/protocol.js';
import { currentOfficialAgentNetClient } from '../device-link/agentNetOfficial.js';
import { officialDeviceLinkApiBase } from '../device-link/deviceLinkApi.desktop.js';
import { getAccessToken, getCurrentUserId, getDeviceId } from '../authManager.js';
import { serverApiFetch } from '../serverApiClient.desktop.js';
import { ServerApiError } from '../serverApiClient.js';
import { outboundFetch } from '../maker-host/outbound-fetch.desktop.js';

const requestOptions = {
  redirect: 'error', cache: 'no-store', redactErrorDetails: true,
  skipAutoRefresh: true, skipSessionInvalidation: true, transientGatewayRetries: 0,
} as const;

function digest(values: unknown[]) {
  return createHash('sha256').update(JSON.stringify(values)).digest('hex');
}

export function createDesktopTurnProvisioner(profile: string) {
  const root = path.join(profile, 'remote-desktop-service');
  let cached: { key: string; grant: DesktopTurnGrant } | undefined;
  let revision = 0;
  let queue = Promise.resolve();
  function serialize<T>(action: () => Promise<T>): Promise<T> {
    const result = queue.then(action);
    queue = result.then(() => {}, () => {});
    return result;
  }
  const current = () => {
    const token = getAccessToken();
    const subject = getCurrentUserId();
    if (!subject || !token) return null;
    const deviceId = getDeviceId();
    const baseUrl = officialDeviceLinkApiBase().replace(/\/+$/, '');
    const file = turnMarkerPath(root, baseUrl, subject, deviceId);
    return { file, baseUrl, token, subject, deviceId };
  };
  async function remove({ file, baseUrl, token }: NonNullable<ReturnType<typeof current>>) {
    if (!fs.existsSync(file)) return;
    const result = await serverApiFetch<{ revoked: boolean }>(DESKTOP_TURN_PATH, {
      ...requestOptions, method: 'DELETE', baseUrl, token, timeoutMs: 4000,
    });
    if (result.revoked !== true) throw new Error('TURN_REVOCATION_PENDING');
    fs.rmSync(file, { force: true });
  }
  function revoke() {
    revision++;
    cached = undefined;
    const owner = current();
    if (!owner || !fs.existsSync(owner.file)) return Promise.resolve();
    try {
      fs.writeFileSync(owner.file, 'revoking', { mode: 0o600 });
    } catch {}
    return serialize(() => remove(owner)).catch(() => {});
  }
  function provision(config: RemoteDaemonEdgeConfig, grantId: string, stillEnabled: () => boolean): Promise<RemoteDaemonEdgeConfig> {
    const generation = revision;
    const authorized = () => revision === generation && stillEnabled();
    return serialize(async () => {
      if (config.mode !== 'agent-net' || !config.certificate.networkId.startsWith('account:')) return config;
      const owner = current();
      const client = currentOfficialAgentNetClient();
      if (!client || !owner || client.certificate.signature !== config.certificate.signature ||
          client.certificate.subject !== owner.subject || client.certificate.deviceId !== owner.deviceId || !authorized()) return config;
      const { baseUrl, token, file } = owner;
      const key = digest([file, grantId, client.certificate.signature]);
      const previous = cached?.key === key ? cached.grant : null;
      if (previous && previous.expiresAt > Date.now() + 86400000) return { ...config, desktopTurn: previous };
      try {
        if (fs.existsSync(file) && fs.readFileSync(file, 'utf8') !== grantId) await remove(owner);
        if (!authorized()) return config;
        fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
        fs.writeFileSync(file, grantId, { mode: 0o600 });
        const clockOffsets = client.clockOffsetStore();
        const deadlineAt = performance.now() + 8000;
        let result: { grantId: string; expiresIn: number } | undefined;
        for (let attempt = 0; attempt < 2; attempt++) {
          const remainingMs = deadlineAt - performance.now();
          if (remainingMs <= 0) throw new Error('TURN_GRANT_TIMEOUT');
          const signedOffset = clockOffsets.offsetMs(baseUrl);
          let clockAdjusted = false;
          let responseStatus: number | undefined;
          try {
            result = await serverApiFetch<{ grantId: string; expiresIn: number }>(DESKTOP_TURN_PATH, {
              ...requestOptions, method: 'PUT', baseUrl, token,
              body: enableTurnProof(client, token, Date.now() + signedOffset),
              timeoutMs: remainingMs,
              onResponseDate: (rawDate, statusCode) => {
                responseStatus = statusCode;
                clockAdjusted = clockOffsets.syncFromDateHeader(baseUrl, rawDate, signedOffset);
              },
              beforeDispatch: () => { if (!authorized()) throw new Error('TURN_GRANT_CANCELLED'); },
            });
            break;
          } catch (error) {
            const status = responseStatus ?? (error instanceof ServerApiError ? error.statusCode : undefined);
            const diverged = clockAdjusted || clockOffsets.hasDiverged(baseUrl, signedOffset);
            if (attempt === 0 && (status === 401 || status === 403) && diverged && authorized()) continue;
            throw error;
          }
        }
        if (!result) return config;
        const { grantId: id, expiresIn } = result;
        if (!Number.isSafeInteger(expiresIn) || expiresIn <= 0) return config;
        const grant = validateTurnGrant({ grantId: id, baseUrl, expiresAt: Date.now() + expiresIn * 1000 });
        if (!authorized()) {
          await requestDesktopTurn(client, grant, outboundFetch, { action: 'revoke' }).catch(() => {});
          return config;
        }
        cached = { key, grant };
        return { ...config, desktopTurn: grant };
      } catch {
        return authorized() && previous && previous.expiresAt > Date.now() ? { ...config, desktopTurn: previous } : config;
      }
    });
  }
  return { provision, revoke };
}

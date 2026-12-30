import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { parseProviderSharePeer } from '@cindy/device-link';

import { ownerScopedUserDataPath } from '../../appSessionState.js';
import { withCrossProcessLock } from '../../device-link/crossProcessLock.js';

export interface AgentNetPoolPlacement {
  shareId: string;
  memberId: string;
  resourceId: string;
  hostDeviceId: string;
  providerId: string;
  shareHostDeviceId: string;
  shareProviderId: string;
  target: string;
}

const LOCATION_UNAVAILABLE = '[REMOTE_AGENT_UNAVAILABLE] Shared pool task location is unavailable';
const MAX_PLACEMENT_BYTES = 2048;

function placementPath(shareId: string, sessionId: string): string {
  const key = createHash('sha256').update(JSON.stringify([shareId, sessionId])).digest('hex');
  return ownerScopedUserDataPath('agent-net-pool-placements', key + '.json');
}

function validPlacement(value: Partial<AgentNetPoolPlacement> | null, shareId: string): value is AgentNetPoolPlacement {
  const target = typeof value?.target === 'string' ? parseProviderSharePeer(value.target) : null;
  return !!value && value.shareId === shareId && typeof value.memberId === 'string' && value.memberId.length > 0
    && typeof value.resourceId === 'string' && /^pool-[0-9a-f-]{36}$/.test(value.resourceId)
    && typeof value.hostDeviceId === 'string' && value.hostDeviceId.length > 0
    && typeof value.providerId === 'string' && value.providerId.length > 0
    && typeof value.shareHostDeviceId === 'string' && value.shareHostDeviceId.length > 0
    && typeof value.shareProviderId === 'string' && value.shareProviderId.length > 0
    && target?.role === 'host' && target.shareId === value.resourceId && target.deviceId === value.hostDeviceId;
}

function readPlacementFile(file: string, shareId: string): AgentNetPoolPlacement | undefined {
  try {
    const stat = fs.statSync(file);
    if (stat.size > MAX_PLACEMENT_BYTES) return undefined;
    const value = JSON.parse(fs.readFileSync(file, 'utf8')) as Partial<AgentNetPoolPlacement> | null;
    return validPlacement(value, shareId) ? value : undefined;
  } catch {
    return undefined;
  }
}

export function readAgentNetPoolPlacement(shareId: string, sessionId: string): AgentNetPoolPlacement | undefined {
  return readPlacementFile(placementPath(shareId, sessionId), shareId);
}

export async function rememberAgentNetPoolPlacement(placement: AgentNetPoolPlacement, sessionId: string,
  assertCurrent: () => void): Promise<void> {
  const { shareId, memberId, resourceId, hostDeviceId, providerId, shareHostDeviceId, shareProviderId, target } = placement;
  const file = placementPath(shareId, sessionId);
  await fsp.mkdir(path.dirname(file), { recursive: true });
  await withCrossProcessLock(file + '.lock', { label: 'agent-net-pool-placement' }, async ({ held }) => {
    if (!held) throw new Error(LOCATION_UNAVAILABLE);
    const previous = readPlacementFile(file, shareId);
    assertCurrent();
    if (previous) {
      if (previous.target !== target || previous.memberId !== memberId || previous.resourceId !== resourceId
        || previous.hostDeviceId !== hostDeviceId || previous.providerId !== providerId
        || previous.shareHostDeviceId !== shareHostDeviceId || previous.shareProviderId !== shareProviderId) {
        throw new Error('[REMOTE_AGENT_INVALID] The original shared pool executor is required');
      }
      return;
    }
    const temporary = file + '.' + randomUUID() + '.tmp';
    try {
      await fsp.writeFile(temporary, JSON.stringify(placement), { flag: 'wx', mode: 0o600 });
      assertCurrent();
      await fsp.rename(temporary, file);
    } finally {
      await fsp.unlink(temporary).catch(() => undefined);
    }
  });
  assertCurrent();
}

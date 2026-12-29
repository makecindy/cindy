import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { parseProviderSharePeer } from '@cindy/device-link';

import { ownerScopedUserDataPath } from '../../appSessionState.js';
import { withCrossProcessLock } from '../../device-link/crossProcessLock.js';

export interface AgentNetPoolPlacement {
  shareId: string;
  memberId: string;
  resourceId: string;
  hostDeviceId: string;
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
    && target?.role === 'host' && target.shareId === value.resourceId && target.deviceId === value.hostDeviceId;
}

async function readPlacement(file: string, shareId: string): Promise<AgentNetPoolPlacement | undefined> {
  try {
    const handle = await fs.open(file, 'r');
    try {
      const buffer = Buffer.alloc(MAX_PLACEMENT_BYTES + 1);
      const { bytesRead } = await handle.read(buffer);
      if (bytesRead > MAX_PLACEMENT_BYTES) throw new Error(LOCATION_UNAVAILABLE);
      const value = JSON.parse(buffer.toString('utf8', 0, bytesRead)) as Partial<AgentNetPoolPlacement> | null;
      if (!validPlacement(value, shareId)) throw new Error(LOCATION_UNAVAILABLE);
      return value;
    } finally {
      await handle.close();
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw new Error(LOCATION_UNAVAILABLE, { cause: error });
  }
}

export function readAgentNetPoolPlacement(shareId: string, sessionId: string): Promise<AgentNetPoolPlacement | undefined> {
  return readPlacement(placementPath(shareId, sessionId), shareId);
}

export async function rememberAgentNetPoolPlacement(placement: AgentNetPoolPlacement, sessionId: string,
  assertCurrent: () => void): Promise<void> {
  const { shareId, memberId, resourceId, hostDeviceId, target } = placement;
  const file = placementPath(shareId, sessionId);
  await fs.mkdir(path.dirname(file), { recursive: true });
  await withCrossProcessLock(file + '.lock', { label: 'agent-net-pool-placement' }, async ({ held }) => {
    if (!held) throw new Error(LOCATION_UNAVAILABLE);
    const previous = await readPlacement(file, shareId);
    assertCurrent();
    if (previous) {
      if (previous.target !== target || previous.memberId !== memberId || previous.resourceId !== resourceId
        || previous.hostDeviceId !== hostDeviceId) throw new Error('[REMOTE_AGENT_INVALID] The original shared pool executor is required');
      return;
    }
    const temporary = file + '.' + randomUUID() + '.tmp';
    try {
      await fs.writeFile(temporary, JSON.stringify({ shareId, memberId, resourceId, hostDeviceId, target }), { flag: 'wx', mode: 0o600 });
      assertCurrent();
      await fs.rename(temporary, file);
    } finally {
      await fs.unlink(temporary).catch(() => undefined);
    }
  });
  assertCurrent();
}

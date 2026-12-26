import { REMOTE_INVOKE_ALLOWLIST } from '@cindy/device-link';
import { eq, sql } from 'drizzle-orm';
import { getDeviceLinkInvokeContext } from '../../../desktop/src/main/device-link/invoke-context.js';
import { isSessionSharedTaskActive } from '../../../desktop/src/main/device-link/sharedTaskDispatch.js';
import { getDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import { remoteVisibleSessionSql } from '../../../desktop/src/main/localDb/ipc/botRemoteVisibility.js';
import { sessions } from '../../../desktop/src/main/localDb/schema.js';
import type { createHostDeviceLink } from '../device-link.js';
import {
  createGroupDeviceAuthorization,
  type AssertGroupDeviceAuthorized,
  type GroupSessionAccess,
} from '../agent/wave4/providerGroup/deviceAuthorizationCore.js';

type HostDeviceLink = ReturnType<typeof createHostDeviceLink>;

export type HostProviderGroupDeviceAuthorizationLink =
  Pick<HostDeviceLink, 'captureControllerWriteAccess' | 'inboundDispatch'>;

export interface HostProviderGroupDeviceAuthorizationPorts {
  deviceLink(): HostProviderGroupDeviceAuthorizationLink | null;
  sessionAccess?(sessionId: string): GroupSessionAccess;
}

export function readGroupSessionAccess(sessionId: string): GroupSessionAccess {
  const row = getDbClient().drizzle.select({
    source: sessions.source,
    hiddenAt: sessions.hiddenAt,
    visible: sql<number>`${sql.raw(remoteVisibleSessionSql('sessions'))}`,
  }).from(sessions).where(eq(sessions.id, sessionId)).get();
  if (!row) return 'missing';
  if (row.source !== 'bot') return row.hiddenAt != null ? 'background' : 'ordinary';
  return row.visible && row.hiddenAt == null ? 'visible' : 'background';
}

export function createHostProviderGroupDeviceAuthorization(
  ports: HostProviderGroupDeviceAuthorizationPorts,
): () => AssertGroupDeviceAuthorized | null {
  const link = () => ports.deviceLink() ?? undefined;
  const assert = createGroupDeviceAuthorization({
    invokeContext: () => getDeviceLinkInvokeContext(),
    captureAccess: peer => link()?.captureControllerWriteAccess(peer) ?? null,
    captureLink: peer => link()?.inboundDispatch()?.captureInboundController(peer) ?? null,
    channelAllowed: channel => REMOTE_INVOKE_ALLOWLIST.has(channel),
    sessionAccess: ports.sessionAccess ?? readGroupSessionAccess,
    sharedTaskSessionActive: isSessionSharedTaskActive,
  });
  return () => (ports.deviceLink() ? assert : null);
}

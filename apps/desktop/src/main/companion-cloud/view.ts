import type { CompanionArrivalNoticeKind, CompanionCloudSnapshot, CompanionRestoreReport } from '../../shared/companionCloud.js';
import type { DeviceLinkDeviceView } from '../../shared/deviceLinkIpc.js';

export async function companionCloudView(
  snapshot: CompanionCloudSnapshot,
  listDevices: () => Promise<DeviceLinkDeviceView[]>,
  arrivalNotices: (botId: string) => CompanionArrivalNoticeKind[] = () => [],
  lastRestore?: (botId: string, actorId: string) => CompanionRestoreReport | undefined,
): Promise<CompanionCloudSnapshot> {
  if (!snapshot.enabled) return snapshot;
  const devices = await listDevices().catch(() => [] as DeviceLinkDeviceView[]);
  return {
    ...snapshot,
    actors: snapshot.actors.map(({ restoreReport: _previous, ...actor }) => {
      const notices = arrivalNotices(actor.externalId);
      if (notices.length) actor = { ...actor, arrivalNotices: notices };
      if (!actor.homeDeviceId) return { ...actor, homeDevice: null };
      const isSelf = actor.homeDeviceId === snapshot.selfDeviceId;
      const report = isSelf && !snapshot.demotedBotIds.includes(actor.externalId)
        ? lastRestore?.(actor.externalId, actor.id) : undefined;
      const device = devices.find(candidate => candidate.deviceId === actor.homeDeviceId);
      return { ...actor, ...(report && { restoreReport: report }), homeDevice: { deviceId: actor.homeDeviceId, name: device?.name ?? '', online: isSelf || device?.online === true,
        ...(device ? { remoteControlEnabled: device.remoteControlEnabled } : {}), isSelf } };
    }),
  };
}

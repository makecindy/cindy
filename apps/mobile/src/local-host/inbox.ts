import { isControllableDevice } from '@cindy/maker-shared/device-list';
import { isScopedPeer, PHONE_INBOX_CHANNEL, type DeviceView } from '@cindy/device-link';
import type { DeviceLinkActionsValue } from '@/device-link/deviceLinkActions';
import { getMobileAuthOwner, isMobileAuthOwnerCurrent } from '@/auth/authOwnerGeneration';

export interface Offer {
  id: string;
  message: string;
  state: 'queued' | 'accepted';
}

export function inboxDevices(devices: DeviceView[]) {
  return devices.filter(device => isControllableDevice(device) && !isScopedPeer(device.deviceId));
}

export function createInbox(link: Pick<DeviceLinkActionsValue, 'openLink' | 'invoke'>, deviceId: string) {
  const owner = getMobileAuthOwner();
  const check = () => {
    if (!owner.accountKey || !isMobileAuthOwnerCurrent(owner) || !deviceId || isScopedPeer(deviceId))
      throw new Error('ACCESS_REVOKED');
  };
  async function call(request: Record<string, unknown>) {
    check();
    await link.openLink(deviceId);
    check();
    const response = await link.invoke<{ jobs?: Offer[]; state?: string; granted?: boolean }>(deviceId, PHONE_INBOX_CHANNEL, [request],
      { noResultCache: true, preSend: check });
    check();
    return response;
  }
  return {
    async list() {
      const result = await call({ op: 'list' });
      if (!Array.isArray(result.jobs) || result.jobs.length > 64 || !result.jobs.every(job =>
        job && typeof job.id === 'string' && !!job.id && job.id.length <= 128 && typeof job.message === 'string'
        && !!job.message.trim() && job.message.length <= 8000 && (job.state === 'queued' || job.state === 'accepted')))
        throw new Error('INVALID_INBOX');
      return result.jobs;
    },
    async accept(jobId: string) {
      const { state, granted } = await call({ op: 'accept', jobId });
      if (state !== 'accepted' || granted !== true) throw new Error('NOT_ACCEPTED');
    },
    async decline(jobId: string) {
      await call({ op: 'decline', jobId });
    },
    async report(jobId: string, answer: string | null) {
      const op = answer ? 'completed' : 'failed';
      const { state } = await call({ op, jobId, result: answer?.slice(0, 16000) ?? '' });
      if (state !== op) throw new Error('UNCONFIRMED');
    },
  };
}

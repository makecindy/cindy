import type { Session } from '@/lib/ccAgent.types';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent } from '@/contexts/dataOwnerGeneration';
import { getSessionOnDevice } from '@/lib/makerTransport';
import { resolveReferences } from '@/lib/sessionService';
import { sessionsStore } from '@/lib/sessionsStore';
import { remoteProjectsStore } from './remoteProjectsStore';
import { getStickySessionDeviceId } from './stickySessionOrigin';

export async function confirmSessionOrigin(sessionId: string, deviceId: string, active: () => boolean) {
  const owner = getDataOwnerGeneration();
  const check = () => {
    if (!active() || !isDataOwnerGenerationCurrent(owner)) throw new Error('Session navigation expired');
    const known = getStickySessionDeviceId(sessionId);
    if ((known && known !== deviceId) || sessionsStore.findById(sessionId)) {
      throw new Error('[PERMISSION_DENIED] Conflicting session origin');
    }
  };
  const remember = (row: Session) => {
    remoteProjectsStore.pinSessionOrigin(deviceId, sessionId);
    return row;
  };
  check();
  const mirrored = () => remoteProjectsStore.getDeviceSessions(deviceId).find(row => row.id === sessionId);
  const existing = mirrored();
  if (existing) return remember(existing);

  const needsLocalCheck = !getStickySessionDeviceId(sessionId);
  const { value: row, isCurrent: current } = await remoteProjectsStore.readSessionDetail(
    deviceId, sessionId, () => getSessionOnDevice(sessionId, deviceId));
  check();
  if (row?.id === sessionId && needsLocalCheck) {
    const [local] = await resolveReferences([sessionId]);
    check();
    if (local?.sessionId !== sessionId || local.state !== 'missing') {
      throw new Error('[PERMISSION_DENIED] Conflicting local session');
    }
  }
  if (!current()) {
    const newer = mirrored();
    if (newer) return remember(newer);
    throw new Error('Remote task read invalidated');
  }
  if (!row || row.id !== sessionId || row.status === 'deleted') throw new Error('[NOT_FOUND] Remote task missing');
  const confirmed = current.mergeActivity(row);
  remoteProjectsStore.addSessionDetail(deviceId, confirmed);
  return remember(confirmed);
}

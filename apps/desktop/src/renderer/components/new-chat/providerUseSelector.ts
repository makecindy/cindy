import type { TFunction } from 'i18next';

import type { DeviceLinkDeviceView } from '../../../shared/deviceLinkIpc';
import type { ProviderUseView } from '../../../shared/providerUseView';

export interface UnavailableViaSource {
  key: string;
  entryKey: string;
  deviceId: string;
  deviceName: string;
  name: string;
  reason: string;
}

export function buildUnavailableViaSources(input: {
  view: ProviderUseView | null;
  deviceList: readonly DeviceLinkDeviceView[] | null;
  authoritative: boolean;
  t: TFunction;
}): UnavailableViaSource[] {
  const { view, deviceList, authoritative, t } = input;
  if (!view || !view.enabled || !view.ready || !view.selfDeviceId) return [];
  const known = new Map((deviceList ?? []).map((device) => [device.deviceId, device]));
  const registered = new Map(view.devices.map((device) => [device.deviceId, device]));
  const result: UnavailableViaSource[] = [];
  const selfDeviceId = view.selfDeviceId;
  for (const entry of view.entries) {
    const selfCell = entry.cells[selfDeviceId];
    if (!selfCell || selfCell.mode !== 'via' || !selfCell.via[0]) continue;
    const targetId = selfCell.via[0];
    const seen = known.get(targetId);
    if (authoritative && deviceList && !seen) continue;
    const deviceName = seen?.name || registered.get(targetId)?.name || t('settings.providers.use.unknownComputer');
    const online = seen?.online === true;
    const targetStatus = entry.cells[targetId]?.status;
    let reason: string | null = null;
    if (!online) {
      reason = t('newChat.modelSelector.providerUse.offline', { device: deviceName });
    } else if (targetStatus === 'serving-closed') {
      reason = t('newChat.modelSelector.providerUse.notOpen', { device: deviceName });
    } else if (selfCell.issue === 'via-unavailable') {
      reason = t('newChat.modelSelector.providerUse.unavailable', { device: deviceName });
    }
    if (!reason) continue;
    result.push({
      key: `via-unavailable:${entry.key}:${targetId}`,
      entryKey: entry.key,
      deviceId: targetId,
      deviceName,
      name: entry.name,
      reason,
    });
  }
  return result;
}

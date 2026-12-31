import { useEffect, useRef, useSyncExternalStore } from 'react';
import { useTranslation } from 'react-i18next';
import { getDataOwnerGeneration, subscribeDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import {
  readDeviceLinkDeviceList,
  useDeviceLinkDeviceList,
} from '@/features/device-link/useDeviceLinkDeviceList';
import {
  isDeviceStatusModalOpen,
  openDeviceStatusModal,
  subscribeDeviceStatusModal,
} from '@/features/remote-device/deviceStatusModalStore';
import { deviceDisplayName } from '@/lib/deviceName';
import { toast } from '@/lib/toast';
import { startUpdateQueueHost, type UpdateQueueHostEvents } from './updateQueueHost';
import { isLostItem } from './updateQueueState';
import { readUpdateQueue } from './updateQueueStore';

const NEWS_VISIBLE_MS = 10_000;

function nameOf(deviceId: string): string {
  const devices = readDeviceLinkDeviceList() ?? [];
  const device = devices.find((candidate) => candidate.deviceId === deviceId);
  return deviceDisplayName(deviceId, device?.name, devices);
}

export function UpdateQueueMount() {
  const { t } = useTranslation();
  useDeviceLinkDeviceList();
  const owner = useSyncExternalStore(subscribeDataOwnerGeneration, getDataOwnerGeneration);
  const translate = useRef(t);
  useEffect(() => {
    translate.current = t;
  }, [t]);

  useEffect(() => {
    const news: UpdateQueueHostEvents['news'] = (kind) => {
      const say = translate.current;
      const queue = readUpdateQueue();
      const failed = queue?.items.filter((item) => item.step === 'failed' && item.reason !== 'manual') ?? [];
      const options = {
        duration: NEWS_VISIBLE_MS,
        action: {
          label: say('statusDevices.update.toast.view'),
          onClick: () => openDeviceStatusModal({ tab: 'updates' }),
        },
      };
      if (kind === 'halted') {
        const lost = queue?.items.find(isLostItem);
        toast.warning(say('statusDevices.update.toast.halted', { name: lost ? nameOf(lost.id) : '' }), options);
      } else if (kind === 'failed') {
        toast.warning(say('statusDevices.update.toast.failed', { count: failed.length }), options);
      } else if (kind === 'last') {
        toast.success(say('statusDevices.update.toast.last'), options);
      } else {
        toast.success(say('statusDevices.update.toast.done'), { duration: NEWS_VISIBLE_MS });
      }
    };
    return startUpdateQueueHost({
      isDialogOpen: isDeviceStatusModalOpen,
      subscribeDialog: subscribeDeviceStatusModal,
      updated: (deviceId, version) => {
        const name = nameOf(deviceId);
        toast.success(
          version
            ? translate.current('statusDevices.update.toast.updated', { name, version })
            : translate.current('statusDevices.update.toast.updatedLatest', { name }),
          { duration: 5_000 },
        );
      },
      news,
    });
  }, [owner]);

  return null;
}

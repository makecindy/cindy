import { useMemo } from 'react';
import { useRemoteDevices, useRemoteRecentWorkdirs } from '@/features/device-link/remoteProjectsStore';
import { MACHINE_ALL, type MachineSelection } from '@/features/device-link/selectedMachineStore';
import type { PersistentRemoteProject } from '../lib/projectGrouping';

export function usePersistentRemoteProjects(
  selectedMachine: MachineSelection = MACHINE_ALL,
): readonly PersistentRemoteProject[] {
  const devices = useRemoteDevices();
  const recentWorkdirs = useRemoteRecentWorkdirs();
  return useMemo(() => devices.flatMap(device => {
    if (selectedMachine !== MACHINE_ALL && !selectedMachine.includes(device.deviceId)) return [];
    return (recentWorkdirs.get(device.deviceId) ?? [])
      .filter(row => row.exists !== false && row.hidden !== true)
      .map(row => ({
        workingDir: row.path,
        lastUsedAt: row.lastUsedAt,
        knownAgentKinds: row.knownAgentKinds ?? [],
        deviceLinkDeviceId: device.deviceId,
        deviceLinkDeviceName: device.deviceName,
        deviceLinkConnectionStatus: device.connected ? 'connected' as const : 'disconnected' as const,
      }));
  }), [devices, recentWorkdirs, selectedMachine]);
}

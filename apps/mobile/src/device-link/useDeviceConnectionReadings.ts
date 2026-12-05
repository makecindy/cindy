import { useEffect, useState } from 'react';
import { AppState } from 'react-native';
import { NO_DEVICE_CONNECTIONS, type DeviceConnectionReadings, type ReadDeviceConnections } from './deviceManagementConnection';

function sameReadings(previous: DeviceConnectionReadings, next: DeviceConnectionReadings): boolean {
  if (previous.size !== next.size) return false;
  for (const [id, reading] of next) {
    const before = previous.get(id);
    if (!before || before.path !== reading.path || before.transport !== reading.transport || before.rttMs !== reading.rttMs) return false;
  }
  return true;
}

/** RTT changes on ACKs without a roster event. Sample only local counters while the list is visible. */
export function useDeviceConnectionReadings(focused: boolean, ids: string[], read: ReadDeviceConnections) {
  const [readings, setReadings] = useState(NO_DEVICE_CONNECTIONS);
  useEffect(() => {
    if (!focused || !ids.length) return;
    const sample = () => {
      const next = read(ids);
      setReadings(previous => sameReadings(previous, next) ? previous : next);
    };
    let timer: ReturnType<typeof setInterval> | undefined;
    const stop = () => {
      clearInterval(timer);
      timer = undefined;
    };
    const onState = (state: typeof AppState.currentState) => {
      if (state !== 'active') stop();
      else if (!timer) {
        sample();
        timer = setInterval(sample, 2000);
      }
    };
    const subscription = AppState.addEventListener('change', onState);
    onState(AppState.currentState);
    return () => {
      stop();
      subscription.remove();
    };
  }, [focused, ids, read]);
  return readings;
}

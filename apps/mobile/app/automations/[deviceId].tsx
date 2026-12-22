import { useLocalSearchParams } from 'expo-router';
import AutomationsScreen from '@/scheduler/AutomationsScreen';

function firstParam(value: string | string[] | undefined): string {
  return Array.isArray(value) ? value[0] ?? '' : value ?? '';
}

export default function DeviceAutomationsRoute() {
  const params = useLocalSearchParams<{ deviceId?: string | string[]; scheduleId?: string | string[] }>();
  return <AutomationsScreen initialDeviceId={firstParam(params.deviceId)} initialScheduleId={firstParam(params.scheduleId)} />;
}

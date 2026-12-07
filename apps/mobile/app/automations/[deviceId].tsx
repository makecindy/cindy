import { useLocalSearchParams } from 'expo-router';
import AutomationsScreen from '@/scheduler/AutomationsScreen';

function firstParam(value: string | string[] | undefined): string {
  return Array.isArray(value) ? value[0] ?? '' : value ?? '';
}

/** Opens the multi-computer automations screen pre-filtered to a specific computer. */
export default function DeviceAutomationsRoute() {
  const params = useLocalSearchParams<{ deviceId?: string | string[] }>();
  return <AutomationsScreen initialDeviceId={firstParam(params.deviceId)} />;
}

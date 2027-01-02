import { knownMobileDeviceName } from '@/device-link/deviceName';
import { useLocalSearchParams } from 'expo-router';
import { useIsFocused } from 'expo-router/react-navigation';
import { useAuth } from '@/auth/AuthContext';
import { CloudCompanionScreen } from '@/session/CloudCompanionScreen';
import { usePendingOpenArrival } from '@/session/pendingOpen';

function firstParam(value: string | string[] | undefined): string {
  return Array.isArray(value) ? value[0] ?? '' : value ?? '';
}

export default function CloudCompanionRoute() {
  const params = useLocalSearchParams<{ actorId?: string | string[]; botId?: string | string[]; deviceId?: string | string[];
    deviceName?: string | string[]; title?: string | string[]; explicitSwitch?: string | string[] }>();
  usePendingOpenArrival(params, useIsFocused());
  const { accountGeneration } = useAuth();
  const actorId = firstParam(params.actorId);
  const deviceId = firstParam(params.deviceId);
  return <CloudCompanionScreen key={`${accountGeneration}:${actorId}`} actorId={actorId} botId={firstParam(params.botId)}
    deviceId={deviceId} deviceName={knownMobileDeviceName(deviceId, firstParam(params.deviceName)) ?? ''} title={firstParam(params.title)}
    explicitSwitch={firstParam(params.explicitSwitch) === '1'} />;
}

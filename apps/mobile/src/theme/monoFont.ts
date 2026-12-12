import { Platform } from 'react-native';

export const monoFont = Platform.select({
  ios: 'JetBrains Mono',
  android: 'JetBrains Mono',
  default: 'monospace',
}) as string;

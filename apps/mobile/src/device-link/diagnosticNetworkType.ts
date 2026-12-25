function readNativeInterface(): string | null | undefined {
  const { agentNetNative } = require('../../modules/cindy-agent-net/src') as typeof import('../../modules/cindy-agent-net/src');
  return agentNetNative?.networkInterfaceType?.();
}

export function diagnosticNetworkType(
  network: { type?: unknown; isConnected?: boolean | null; isInternetReachable?: boolean | null },
  readInterface = readNativeInterface,
): unknown {
  if (network.type !== 'UNKNOWN' || network.isConnected !== true || network.isInternetReachable === false) return network.type;
  try {
    const hint = readInterface();
    if (hint === 'WIFI' || hint === 'CELLULAR' || hint === 'ETHERNET') return hint;
  } catch {}
  return network.type;
}

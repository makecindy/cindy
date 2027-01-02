export type RealtimeEndpoint = {
  protocol: 'openai.realtime' | 'dashscope.realtime' | 'openai.live';
  path: string;
  operation: 'realtime.session';
};

export type RealtimePurpose = 'conversation' | 'transcription';

export function isRealtimeGatewayPath(path: unknown): path is string {
  return (
    typeof path === 'string' &&
    path.length <= 256 &&
    path === path.trim() &&
    /^(?:\/(?!\.{1,2}(?:\/|$))[A-Za-z0-9._~-]+)+$/.test(path)
  );
}

export function parseRealtimeEndpoints(value: unknown): RealtimeEndpoint[] {
  if (!Array.isArray(value)) return [];
  const endpoints = new Map<RealtimeEndpoint['protocol'], RealtimeEndpoint>();
  for (const entry of value) {
    if (entry === null || typeof entry !== 'object') continue;
    const { protocol, path, operation } = entry as Record<string, unknown>;
    if (
      (protocol !== 'openai.realtime' && protocol !== 'dashscope.realtime' && protocol !== 'openai.live') ||
      !isRealtimeGatewayPath(path) ||
      operation !== 'realtime.session' ||
      endpoints.has(protocol)
    ) {
      continue;
    }
    endpoints.set(protocol, { protocol, path, operation });
  }
  return [...endpoints.values()];
}

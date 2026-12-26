import { ServerApiError } from '../serverApiClient.js';

export type AgentNetRejoinOutcome = 'rejoined' | 'skipped' | 'failed' | 'requires-approval';

export class AgentNetRejoinError extends Error {
  constructor(readonly outcome: 'failed' | 'requires-approval') {
    super('AGENT_NET_REJOIN_FAILED');
  }
}

export interface DeviceRejoinPorts {
  selfHostedRelaySelected(): boolean;
  officialFetch(path: string, opts: { method: 'POST'; body: Record<string, never>; timeoutMs: number }): Promise<unknown>;
  rejoinAgentNet(): Promise<'rejoined' | 'skipped'>;
  agentNetRequired(): boolean;
  restartConnection(): void;
  assertCurrent(): void;
  warn(message: string, error?: unknown): void;
}

export const DEVICE_REJOIN_PATH = '/api/device-link/rejoin';

export async function rejoinRemovedDevice(ports: DeviceRejoinPorts): Promise<{ agentNet: AgentNetRejoinOutcome }> {
  if (ports.selfHostedRelaySelected()) throw new Error('DEVICE_REJOIN_OFFICIAL_ONLY');
  try {
    await ports.officialFetch(DEVICE_REJOIN_PATH, { method: 'POST', body: {}, timeoutMs: 10_000 });
  } catch (error) {
    ports.assertCurrent();
    if (error instanceof ServerApiError && error.statusCode === 404) throw new Error('DEVICE_REJOIN_UNSUPPORTED');
    throw error;
  }
  ports.assertCurrent();
  let agentNet: AgentNetRejoinOutcome;
  try {
    agentNet = await ports.rejoinAgentNet();
  } catch (error) {
    ports.assertCurrent();
    ports.warn('agent-net rejoin failed; this device keeps its Device Link registration', error);
    agentNet = (error as { code?: unknown } | null)?.code === 'DEVICE_REENROLLMENT_REQUIRES_APPROVAL'
      ? 'requires-approval'
      : 'failed';
  }
  ports.assertCurrent();
  ports.restartConnection();
  if ((agentNet === 'failed' || agentNet === 'requires-approval') && ports.agentNetRequired()) {
    throw new AgentNetRejoinError(agentNet);
  }
  return { agentNet };
}

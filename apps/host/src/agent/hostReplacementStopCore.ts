import type { ControlledHostStopResult, readEndpointFileSafe } from '../../../desktop/src/main/hostAttachConsistencyCore.js';

export const REPLACEMENT_STOP_EXIT_CODES = Object.freeze({
  stopped: 40,
  notRunning: 41,
  notStarted: 42,
  restartRequired: 43,
  busy: 44,
  idle: 45,
});

export type ReplacementStopOutcome = keyof typeof REPLACEMENT_STOP_EXIT_CODES;

export interface ReplacementStopRequest {
  readonly intent: 'upgrade' | 'uninstall';
  readonly mode: 'stop' | 'stop-if-idle' | 'check';
}

type EndpointRead = ReturnType<typeof readEndpointFileSafe>;
type Endpoint = Extract<EndpointRead, { state: 'present' }>['endpoint'];

export interface ReplacementStopPorts {
  profileUsesHost(): boolean;
  lockFree(): boolean;
  readEndpoint(): EndpointRead;
  tasksRunning(endpoint: Endpoint): Promise<boolean>;
  otherDesktopRunning(): Promise<boolean>;
  stop(endpoint: Endpoint, request: ReplacementStopRequest): Promise<ControlledHostStopResult>;
  cleanExitRecorded(): boolean;
}

const REFUSED_BEFORE_STOPPING: ReadonlySet<string> = new Set([
  'invalid_endpoint',
  'directory_unverified',
  'endpoint_missing_while_writer_active',
  'endpoint_invalid',
  'instance_changed',
  'missing_token',
  'requests_active',
  'stop_unauthorized',
  'stop_rejected',
]);

export function parseReplacementStop(args: readonly string[]): ReplacementStopRequest | null {
  const target = args.find(arg => arg.startsWith('--for='));
  if (target === undefined) return null;
  const intent = target.slice('--for='.length);
  const [mode, ...extra] = args.filter(arg => arg !== target);
  if ((intent !== 'upgrade' && intent !== 'uninstall') || extra.length
    || (mode !== undefined && mode !== '--check' && mode !== '--if-idle')) {
    throw new Error('Usage: cindy-host stop --for=upgrade|uninstall [--check | --if-idle]');
  }
  return { intent, mode: mode === '--check' ? 'check' : mode === '--if-idle' ? 'stop-if-idle' : 'stop' };
}

export async function stopHostForReplacement(
  request: ReplacementStopRequest,
  ports: ReplacementStopPorts,
): Promise<ReplacementStopOutcome> {
  let endpoint: Endpoint;
  try {
    if (!ports.profileUsesHost() || ports.lockFree()) return 'notRunning';
    const found = ports.readEndpoint();
    if (found.state !== 'present') return 'notStarted';
    endpoint = found.endpoint;
    if (request.mode === 'check') return await ports.tasksRunning(endpoint) ? 'busy' : 'idle';
    if (await ports.otherDesktopRunning()) return 'notStarted';
  } catch { return 'notStarted'; }
  const result = await ports.stop(endpoint, request);
  if (result.status === 'stopped') return ports.cleanExitRecorded() ? 'stopped' : 'restartRequired';
  if (result.status === 'timeout') return 'restartRequired';
  if (result.reason === 'tasks_running') return 'busy';
  return REFUSED_BEFORE_STOPPING.has(result.reason) ? 'notStarted' : 'restartRequired';
}

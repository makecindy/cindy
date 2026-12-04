import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import type { JSONRPCMessage } from '@modelcontextprotocol/sdk/types.js';
import { engineObservationEnabled, observationId, observeEngineEvent, observeEngineSpan, observedMeasurement,
  currentEngineObservationContext, type EngineObservationContext } from '@cindy/maker-core/observability';
import {
  currentLocalTrace,
  type DiagnosticSpan,
  type LocalTraceRecording,
} from '../performance-trace/otel';

const operations = new Map([
  ['initialize', 'agent.mcp.stdio.initialize'],
  ['tools/list', 'agent.mcp.stdio.list'],
  ['tools/call', 'agent.mcp.stdio.call'],
]);

/** The host SDK owns this connection. Only numeric correlation data is recorded. */
export class ObservedImportedStdio extends StdioClientTransport {
  private readonly connectionId = observationId();
  private collectionPending = new Map<number, { started: number; method: string; identity: EngineObservationContext }>();
  private pendingRpc = new Map<number, DiagnosticSpan>();
  private startup?: { recording: WeakRef<LocalTraceRecording>; span?: DiagnosticSpan };

  override async start(): Promise<void> {
    const recording = currentLocalTrace();
    if (recording)
      this.startup = {
        recording: new WeakRef(recording),
        span: recording.start('agent.mcp.stdio.start_to_first_list'),
      };
    const consume = this.onmessage;
    this.onmessage = (message) => {
      if ('id' in message && typeof message.id === 'number' && !('method' in message)) {
        const collected = this.collectionPending.get(message.id);
        this.collectionPending.delete(message.id);
        if (collected) observeEngineEvent('mcp.stdio.response', 'D12', 'mcp.imported-stdio', {
          connectionId: this.connectionId, rpcId: message.id, method: collected.method,
          pid: this.pid ?? null, outcome: 'error' in message ? 'failed' : 'completed',
        }, [observedMeasurement('duration', performance.now() - collected.started, 'ms')], collected.identity);
        const span = this.pendingRpc.get(message.id);
        this.pendingRpc.delete(message.id);
        // Optional scalar receipt from the dedicated read-only observation service.
        // Never inspect or export tool content, env, headers or credentials.
        const meta = 'result' in message ? message.result._meta : undefined;
        const probe =
          meta && typeof meta === 'object'
            ? (meta as Record<string, unknown>).cindyReadOnlyProbe
            : undefined;
        const peer =
          probe && typeof probe === 'object'
            ? (probe as Record<string, unknown>).instance
            : undefined;
        const info = {
          'mcp.rpc_id': message.id,
          ...(this.pid == null ? {} : { 'mcp.pid': this.pid }),
          'mcp.response_observed': 1,
          ...(typeof peer === 'number' && Number.isSafeInteger(peer) && peer > 0
            ? { 'mcp.test_peer_instance': peer }
            : {}),
        };
        span?.end(!('error' in message), info);
        if (this.firstListId === message.id) {
          const owner = this.startup?.recording.deref();
          if (owner && this.startup && owner === currentLocalTrace())
            this.startup.span?.end(!('error' in message), info);
          this.startup = undefined;
        }
      }
      consume?.(message);
    };
    const closed = this.onclose;
    this.onclose = () => {
      this.finishPending();
      closed?.();
    };
    try {
      await observeEngineSpan('mcp.stdio.start', 'D02', 'mcp.imported-stdio', () => super.start(), { connectionId: this.connectionId });
      observeEngineEvent('mcp.stdio.connected', 'D02', 'mcp.imported-stdio', { connectionId: this.connectionId, pid: this.pid ?? null });
    } catch (error) {
      this.finishPending();
      throw error;
    }
  }

  private firstListId?: number;
  override async send(message: JSONRPCMessage): Promise<void> {
    if (!('id' in message && typeof message.id === 'number' && 'method' in message))
      return super.send(message);
    const name = operations.get(message.method);
    if (engineObservationEnabled('mcp.stdio.request') && name && this.collectionPending.size < 512) {
      const identity = currentEngineObservationContext();
      this.collectionPending.set(message.id, { started: performance.now(), method: message.method, identity });
      observeEngineEvent('mcp.stdio.request', 'D12', 'mcp.imported-stdio', {
        connectionId: this.connectionId, rpcId: message.id, method: message.method, pid: this.pid ?? null,
      }, [observedMeasurement('requestCount', 1, 'count')], identity);
    }
    const span = name && currentLocalTrace()?.start(name);
    if (span) this.pendingRpc.set(message.id, span);
    if (this.startup && this.firstListId === undefined && message.method === 'tools/list')
      this.firstListId = message.id;
    try {
      await super.send(message);
    } catch (error) {
      this.pendingRpc.get(message.id)?.end(false, { 'mcp.response_observed': 0 });
      this.pendingRpc.delete(message.id);
      const collected = this.collectionPending.get(message.id);
      this.collectionPending.delete(message.id);
      if (collected) observeEngineEvent('mcp.stdio.send-failed', 'D12', 'mcp.imported-stdio', {
        connectionId: this.connectionId, rpcId: message.id, method: collected.method,
      }, [], collected.identity);
      throw error;
    }
  }

  private finishPending(): void {
    for (const [rpcId, pending] of this.collectionPending) observeEngineEvent('mcp.stdio.response-unavailable', 'D12', 'mcp.imported-stdio', {
      connectionId: this.connectionId, rpcId, method: pending.method, reason: 'closed-before-response',
    }, [], pending.identity);
    this.collectionPending.clear();
    observeEngineEvent('mcp.stdio.closed', 'D02', 'mcp.imported-stdio', { connectionId: this.connectionId, confirmedOsExit: false });
    this.startup?.span?.end(undefined, { 'mcp.response_observed': 0 });
    this.startup = undefined;
    for (const span of this.pendingRpc.values())
      span.end(undefined, { 'mcp.response_observed': 0 });
    this.pendingRpc.clear();
  }
}

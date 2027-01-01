import { Socket as UdpSocket } from 'node:dgram';
import { subscribe } from 'node:diagnostics_channel';
import type { Socket } from 'node:net';
import { createInterface } from 'node:readline';
import { WebSocketServer } from 'ws';
import { createMemoryRelayCluster } from '../../memoryCluster.js';
import { startAgentNetRelay, type RelayOptions } from '../../server.js';

const { clustered, ...options } = JSON.parse(process.env.ISOLATION_PROCESS_OPTIONS!) as RelayOptions & { clustered: boolean };
const say = (line: string) => process.stdout.write(line + '\n');

let elapsed = 0, expireDuringUpgrade = false;
const handleUpgrade = WebSocketServer.prototype.handleUpgrade;
WebSocketServer.prototype.handleUpgrade = function (...args) {
  if (expireDuringUpgrade) elapsed = Infinity;
  expireDuringUpgrade = false;
  try { handleUpgrade.apply(this, args); } finally { elapsed = 0; }
};

const reportedPorts = new Map<number, number>();
const emit = UdpSocket.prototype.emit as (this: UdpSocket, event: string | symbol, ...args: unknown[]) => boolean;
UdpSocket.prototype.emit = function (this: UdpSocket, event: string | symbol, ...args: unknown[]) {
  const remote = args[1] as { port: number } | undefined;
  const port = event === 'message' && remote ? reportedPorts.get(remote.port) : undefined;
  if (port === undefined) return emit.call(this, event, ...args);
  const result = emit.call(this, event, args[0], { ...remote, port });
  say('received');
  return result;
} as typeof UdpSocket.prototype.emit;

let accepted: Socket | undefined;
subscribe('net.server.socket', message => { accepted = (message as { socket: Socket }).socket; });

const cluster = createMemoryRelayCluster();
let held: Promise<void> | undefined, release = () => {};
const relay = await startAgentNetRelay({ ...options, host: '127.0.0.1', port: 0, udpPort: 0, now: () => Date.now() + elapsed,
  logger: { info() {}, error() {}, warn: (fields, message) => { say('warn ' + JSON.stringify({ ...fields, message })); } },
  ...(clustered ? { enroll: async () => { throw new Error('unused'); },
    cluster: { replicaId: 'only', secret: 'x'.repeat(32), drainMs: 0, backend: { ...cluster,
      async commit(input) { if (held) { say('held'); await held; } return cluster.commit(input); } } } } : {}) });

createInterface({ input: process.stdin }).on('line', line => {
  const [command, ...values] = line.split(' ');
  if (command === 'hold') held = new Promise(resolve => { release = resolve; });
  if (command === 'release') { held = undefined; release(); }
  if (command === 'leave') void cluster.leave('only');
  if (command === 'expire') expireDuringUpgrade = true;
  if (command === 'report') reportedPorts.set(Number(values[0]), Number(values[1]));
  if (command === 'fail') accepted!.once('close', () => say('closed')).destroy(Object.assign(new Error('unlogged detail'), { code: values[0] }));
  say('done ' + command);
}).on('close', () => process.exit(0));
say('ready ' + relay.udpAddress!.port + ' ' + relay.url);

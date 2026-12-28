import { clusterOwner } from '../../cluster.js';
import { startRelayGateway } from '../../gateway.js';
import { createMemoryRelayCluster } from '../../memoryCluster.js';
import { startAgentNetRelay } from '../../server.js';

const { dataDir, mediaDir, backendUrl, networkId } = JSON.parse(process.env.FORWARDING_PROCESS_OPTIONS!) as Record<string, string>;
const backend = createMemoryRelayCluster();
const relay = await startAgentNetRelay({ dataDir, mediaDir, mode: 'official', host: '127.0.0.1', port: 0,
  enroll: async () => { throw new Error('unused'); },
  cluster: { backend, replicaId: 'entry', secret: 'x'.repeat(32), drainMs: 0 } });
let owner = '';
for (let i = 0; !owner; i++) {
  const candidate = 'owner-' + i;
  if (clusterOwner(networkId, [...backend.members(), { id: candidate, url: backendUrl }])!.id === candidate) owner = candidate;
}
const joined = new Promise<void>(resolve => { backend.onMembers(members => { if (members.some(member => member.id === owner)) resolve(); }); });
await backend.join({ id: owner, url: backendUrl });
await joined;
const gateway = await startRelayGateway({ host: '127.0.0.1', port: 0, legacyUrl: backendUrl, agentNetUrl: backendUrl });
process.stdin.on('close', () => process.exit(0)).resume();
process.stdout.write('ready ' + JSON.stringify({ replica: Number(new URL(relay.url).port), gateway: gateway.port }) + '\n');

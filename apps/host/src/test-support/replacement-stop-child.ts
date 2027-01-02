import fs from 'node:fs';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { assembleHostStop, finishHostStop } from '../assembly/host-stop.js';
import { createOwnerBoundaryStop } from '../agent/owner-boundary.js';
import { publishHostEndpoint } from '../control.mjs';
import { finishHostShutdown } from '../finish-host-shutdown.js';
import { acquireHostServiceLease } from '../runtime-lock.js';
import { createHostServer } from '../server.mjs';

const [profile, recordFile, mode] = process.argv.slice(2) as [string, string, 'clean' | 'unclean'];
const instanceId = '00000000-0000-4000-8000-000000000001';
const token = fs.readFileSync(path.join(profile, 'host-api-token'), 'utf8').trim();
const lease = acquireHostServiceLease(profile);
if (!lease.held) throw new Error('Profile is already in use');

const business = Promise.withResolvers<void>();
let removeEndpoint = () => {};
let taskRunning = false;
const hostStop = assembleHostStop(owner => {
  process.send?.('stopping:' + owner.intent);
  void finishHostStop(owner, {
    shutdown: () => finishHostShutdown(createOwnerBoundaryStop({ beginStop() {} }), server, {
      async handoff() {}, async prepare() {}, async dispose() {}, async stopProxy() {}, closeResources() {}, releaseService() {},
    }),
    async finishClean() {
      removeEndpoint();
      if (mode === 'unclean') throw new Error('clean exit record failed');
      fs.writeFileSync(recordFile, 'clean');
    },
    async closeAfter() { removeEndpoint(); lease.release(); },
    ownershipLost: () => false,
  }, { error() {}, fail() { process.exitCode = 1; } }).finally(() => { process.disconnect?.(); });
}, process);

const server = createHostServer({ token, instanceId, claimStop: hostStop.claimStop,
  relaunchActivity: { blockingActivity: async () => ({ busy: taskRunning }) },
  async listSessions() { process.send?.('request-running'); await business.promise; return []; } });
process.on('message', message => {
  if (message === 'finish-request') business.resolve();
  if (message === 'start-task') { taskRunning = true; process.send?.('task-started'); }
  if (message === 'end-task') { taskRunning = false; process.send?.('task-ended'); }
});
server.listen(0, '127.0.0.1', () => {
  removeEndpoint = publishHostEndpoint(profile, `http://127.0.0.1:${(server.address() as AddressInfo).port}`, instanceId);
  process.send?.('ready');
});

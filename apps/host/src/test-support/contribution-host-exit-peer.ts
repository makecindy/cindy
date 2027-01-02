import { randomUUID } from 'node:crypto';
import { publishHostEndpoint } from '../control.mjs';
import { acquireHostServiceLease } from '../runtime-lock.js';

const [profile, mode] = process.argv.slice(2);
const instanceId = randomUUID();
const lease = acquireHostServiceLease(profile);
if (!lease.held) {
  process.stdout.write(`${JSON.stringify({ held: false, reason: lease.reason })}\n`);
  process.exit(3);
}
const removeEndpoint = mode === 'lock-only' ? () => {} : publishHostEndpoint(profile, 'http://127.0.0.1:4321', instanceId);
process.stdout.write(`${JSON.stringify({ held: true, instanceId, pid: process.pid })}\n`);
const shutdown = () => {
  removeEndpoint();
  lease.release();
  process.exit(0);
};
process.stdin.setEncoding('utf8');
process.stdin.on('data', chunk => {
  if (!String(chunk).includes('stop')) return;
  shutdown();
});
process.stdin.once('end', shutdown);
process.stdin.once('close', shutdown);
setTimeout(shutdown, 60_000);

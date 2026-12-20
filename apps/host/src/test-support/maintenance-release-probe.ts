import { once } from 'node:events';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { HOST_MAINTENANCE_OBSERVER_ID_ENV } from '../agent/wave4/hostMaintenanceBootstrapCore.js';
import { waitForMaintenanceRelease } from '../maintenance-release.js';

const markerDir = process.env.CINDY_TEST_RELEASE_PROBE_DIR ?? process.env.CINDY_TEST_SUPERVISED_CHILD_DIR!;
const nonce = process.env.CINDY_TEST_RELEASE_PROBE_NONCE!;
const observerId = process.env[HOST_MAINTENANCE_OBSERVER_ID_ENV] ?? process.env.CINDY_TEST_RELEASE_PROBE_OBSERVER ?? '';

process.once('exit', code => {
  const marker = path.join(markerDir, `${nonce}.exit`);
  fs.writeFileSync(`${marker}.tmp`, JSON.stringify({ code }));
  fs.renameSync(`${marker}.tmp`, marker);
});
const link = net.connect(Number(process.env.CINDY_TEST_RELEASE_PROBE_PORT), '127.0.0.1');
link.on('error', () => process.exit(96));
await once(link, 'connect');
link.write(`${nonce}\n`);
const selfLimit = setTimeout(() => process.exit(97), 30_000);
await waitForMaintenanceRelease(observerId);
clearTimeout(selfLimit);
process.exit(0);

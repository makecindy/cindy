import { once } from 'node:events';
import { chmodSync } from 'node:fs';
import { createServer } from 'node:http';
import {
  cutoverScope, cutoverSocket, cutoverProof, proofMatches, type CutoverEndpoint,
} from '../../../desktop/src/main/host-cutover-launch.js';
import { acquireDesktopStartupBarrier, type StartupBarrier } from './platform-startup-barrier.js';
import type { AdmissionLease } from '@cindy/maker-core/handover-gate';

async function acquireClientBarrier(profile: string): Promise<StartupBarrier | undefined> {
  if (process.platform === 'darwin' || process.platform === 'win32') return acquireDesktopStartupBarrier(profile);
}

export async function listenForCutoverClient(lease: AdmissionLease, endpoint: CutoverEndpoint, token: string,
  acquireBarrier = acquireClientBarrier) {
  lease.assertCurrent();
  const scope = cutoverScope(lease.profile);
  const socket = cutoverSocket(scope, endpoint.instanceId);
  const barrier = await acquireBarrier(lease.profile);
  const assertCurrent = () => { lease.assertCurrent(); barrier?.assertCurrent(); };
  const server = createServer({ maxHeaderSize: 2048, headersTimeout: 3000, requestTimeout: 3000 }, (req, res) => {
    const nonce = req.headers['x-cindy-challenge'];
    try {
      if (req.method !== 'POST' || req.url !== '/' || typeof nonce !== 'string' || !/^[a-f0-9]{64}$/.test(nonce) ||
          !proofMatches(req.headers['x-cindy-proof'], cutoverProof(token, 'client', scope, endpoint, nonce))) {
        res.writeHead(403).end();
        return;
      }
      assertCurrent();
      if (scope !== cutoverScope(lease.profile)) throw new Error('profile changed');
      res.writeHead(204, { 'x-cindy-proof': cutoverProof(token, 'host', scope, endpoint, nonce) }).end();
    } catch { res.writeHead(409).end(); }
  });
  let closing = false;
  const release = () => {
    if (closing) return;
    closing = true;
    server.close();
    server.closeAllConnections();
    void barrier?.release();
  };
  try {
    assertCurrent();
    const ready = once(server, 'listening');
    server.listen(socket);
    await ready;
    if (process.platform !== 'win32') chmodSync(socket, 0o600);
    assertCurrent();
    return release;
  } catch (error) { release(); throw error; }
}

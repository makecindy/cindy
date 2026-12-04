import assert from 'node:assert/strict';
import { randomInt, randomUUID } from 'node:crypto';

const host = '127.0.0.1';
const attempts = 12;

// Bind the workload server itself. Do not reserve a port on a different server
// and release it before the workload binds. Follow the packaged proxy's
// private-port range; Windows may assign Fetch-blocked ports to listen(0).
export async function listenFetchLoopback(server) {
  assert(!server.listening, 'Fixture is already listening');
  const handlers = server.rawListeners('request');
  const challenge = '/fixture-ready/' + randomUUID();
  const proof = randomUUID();
  const probe = (req, res) => {
    if (req.method === 'HEAD' && req.url === challenge)
      res.writeHead(204, { 'x-fixture-ready': proof, connection: 'close' }).end();
    else res.writeHead(404, { connection: 'close' }).end();
  };
  // No workload handler sees a probe. Restore even once-listeners verbatim.
  for (const handler of handlers) server.removeListener('request', handler);
  server.on('request', probe);
  try {
    const tried = new Set();
    let lastError;
    for (let i = 0; i < attempts; i++) {
      let port = randomInt(49152, 65536);
      while (tried.has(port)) port = port === 65535 ? 49152 : port + 1;
      tried.add(port);
      try {
        await new Promise((resolve, reject) => {
          const onError = error => { server.off('listening', onListen); reject(error); };
          const onListen = () => { server.off('error', onError); resolve(); };
          server.once('error', onError);
          server.once('listening', onListen);
          try { server.listen(port, host); }
          catch (error) { server.off('listening', onListen); server.off('error', onError); reject(error); }
        });
        const addr = server.address();
        assert(addr?.port === port && addr.address === host, 'Unexpected fixture listener');
        const response = await fetch('http://' + host + ':' + port + challenge, {
          method: 'HEAD', redirect: 'error', signal: AbortSignal.timeout(1500),
        });
        if (response.status !== 204 || response.headers.get('x-fixture-ready') !== proof)
          throw Error('Unverified fixture listener');
        return port;
      } catch (error) {
        lastError = error;
        if (server.listening) {
          await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
        } else if (!['EADDRINUSE', 'EACCES', 'EADDRNOTAVAIL'].includes(error.code)) {
          throw error;
        }
      }
    }
    throw Error('No Fetch-reachable loopback fixture listener after ' + attempts + ' attempts', {cause:lastError});
  } finally {
    server.off('request', probe);
    for (const handler of handlers) server.on('request', handler);
  }
}

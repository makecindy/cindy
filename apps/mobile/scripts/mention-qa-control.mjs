import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';

const [stateFile, portText = '24762'] = process.argv.slice(2);
const port = Number(portText);
if (!stateFile || !Number.isInteger(port) || port < 1 || port > 65535) {
  throw new Error('Usage: node apps/mobile/scripts/mention-qa-control.mjs <state.json> [port] (state: {"room":0..2,"single":0..1})');
}

let lastState = '';
createServer((request, response) => {
  if (request.method !== 'GET' || request.url !== '/state') {
    response.writeHead(404).end();
    return;
  }
  try {
    const { room, single } = JSON.parse(readFileSync(stateFile, 'utf8'));
    if (![0, 1, 2].includes(room) || ![0, 1].includes(single)) throw new Error('invalid stage');
    const body = JSON.stringify({ room, single });
    if (body !== lastState) {
      lastState = body;
      console.log(new Date().toISOString(), body);
    }
    response.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' }).end(body);
  } catch {
    response.writeHead(503).end();
  }
}).listen(port, '127.0.0.1', () => console.log(`Mention QA controller: http://127.0.0.1:${port}/state`));

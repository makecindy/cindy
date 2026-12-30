import readline from 'node:readline';

const [mode = 'wait'] = process.argv.slice(2);
const send = (event: Record<string, unknown>) => process.stdout.write(JSON.stringify(event) + '\n');
const alive = setInterval(() => {}, 1000);

if (mode === 'answer-now') send({ event: 'start', status: 'busy' });
if (mode === 'intermediate') {
  send({ event: 'stopping' });
  send({ event: 'running', port: 1 });
}
if (mode === 'exit') {
  process.stderr.write('synthetic-secret-token\n');
  process.exit(3);
}
if (mode === 'garbled') process.stdout.write('synthetic-secret-token is not an event\n');

readline.createInterface({ input: process.stdin }).on('line', line => {
  if (line === 'busy') send({ event: 'start', status: 'busy' });
  if (line === 'ping') send({ event: 'pong' });
  if (line === 'exit') {
    clearInterval(alive);
    process.exit(0);
  }
});

import test from 'node:test';
import { spawn } from 'node:child_process';
import { once } from 'node:events';

test('first health of the real case, repeated', { skip: process.platform !== 'win32', timeout: 16 * 60_000 }, async t => {
  const started = performance.now();
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  while (performance.now() - started < 10 * 60_000) {
    const child = spawn(process.execPath, ['--import', './src/loaders/test-region.mjs', '--import', 'tsx', '--import', './src/loaders/register-raw.mjs',
      '--test', '--test-reporter=tap', '--test-name-pattern=source serve keeps health responsive', 'src/startup-account.test.mjs'],
    { env, stdio: ['ignore', 'pipe', 'inherit'] });
    let out = '';
    child.stdout.setEncoding('utf8').on('data', chunk => { out += chunk; });
    const [code] = await once(child, 'close');
    const boot = /spawn to endpoint: (\d+) ms/.exec(out)?.[1] ?? null;
    const health = /First \/health response including its body: (\d+) ms/.exec(out)?.[1] ?? null;
    const error = /^\s*error: (.*)$/m.exec(out)?.[1] ?? null;
    t.diagnostic('FH_REAL ' + JSON.stringify({ code, boot: Number(boot), health: health === null ? null : Number(health), error }));
  }
});

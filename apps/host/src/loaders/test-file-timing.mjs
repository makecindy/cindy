import { appendFileSync } from 'node:fs';
import { relative } from 'node:path';
import { isMainThread } from 'node:worker_threads';

const output = process.env.CINDY_HOST_TEST_TIMES;
const entry = process.argv[1] ?? '';
if (output && isMainThread && /\.test\.(mjs|ts)$/.test(entry)) {
  const file = relative(process.cwd(), entry).replaceAll('\\', '/');
  const elapsed = performance.now.bind(performance);
  process.once('exit', () => {
    try {
      appendFileSync(output, `${file}\t${Math.round(elapsed())}\n`);
    } catch {
      return;
    }
  });
}

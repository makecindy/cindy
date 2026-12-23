import { parentPort, resourceLimits, workerData } from 'node:worker_threads';
import { writeFileSync } from 'node:fs';
import path from 'node:path';

function extract(request: { id: string; data: Uint8Array }) {
  const mode = Buffer.from(request.data).toString();
  const cwd = process.cwd();
  if (!(request.data instanceof Uint8Array) || process.env.CINDY_PDF_TEST_SENTINEL ||
      process.env.TMPDIR !== cwd || process.env.TEMP !== cwd || process.env.TMP !== cwd || resourceLimits.maxOldGenerationSizeMb !== 128 ||
      resourceLimits.maxYoungGenerationSizeMb !== 24) process.exit(17);
  const filename = path.join(path.dirname(cwd), mode + '.json');
  writeFileSync(filename, JSON.stringify({ cwd, pid: process.pid, supervisor: process.ppid }));
  if (mode === 'crash') process.exit(3);
  if (mode === 'invalid') { parentPort!.postMessage({ id: request.id, ok: true, result: {} }); return; }
  if (mode === 'memory') {
    const bytes = Buffer.alloc(300 * 1024 * 1024, 73);
    Object.assign(globalThis, { retainedFixture: bytes });
  }
  if (mode === 'lost') { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 6500); process.exit(2); }
  if (mode !== 'ok') Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
  parentPort!.postMessage({ id: request.id, ok: true, result: { sections: ['ok'], clipped: false, pagesInspected: 1, numPages: 1 } });
}

extract(workerData);

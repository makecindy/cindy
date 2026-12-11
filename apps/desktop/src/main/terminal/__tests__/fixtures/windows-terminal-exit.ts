import assert from 'node:assert/strict';
import { PtyManager } from '../../ptyManager.js';

const owner = { isDestroyed: () => false, once: () => {} };

if (process.argv.includes('--early-dispose')) {
  const manager = new PtyManager<typeof owner>({
    sink: {
      emitData: () => {},
      emitExit: () => {},
    },
  });
  manager.create({
    id: 'early',
    cwd: process.cwd(),
    owner,
    program: {
      command: process.execPath,
      args: ['-e', 'setInterval(() => {}, 60000)'],
    },
  });
  const startedAt = performance.now();
  manager.dispose('early');
  const elapsedMs = performance.now() - startedAt;
  assert.ok(elapsedMs < 1000, `early dispose took too long: ${elapsedMs.toFixed(1)}ms`);
  assert.equal(manager.has('early'), false);
} else {
  const token = 'CINDY_PTY_OUTPUT_0123456789';
  let output = '';
  let exited = false;
  const manager = new PtyManager<typeof owner>({ sink: {
    emitData: (_owner, { chunk }) => { output += chunk; },
    emitExit: (_owner, { exit }) => {
      assert.equal(exit.code, 0);
      assert.ok(output.includes(token), 'missing final shell output');
      exited = true;
      if (process.argv.includes('--dispose')) manager.dispose('cmd');
    },
  } });
  manager.create({ id: 'cmd', cwd: process.cwd(), owner, program: {
    command: process.env.ComSpec ?? 'cmd.exe', args: ['/d', '/q', '/c', 'echo ' + token],
  } });
  process.once('beforeExit', () => assert.ok(exited, 'shell exit notification missing'));
}

import { withRetiredGroupExecutor, type GroupExecutorScope } from '../agent/group-handoff-executor.js';

interface Start { scope: GroupExecutorScope; retired: boolean }
let generation = 0;
let release: (() => void) | undefined;
process.on('message', (message: Start | 'release' | 'invalidate') => {
  if (message === 'release') return release?.();
  if (message === 'invalidate') { generation++; return; }
  const captured = generation;
  const check = () => { if (generation !== captured) throw new Error('generation changed'); };
  void withRetiredGroupExecutor(message.scope, () => message.retired ? check : null, async assertCurrent => {
    await new Promise<void>(resolve => { release = resolve; process.send?.('entered'); });
    assertCurrent();
    process.send?.('dispatched');
  }).then(result => process.send?.(result.status), () => process.send?.('revoked'));
});

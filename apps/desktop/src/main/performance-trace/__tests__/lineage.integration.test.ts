import { it, expect } from 'vitest';
import { mkdtemp, rm, writeFile, mkdir } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { openTraceLineage } from '../lineage-store';

// T09 integration: real exclusive files protect concurrent owners/claimants and recover without normal stop.
// Temporary sandbox only; unit fixtures cannot prove filesystem exclusive-create semantics.
it('recovers a flushed write without checkpoint and permits only one concurrent consumer', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'cindy-lineage-'));
  try {
    const a = await openTraceLineage(root, () => true);
    a.put('exact', { traceId: '1'.repeat(32), spanId: '2'.repeat(16) }); await a.flush();
    const [b, c] = await Promise.all([openTraceLineage(root, () => true), openTraceLineage(root, () => true)]);
    await Promise.all([b.claim('exact'), c.claim('exact')]);
    const links = [b.take('exact'), c.take('exact')].filter(Boolean);
    expect(links).toEqual([{ traceId: '1'.repeat(32), spanId: '2'.repeat(16) }]);
    await Promise.all([b.flush(), c.flush()]);
    expect((await openTraceLineage(root, () => true)).take('exact')).toBeUndefined();
  } finally { await rm(root, { recursive: true, force: true }); }
});
it('does not overwrite a conflicting writer and rejects owner-invalidated writes and torn files', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'cindy-lineage-'));
  try {
    const [a, b] = await Promise.all([openTraceLineage(root, () => true), openTraceLineage(root, () => true)]);
    a.put('same', { traceId: '1'.repeat(32), spanId: '2'.repeat(16) });
    b.put('same', { traceId: '3'.repeat(32), spanId: '4'.repeat(16) });
    await Promise.all([a.flush(), b.flush()]);
    expect(a.snapshot().entries.length + b.snapshot().entries.length).toBe(1);
    let current = true; const stale = await openTraceLineage(root, () => current); current = false;
    stale.put('stale', { traceId: '5'.repeat(32), spanId: '6'.repeat(16) }); await stale.flush();
    const dir = path.join(root, 'task-lineage-v2'); await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, 'a'.repeat(64) + '.json'), '{');
    const restored = await openTraceLineage(root, () => true);
    expect(restored.snapshot().entries).toHaveLength(1);
    expect(restored.take('stale')).toBeUndefined();
  } finally { await rm(root, { recursive: true, force: true }); }
});

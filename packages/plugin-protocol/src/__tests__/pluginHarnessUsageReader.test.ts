import { describe, expect, it } from 'vitest';
import { createPluginHarnessUsageReader } from '../pluginHarnessUsageReader.js';

const ENGINE = 'dsh-plugin:dsh';
const usage = { updatedAt: 1, balances: [{ currency: 'CNY', amount: '1.00' }] };

describe('plugin engine usage reads', () => {
  it('keeps a task read of an engine that still reports usage, and drops it when the engine stops', async () => {
    const reader = createPluginHarnessUsageReader();
    const owner = {};
    let answer!: (value: unknown) => void;
    const kept = reader.read(owner, null, `${ENGINE}|task:t1`, () => new Promise((resolve) => { answer = resolve; }));
    await new Promise((resolve) => setTimeout(resolve, 0));
    reader.retainReportingEngines(owner, null, [{ key: ENGINE, reportsUsage: true }]);
    answer(usage);
    expect(await kept.result).toEqual(usage);

    let late!: (value: unknown) => void;
    const dropped = reader.read(owner, null, `${ENGINE}|task:t2`, () => new Promise((resolve) => { late = resolve; }));
    await new Promise((resolve) => setTimeout(resolve, 0));
    reader.retainReportingEngines(owner, null, [{ key: ENGINE }]);
    late(usage);
    expect(await dropped.result).toBeNull();
  });
});

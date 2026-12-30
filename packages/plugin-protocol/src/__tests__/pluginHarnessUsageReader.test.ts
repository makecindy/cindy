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

  it('supports synchronous peek, retains SWR value on refresh error, and clears via invalidate', async () => {
    const reader = createPluginHarnessUsageReader();
    const owner = {};
    expect(reader.peek(owner, null, ENGINE)).toBeNull();

    const first = reader.read(owner, null, ENGINE, async () => usage);
    expect(await first.result).toEqual(usage);
    expect(reader.peek(owner, null, ENGINE)).toEqual(usage);

    const failedRefresh = reader.read(
      owner,
      null,
      ENGINE,
      async () => {
        throw new Error('transient');
      },
      { force: true },
    );
    expect(await failedRefresh.result).toEqual(usage);
    expect(reader.peek(owner, null, ENGINE)).toEqual(usage);

    reader.invalidate(owner, null, ENGINE);
    expect(reader.peek(owner, null, ENGINE)).toBeNull();
  });

  it.each([null, {}, { balances: 'broken' }])('keeps the last good reading when a refresh answers %j', async (empty) => {
    const reader = createPluginHarnessUsageReader();
    const owner = {};
    expect(await reader.read(owner, null, ENGINE, async () => usage).result).toEqual(usage);

    const refreshed = reader.read(owner, null, ENGINE, async () => empty, { force: true });
    expect(await refreshed.result).toEqual(usage);
    expect(reader.peek(owner, null, ENGINE)).toEqual(usage);
  });

  it('keeps a snapshot that arrives with a failure marker on a cold read', async () => {
    const reader = createPluginHarnessUsageReader();
    const owner = {};
    const failed = reader.read(owner, null, ENGINE, async () => ({ ...usage, readFailed: true }));
    expect(await failed.result).toEqual(usage);
    expect(failed.lastReadFailed).toBe(true);
    expect(reader.peek(owner, null, ENGINE)).toEqual(usage);

    const recovered = reader.read(owner, null, ENGINE, async () => usage, { force: true });
    expect(await recovered.result).toEqual(usage);
    expect(recovered.lastReadFailed).toBe(false);
  });
});

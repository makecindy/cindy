import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { formatGhostRoster } from 'cindy-tools';
import { isPluginRosterBrief, PluginRosterMetadata } from '../rosterBriefsCore';

it.each(['', '   ', '<hidden>', 'a\nb', 'a\u0000b', 'a\u2028b', '字'.repeat(41)])('rejects invalid model output %j', output => {
  expect(isPluginRosterBrief(output)).toBe(false);
});

it('queues work after rendering and caches successful briefs only for the same recall text and identity', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cindy-roster-'));
  const filePath = join(dir, 'roster.json');
  const summarize = vi.fn(async (_recall: string) => '用于同步项目文件。');
  const base = { filePath, summarize, isCurrent: () => true, warn: vi.fn() };
  const first = new PluginRosterMetadata({ ...base, failed: new Set() });
  const pending = { id: 'zzz', instanceKey: '_ns__org__zzz', name: '冷区插件', recall: '用于同步文件。' };
  const items = [...Array.from({ length: 16 }, (_, i) => ({ id: String(i), name: '常用插件' })), pending];
  let reopened: PluginRosterMetadata | undefined;
  try {
    await first.noteInstallation(pending.instanceKey, 123);
    const roster = formatGhostRoster(items, { readBrief: item => first.readBrief(item) });
    expect(roster).toContain('"recall":"用于同步文件。"');
    expect(summarize).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(first.readBrief(pending)).toBe('用于同步项目文件。'));
    expect(summarize).toHaveBeenCalledTimes(1);
    first.close();

    reopened = new PluginRosterMetadata({ ...base, failed: new Set() });
    const cache = reopened;
    await vi.waitFor(() => expect(cache.readBrief(pending)).toBe('用于同步项目文件。'));
    expect(cache.installedAt.get(pending.instanceKey)).toBe(123);
    expect(summarize).toHaveBeenCalledTimes(1);
    expect(cache.readBrief({ ...pending, recall: '新的召回说明' })).toBeUndefined();
    expect(cache.readBrief({ ...pending, instanceKey: '_root__zzz' })).toBeUndefined();
    expect(summarize).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => expect(summarize).toHaveBeenCalledTimes(3));
    expect(Object.values(JSON.parse(readFileSync(filePath, 'utf8')).briefs)).toEqual([
      '用于同步项目文件。', '用于同步项目文件。', '用于同步项目文件。',
    ]);
  } finally {
    first.close();
    reopened?.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

it('uses a sentence-boundary or 40-character fallback after failure and retries after restart', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cindy-roster-'));
  const summarize = vi.fn(async (recall: string) => recall.startsWith('可') ? '<malformed>' : undefined);
  const base = { filePath: join(dir, 'roster.json'), summarize, isCurrent: () => true, warn: vi.fn() };
  const failed = new Set<string>();
  const roster = new PluginRosterMetadata({ ...base, failed });
  const failure = { id: 'failure', name: 'Failure', recall: '可以查询。可以修改！'.concat('字'.repeat(40)) };
  const unavailable = { id: 'unavailable', name: 'Unavailable', recall: '字'.repeat(50) };
  let reopened: PluginRosterMetadata | undefined;
  let restarted: PluginRosterMetadata | undefined;
  try {
    expect(roster.readBrief(failure)).toBeUndefined();
    expect(roster.readBrief(unavailable)).toBeUndefined();
    await vi.waitFor(() => expect(roster.readBrief(unavailable)).toBe('字'.repeat(40)));
    expect(roster.readBrief(failure)).toBe('可以查询。可以修改！');
    expect(summarize).toHaveBeenCalledTimes(2);
    roster.close();
    reopened = new PluginRosterMetadata({ ...base, failed });
    expect(reopened.readBrief(failure)).toBe('可以查询。可以修改！');
    expect(summarize).toHaveBeenCalledTimes(2);
    restarted = new PluginRosterMetadata({ ...base, failed: new Set() });
    const newCache = restarted;
    expect(newCache.readBrief(failure)).toBeUndefined();
    await vi.waitFor(() => expect(newCache.readBrief(failure)).toBe('可以查询。可以修改！'));
    expect(summarize).toHaveBeenCalledTimes(3);
  } finally {
    roster.close();
    reopened?.close();
    restarted?.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

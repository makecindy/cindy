import { describe, expect, it, vi } from 'vitest';

import { createEntryWidgetWriter, type EntryWidgetInput } from '@/device-link/entryWidgetWriter';
import type { DesktopEntryRow } from '@/device-link/useDesktopEntryRows';
import type { EntryWidgetTarget } from '../../modules/cindy-entry-widget/src';

vi.mock('expo-linking', () => ({ createURL: (path: string) => `cindycn://${path}` }));

function row(title: string, extra: Partial<DesktopEntryRow> = {}): DesktopEntryRow {
  return {
    deviceId: 'device-1',
    deviceName: '家里笔记本',
    collectionId: 'teammates',
    companionId: `bot-${title}`,
    sessionId: `session-${title}`,
    title,
    online: true,
    avatar: null,
    ...extra,
  };
}

function input(rows: DesktopEntryRow[], extra: Partial<EntryWidgetInput> = {}): EntryWidgetInput {
  return {
    accountKey: '1:user-a',
    authenticated: true,
    ready: true,
    rows,
    cindyTaskTitle: 'Cindy 任务',
    ...extra,
  };
}

function harness(options: { gate?: Promise<void> } = {}) {
  const written: EntryWidgetTarget[][] = [];
  const write = async (targets: readonly EntryWidgetTarget[]) => {
    written.push(targets.map((target) => ({ ...target })));
    return true;
  };
  const resolveIcon = vi.fn(async (target: { title: string }) => {
    await options.gate;
    return { kind: 'glyph' as const, text: target.title.slice(0, 1) };
  });
  return { written, write, resolveIcon, titles: () => written.at(-1)?.map((target) => target.title) };
}

function gate() {
  let release!: () => void;
  const opened = new Promise<void>((resolve) => { release = resolve; });
  return { opened, release };
}

describe('桌面入口写入队列', () => {
  it('等头像期间来的名单变化会补写，最后一次不会丢', async () => {
    const pending = gate();
    const { write, resolveIcon, titles } = harness({ gate: pending.opened });
    const writer = createEntryWidgetWriter({ write, resolveIcon });
    const first = writer.update(input([row('阿明')]));
    const second = writer.update(input([row('阿明'), row('贝拉')]));
    pending.release();
    await Promise.all([first, second]);
    expect(titles()).toEqual(['Cindy 任务', '阿明', '贝拉']);
  });

  it('退登后清空原生快照，重新登录再写回来', async () => {
    const { written, write, resolveIcon } = harness();
    const writer = createEntryWidgetWriter({ write, resolveIcon });
    await writer.update(input([row('阿明')]));
    expect(written).toHaveLength(1);
    await writer.update(input([], { authenticated: false }));
    expect(written.at(-1)).toEqual([]);
    await writer.update(input([row('阿明')]));
    expect(written.at(-1)?.map((target) => target.title)).toEqual(['Cindy 任务', '阿明']);
  });

  it('退登时还没回来的头像结果不会写回旧账号', async () => {
    const pending = gate();
    const { written, write, resolveIcon } = harness({ gate: pending.opened });
    const writer = createEntryWidgetWriter({ write, resolveIcon });
    const signedIn = writer.update(input([row('阿明')]));
    const signedOut = writer.update(input([], { authenticated: false }));
    pending.release();
    await Promise.all([signedIn, signedOut]);
    expect(written).toEqual([[]]);
  });

  it('切账号后重新取图，不会复用上一个账号的图标缓存', async () => {
    const { written, write, resolveIcon } = harness();
    const writer = createEntryWidgetWriter({ write, resolveIcon });
    const companion = row('阿明', { avatar: { kind: 'media', value: 'cindy-media://a' } });
    await writer.update(input([companion]));
    await writer.update(input([companion], { accountKey: '2:user-b' }));
    expect(resolveIcon).toHaveBeenCalledTimes(2);
    expect(written).toHaveLength(2);
  });

  it('内容没变时不重复写原生、也不重新取图', async () => {
    const { written, write, resolveIcon } = harness();
    const writer = createEntryWidgetWriter({ write, resolveIcon });
    await writer.update(input([row('阿明')]));
    await writer.update(input([row('阿明')]));
    expect(written).toHaveLength(1);
    expect(resolveIcon).toHaveBeenCalledTimes(1);
  });

  it('同伴会话换了新的 sessionId 时即使标题没变也会重写', async () => {
    const { written, write, resolveIcon } = harness();
    const writer = createEntryWidgetWriter({ write, resolveIcon });
    await writer.update(input([row('阿明', { sessionId: 'session-old' })]));
    await writer.update(input([row('阿明', { sessionId: 'session-new' })]));
    expect(written).toHaveLength(2);
    expect(written.at(-1)?.[1]?.url).toContain('session-new');
  });

  it('登录未就绪时不动原生快照', async () => {
    const { written, write, resolveIcon } = harness();
    const writer = createEntryWidgetWriter({ write, resolveIcon });
    await writer.update(input([row('阿明')], { ready: false }));
    expect(written).toEqual([]);
  });

  it('清空失败时会再试一次', async () => {
    const written: EntryWidgetTarget[][] = [];
    let clears = 0;
    const write = async (targets: readonly EntryWidgetTarget[]) => {
      if (targets.length === 0 && clears++ === 0) return false;
      written.push([...targets]);
      return true;
    };
    const writer = createEntryWidgetWriter({ write, resolveIcon: async () => ({ kind: 'brand' }) });
    await writer.update(input([row('阿明')]));
    await writer.update(input([], { authenticated: false }));
    expect(written.map((targets) => targets.length)).toEqual([2]);
    await writer.update(input([], { authenticated: false, accountKey: '1:user-a' }));
    expect(written.at(-1)).toEqual([]);
  });
});

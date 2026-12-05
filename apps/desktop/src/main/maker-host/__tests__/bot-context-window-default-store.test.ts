import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { beforeEach, describe, expect, it, vi } from 'vitest';

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-buddy-context-window-default-'));
const FILE = path.join(tempRoot, 'buddy-context-window-default.json');

vi.mock('../../ownerContext.js', () => ({
  ownerScopedPath: (...parts: string[]) => path.join(tempRoot, ...parts),
}));
vi.mock('../logger-adapter.js', () => ({
  desktopMakerLogger: { child: () => ({ info: vi.fn(), warn: vi.fn() }) },
}));

import {
  readBuddyContextWindowDefault,
  writeBuddyContextWindowDefault,
} from '../bot-context-window-default-store';

describe('buddy context window default store', () => {
  beforeEach(() => {
    fs.rmSync(FILE, { force: true });
  });

  // 「没设置过」必须是缺席，不是某个快照值：模型目录把窗口调大后，没设置过的伙伴要直接吃到新默认。
  it('starts at follow-model-default and round-trips a written value', async () => {
    expect(readBuddyContextWindowDefault()).toBeNull();
    expect(await writeBuddyContextWindowDefault(500_000)).toBe(500_000);
    expect(readBuddyContextWindowDefault()).toBe(500_000);
    expect(JSON.parse(fs.readFileSync(FILE, 'utf-8'))).toEqual({ contextWindowBudget: 500_000 });
  });

  it('clears back to follow-model-default instead of snapshotting the window', async () => {
    await writeBuddyContextWindowDefault(500_000);
    expect(await writeBuddyContextWindowDefault(null)).toBeNull();
    expect(readBuddyContextWindowDefault()).toBeNull();
    // 清除 = 不留下任何数字（文件不存在 / 没有该键），而不是写一个当前默认值的快照。
    expect(fs.existsSync(FILE) ? JSON.parse(fs.readFileSync(FILE, 'utf-8')) : {}).toEqual({});
  });

  // 手改文件也是正式契约：mtime / 大小守卫让下一次读取生效；不可用的值按未设置处理。
  it('follows a hand-edited file and ignores unusable values', async () => {
    fs.writeFileSync(FILE, JSON.stringify({ contextWindowBudget: 262_144 }), 'utf-8');
    expect(readBuddyContextWindowDefault()).toBe(262_144);
    fs.writeFileSync(FILE, JSON.stringify({ contextWindowBudget: 999 }), 'utf-8');
    expect(readBuddyContextWindowDefault()).toBeNull();
    fs.writeFileSync(FILE, '{ not json', 'utf-8');
    expect(readBuddyContextWindowDefault()).toBeNull();
  });
});

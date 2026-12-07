/*
 * 测试价值
 * - 生产入口与可观察结果：readGhostRecommendationEntries / loadGhostUnread 读取真实 profile 文件后，
 *   日志里出现的字段；推荐文案与未读摘要不得进入 INFO/WARN 日志，损坏文件也不得带出原始解析错误。
 * - Bug／规则依据：独立预审 #8（通用 override-settings 默认日志把已加载配置与解析错误写进日志）。
 * - 现有覆盖缺口：overrideSettingsFile.test.ts 已覆盖 logLoadedValue / logReadErrorDetails 的通用开关，
 *   但两个意识存储未接线，读取真实损坏文件仍会把载荷写进日志。
 * - 最小失败输入：ghost-recommendations.json / ghost-unread.json 内含可识别文案；或 JSON 被截断。
 * - tier：unit（临时 profile 目录、真实存储文件、记录式日志，无窗口无钥匙串）。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ root: '' }));
const captured = vi.hoisted(() => ({ info: [] as unknown[][], warn: [] as unknown[][] }));

vi.mock('../../appSessionState.js', () => ({
  ownerScopedUserDataPath: (...parts: string[]) => path.join(state.root, 'owner-a', ...parts),
  activeOwnerScopeKey: () => 'owner-a',
  isAppSessionBoundaryPending: () => false,
}));
vi.mock('../../maker-host/logger-adapter.js', () => ({
  desktopMakerLogger: {
    child: () => ({
      info: (...args: unknown[]) => captured.info.push(args),
      warn: (...args: unknown[]) => captured.warn.push(args),
    }),
  },
}));

import { readGhostRecommendationEntries } from '../ghostRecommendationStore';
import { loadGhostUnread } from '../ghostUnreadStore';

const RECOMMENDATION_CANARY = 'private recommendation prompt sentinel';
const UNREAD_CANARY = 'private unread summary sentinel';

function profileFile(name: string): string {
  const file = path.join(state.root, 'owner-a', name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  return file;
}

function writeReadableFiles() {
  fs.writeFileSync(profileFile('ghost-recommendations.json'), JSON.stringify({
    entries: [{
      id: 'helper',
      items: [{ id: 'one', label: RECOMMENDATION_CANARY, prompt: RECOMMENDATION_CANARY }],
    }],
  }), 'utf-8');
  fs.writeFileSync(profileFile('ghost-unread.json'), JSON.stringify({
    entries: { helper: { summary: UNREAD_CANARY, at: 500 } },
  }), 'utf-8');
}

function expectNoPayload() {
  const calls = JSON.stringify([...captured.info, ...captured.warn]);
  expect(calls).not.toContain(RECOMMENDATION_CANARY);
  expect(calls).not.toContain(UNREAD_CANARY);
}

beforeEach(() => {
  state.root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-ghost-log-payload-'));
  captured.info.length = 0;
  captured.warn.length = 0;
});

afterEach(() => {
  if (state.root) fs.rmSync(state.root, { recursive: true, force: true });
});

describe('ghost stores keep payload out of logs', () => {
  it('loads readable files without logging recommendation prompts or unread summaries', () => {
    writeReadableFiles();

    expect(readGhostRecommendationEntries()[0].items?.[0].label).toBe(RECOMMENDATION_CANARY);
    expect(loadGhostUnread()).toEqual([{ ghostId: 'helper', summary: UNREAD_CANARY, at: 500 }]);

    expectNoPayload();
    const loaded = captured.info.map(([message, meta]) => [message, meta]);
    expect(loaded).toContainEqual([
      'ghost-recommendations settings loaded',
      { path: profileFile('ghost-recommendations.json'), isCustomized: true },
    ]);
    expect(loaded).toContainEqual([
      'ghost-unread settings loaded',
      { path: profileFile('ghost-unread.json'), isCustomized: true },
    ]);
  });

  it('falls back on corrupted files without logging their contents, parse details or deleting them', () => {
    const recommendations = profileFile('ghost-recommendations.json');
    const unread = profileFile('ghost-unread.json');
    fs.writeFileSync(recommendations, '{"entries":[{"id":"helper","items":[{"label":"' + RECOMMENDATION_CANARY, 'utf-8');
    fs.writeFileSync(unread, '{"entries":{"helper":{"summary":"' + UNREAD_CANARY, 'utf-8');

    expect(readGhostRecommendationEntries()).toEqual([]);
    expect(loadGhostUnread()).toEqual([]);

    expectNoPayload();
    expect(JSON.stringify(captured.warn)).not.toMatch(/Unexpected|position \d|is not valid JSON/i);
    expect(captured.warn.map(([message, meta]) => [message, meta])).toEqual([
      ['ghost-recommendations settings read failed; falling back to defaults', { path: recommendations }],
      ['ghost-unread settings read failed; falling back to defaults', { path: unread }],
    ]);
    expect(fs.existsSync(recommendations)).toBe(true);
    expect(fs.existsSync(unread)).toBe(true);
  });
});

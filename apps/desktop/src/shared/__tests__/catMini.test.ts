import i18next from 'i18next';
import zh from '../../renderer/i18n/locales/zh-CN/common.json';
import { beforeAll as setUpLocale } from 'vitest';
setUpLocale(async () => {
  await i18next.init({
    lng: 'zh-CN',
    resources: { 'zh-CN': { translation: zh } },
    interpolation: { escapeValue: false },
  });
});
import { describe, expect, it } from 'vitest';
import { formatMiniUnreadSummary } from '../../renderer/cat-mini-text';
import { miniTodos, type MiniTask } from '../catMini';
const row = (id: string, phase: MiniTask['phase'], unread = false, device?: string): MiniTask => ({
  id,
  phase,
  unread,
  sessionId: JSON.stringify([device ?? null, id]),
  deviceId: device,
  local: !device,
  current: false,
  rowStatus: phase,
  cat: 'idle',
  title: id,
  compactDetail: '',
  lastActivityAt: 0,
});
describe('desktop cat task strips', () => {
  it('keeps every unread buddy addressable at the end of a long list', () => {
    const rows = Array.from({ length: 10000 }, (_, i) => ({
      ...row(String(i), 'running', true), companion: i % 2 ? 'Buddy' : undefined
    }));
    const todos = miniTodos(rows);
    expect(todos.count).toBe(10000);
    expect(todos.unread).toHaveLength(5000);
    expect(todos.unread.at(-1)).toBe(rows.at(-1));
  });
  it('counts a task only once across strips and preserves independent devices', () => {
    const a = { ...row('same', 'running', true), companion: 'Buddy' },
      b = row('same', 'running', false, 'remote');
    expect(miniTodos([a, b])).toEqual({ running: [a, b], unread: [a], count: 2 });
  });
  it('lists only unread companion replies in To Read and counts queued work separately', () => {
    const unread = { ...row('unread', 'completed', true), companion: 'Unread buddy' };
    const read = { ...row('read', 'completed'), companion: 'Read buddy' };
    const waiting = {
      ...row('ask', 'needs-interaction'),
      companion: 'Waiting buddy',
      cat: 'awaiting',
    } as const;
    const queued = { ...row('q', 'idle'), rowStatus: 'queued' };
    const task = row('ordinary', 'completed', true);
    expect(miniTodos([unread, read, waiting, queued, task])).toEqual({
      running: [queued],
      unread: [unread],
      count: 2,
    });
    expect(miniTodos([read, waiting, task])).toEqual({ running: [], unread: [], count: 0 });
  });
});

describe('formatMiniUnreadSummary', () => {
  it('keeps joined emoji and counts full Unicode characters for the preview limit', () => {
    expect(formatMiniUnreadSummary('👩‍💻')).toBe('👩‍💻');
    expect(formatMiniUnreadSummary('🐈🐈🐈', 3)).toBe('🐈🐈🐈');
  });
  it('strips Markdown formatting, links, images, HTML and bare URLs into a clean summary', () => {
    const raw = [
      '### 修复结论',
      '- 已完成 **加速度触发** 与 `cat_mini` 滚动修复（[查看任务](cindy://session/abc?device=1)）',
      '> 详情见 https://example.com/pr/123 与 file:///C:/tmp/a.png',
      '![实机对比](cindy-media://blobs/12345.png)',
    ].join('\n');
    expect(formatMiniUnreadSummary(raw)).toBe(
      '修复结论 已完成 加速度触发 与 cat_mini 滚动修复（查看任务） 详情见 与',
    );
  });

  it('falls back cleanly for image-only, code-only, empty, and overly long replies', () => {
    expect(formatMiniUnreadSummary('![截图](cindy-media://blobs/abc.png)')).toBe('[图片]');
    expect(
      formatMiniUnreadSummary(
        '```ts\nconst longLine = "a".repeat(80);\nconsole.log(longLine);\n```',
      ),
    ).toBe('[代码]');
    expect(formatMiniUnreadSummary('  \u200B  \n  ')).toBe('');
    expect(formatMiniUnreadSummary(null)).toBe('');
    const longText = '这是一条非常长的伙伴回复内容，'.repeat(12);
    const trimmed = formatMiniUnreadSummary(longText, 30);
    expect(trimmed.length).toBeLessThanOrEqual(30);
    expect(trimmed.endsWith('…')).toBe(true);
  });
});

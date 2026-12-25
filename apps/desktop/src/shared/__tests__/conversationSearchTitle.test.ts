import { describe, expect, it } from 'vitest';

import { DEFAULT_DRAFT_SESSION_TITLE } from '@cindy/maker-shared/session-title';

import { conversationSearchTitle } from '../conversationSearch';

describe('conversationSearchTitle', () => {
  it('哨兵标题换成调用方给的本地化文案', () => {
    expect(conversationSearchTitle(DEFAULT_DRAFT_SESSION_TITLE, '未命名任务')).toBe('未命名任务');
  });

  it('普通标题原样返回(不受 label 影响)', () => {
    expect(conversationSearchTitle('修 Orca 心跳', '未命名任务')).toBe('修 Orca 心跳');
  });

  it('没传 label(旧 renderer 构建)时退回原始标题,不静默变成空串', () => {
    expect(conversationSearchTitle(DEFAULT_DRAFT_SESSION_TITLE)).toBe(DEFAULT_DRAFT_SESSION_TITLE);
    expect(conversationSearchTitle(DEFAULT_DRAFT_SESSION_TITLE, null)).toBe(DEFAULT_DRAFT_SESSION_TITLE);
  });

  it('投影结果与哨兵长度无关:高亮下标按返回串算,两端调同一函数即对齐', () => {
    const label = 'Untitled session';
    const projected = conversationSearchTitle(DEFAULT_DRAFT_SESSION_TITLE, label);
    expect(projected).toBe(label);
    expect(DEFAULT_DRAFT_SESSION_TITLE.length).not.toBe(projected.length);
  });
});

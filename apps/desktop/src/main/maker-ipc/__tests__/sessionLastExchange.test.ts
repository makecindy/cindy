import { describe, expect, it, vi } from 'vitest';

vi.mock('../../localDb/client/current.js', () => ({ getDbClient: () => { throw new Error('not used'); } }));

import { lastExchange } from '../sessionLastExchange.js';

describe('lastExchange', () => {
  it('keeps the latest user ask and the full latest non-empty assistant reply', () => {
    expect(lastExchange([
      { role: 'user', text: '先修登录' },
      { role: 'assistant', text: '好的' },
      { role: 'user', text: '<system-reminder>internal</system-reminder>再跑一遍测试' },
      { role: 'assistant', text: '跑完了。\n还有 2 个失败' },
      { role: 'user', text: '[UI_ACTION_TRIGGER]后台回报：正在修复失败项' },
      { role: 'assistant', text: '<system-reminder>only a hint</system-reminder>' },
    ])).toEqual({ lastUserAsk: '再跑一遍测试', lastAssistantLine: '跑完了。\n还有 2 个失败' });
    expect(lastExchange([])).toEqual({ lastUserAsk: null, lastAssistantLine: null });
    expect(lastExchange([{ role: 'user', text: '[UI_ACTION_TRIGGER]仅内部协调' }]))
      .toEqual({ lastUserAsk: null, lastAssistantLine: null });
  });
});

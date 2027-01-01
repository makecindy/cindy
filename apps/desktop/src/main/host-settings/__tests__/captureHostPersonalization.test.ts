import { afterEach, describe, expect, it, vi } from 'vitest';
import { captureHostPersonalization, composesSavedUserPrompt } from '../startup.js';

const personalization = vi.hoisted(() => ({
  readStartupPersonalization: vi.fn(),
  isManagedCloudInstance: vi.fn(() => false),
}));

vi.mock('../personalization.js', () => personalization);

import type { CreateSessionOptions } from '@cindy/maker-core';

type Start = Pick<CreateSessionOptions,
  'userPrompt' | 'hostStartupPreferences' | 'makerMemoryEnabled' | 'displayReasoning' | 'startupUserPromptRevision'>;

function start(overrides: Partial<Start> = {}): Start {
  return { makerMemoryEnabled: false, displayReasoning: 'hidden', ...overrides };
}

afterEach(() => vi.clearAllMocks());

describe('captureHostPersonalization', () => {
  it('读取权威快照并同时钉住内容与 revision', async () => {
    personalization.readStartupPersonalization.mockResolvedValue({ userPrompt: 'saved', revision: 'rev-3' });
    const opts = start();
    await captureHostPersonalization(opts);
    expect(opts.userPrompt).toBe('saved');
    expect(opts.startupUserPromptRevision).toBe('rev-3');
    expect(opts.hostStartupPreferences?.userPrompt).toBe('saved');
  });

  it('调用方组合了角色 briefing 时仍钉住权威 revision（Goal 恢复 Orca）', async () => {
    personalization.readStartupPersonalization.mockResolvedValue({ userPrompt: 'saved', revision: 'rev-3' });
    const opts = start({ userPrompt: 'saved\n\nROLE BRIEFING' });
    await captureHostPersonalization(opts);
    expect(opts.userPrompt).toBe('saved\n\nROLE BRIEFING');
    expect(opts.startupUserPromptRevision).toBe('rev-3');
  });

  it('调用方传入与已保存提示词无关的内容时不宣称 revision', async () => {
    personalization.readStartupPersonalization.mockResolvedValue({ userPrompt: 'saved', revision: 'rev-3' });
    const opts = start({ userPrompt: 'an explicit override' });
    await captureHostPersonalization(opts);
    expect(opts.userPrompt).toBe('an explicit override');
    expect(opts.startupUserPromptRevision).toBeUndefined();
  });

  it('调用方已显式给出 revision 时不覆盖', async () => {
    personalization.readStartupPersonalization.mockResolvedValue({ userPrompt: 'saved', revision: 'rev-3' });
    const opts = start({ userPrompt: 'older', startupUserPromptRevision: 'rev-1' });
    await captureHostPersonalization(opts);
    expect(opts.userPrompt).toBe('older');
    expect(opts.startupUserPromptRevision).toBe('rev-1');
  });
});

describe('composesSavedUserPrompt', () => {
  it('相等或以换行分隔的追加块视为包含已保存提示词', () => {
    expect(composesSavedUserPrompt('saved', 'saved')).toBe(true);
    expect(composesSavedUserPrompt('saved\n\nmore', 'saved')).toBe(true);
    expect(composesSavedUserPrompt('anything', '')).toBe(true);
  });

  it('前缀相同但非整段追加、或内容无关时不视为包含', () => {
    expect(composesSavedUserPrompt('saved-longer', 'saved')).toBe(false);
    expect(composesSavedUserPrompt('unrelated', 'saved')).toBe(false);
  });
});

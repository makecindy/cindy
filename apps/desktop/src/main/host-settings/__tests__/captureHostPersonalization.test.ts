import { afterEach, describe, expect, it, vi } from 'vitest';
import { captureHostPersonalization } from '../startup.js';

const personalization = vi.hoisted(() => ({
  readStartupPersonalization: vi.fn(),
  isManagedCloudInstance: vi.fn(() => false),
}));

vi.mock('../personalization.js', () => personalization);

import type { CreateSessionOptions } from '@cindy/maker-core';

type Start = Pick<CreateSessionOptions,
  'userPrompt' | 'hostStartupPreferences' | 'makerMemoryEnabled' | 'displayReasoning' | 'startupUserPromptRevision'>
  & { userPromptRevision?: string };

function start(overrides: Partial<Start> = {}): Start {
  return { makerMemoryEnabled: false, displayReasoning: 'off', ...overrides };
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

  it('调用方随文本传来匹配的 revision 时钉住该 revision', async () => {
    personalization.readStartupPersonalization.mockResolvedValue({ userPrompt: 'saved', revision: 'rev-3' });
    const opts = start({ userPrompt: 'saved', userPromptRevision: 'rev-3' });
    await captureHostPersonalization(opts);
    expect(opts.userPrompt).toBe('saved');
    expect(opts.startupUserPromptRevision).toBe('rev-3');
  });

  it('调用方传来的 revision 已过时时即使文本以新保存值开头也不钉（Codex P2）', async () => {
    personalization.readStartupPersonalization.mockResolvedValue({ userPrompt: 'saved', revision: 'rev-3' });
    const opts = start({ userPrompt: 'saved\n\nstale continuation', userPromptRevision: 'rev-2' });
    await captureHostPersonalization(opts);
    expect(opts.userPrompt).toBe('saved\n\nstale continuation');
    expect(opts.startupUserPromptRevision).toBeUndefined();
  });

  it('调用方未带 revision 且文本与保存值不相等时不靠前缀推断', async () => {
    personalization.readStartupPersonalization.mockResolvedValue({ userPrompt: 'saved', revision: 'rev-3' });
    const opts = start({ userPrompt: 'saved\n\nmore' });
    await captureHostPersonalization(opts);
    expect(opts.startupUserPromptRevision).toBeUndefined();
  });

  it('调用方传入与已保存提示词无关的内容时不宣称 revision', async () => {
    personalization.readStartupPersonalization.mockResolvedValue({ userPrompt: 'saved', revision: 'rev-3' });
    const opts = start({ userPrompt: 'an explicit override' });
    await captureHostPersonalization(opts);
    expect(opts.userPrompt).toBe('an explicit override');
    expect(opts.startupUserPromptRevision).toBeUndefined();
  });

  it('权威快照尚未就绪时不钉 revision', async () => {
    personalization.readStartupPersonalization.mockResolvedValue({ userPrompt: '', revision: null });
    const opts = start({ userPrompt: '', userPromptRevision: 'rev-3' });
    await captureHostPersonalization(opts);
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

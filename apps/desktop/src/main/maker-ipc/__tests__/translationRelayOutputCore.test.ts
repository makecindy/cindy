import { describe, expect, it, vi } from 'vitest';
import type { TranslationRelayUpdatePayload } from '../../../shared/translationRelaySettings';
import {
  createTranslationRelayOutputOrchestrator,
  createTranslationRelayTurnRegistry,
} from '../translationRelayOutputCore';

describe('translationRelayOutputCore', () => {
  it('broadcasts pending, persists translated reply, broadcasts done, and refreshes preview', async () => {
    const registry = createTranslationRelayTurnRegistry();
    registry.markTurn('s1', { targetLocale: 'zh-CN', modelRef: '' });

    const broadcasts: TranslationRelayUpdatePayload[] = [];
    const persistAssistantTranslation = vi.fn(async () => undefined);
    const refreshSessionListPreview = vi.fn(async () => undefined);

    const orchestrator = createTranslationRelayOutputOrchestrator({
      turnRegistry: registry,
      readSettings: () => ({ enabled: false, targetLanguage: 'auto', model: '' }),
      getUiLocale: () => 'en',
      translateAssistantOutput: vi.fn(async () => ({
        status: 'translated' as const,
        text: '已完成重构。',
        model: 'deepseek/deepseek-v4-flash',
      })),
      persistAssistantTranslation,
      broadcastUpdate: (payload) => broadcasts.push(payload),
      refreshSessionListPreview,
    });

    await orchestrator.translateCompletedAssistantReply('s1', 'a1', 'Refactoring is complete.');

    expect(broadcasts).toHaveLength(2);
    expect(broadcasts[0]).toMatchObject({
      sessionId: 's1',
      clientId: 'a1',
      role: 'assistant',
      status: 'pending',
    });
    expect(broadcasts[1]).toEqual({
      sessionId: 's1',
      clientId: 'a1',
      role: 'assistant',
      status: 'done',
      content: '已完成重构。',
      translationRelay: {
        direction: 'from-english',
        status: 'done',
        targetLanguage: 'zh-CN',
        originalText: 'Refactoring is complete.',
        translatedText: '已完成重构。',
        model: 'deepseek/deepseek-v4-flash',
      },
    });
    expect(persistAssistantTranslation).toHaveBeenCalledWith('s1', 'a1', {
      content: '已完成重构。',
      translationRelay: broadcasts[1].translationRelay,
    });
    expect(refreshSessionListPreview).toHaveBeenCalledWith('s1');
    expect(registry.peekTurn('s1')).toBeNull();
  });

  it('reads persisted message content when done event has no inline result text', async () => {
    const registry = createTranslationRelayTurnRegistry();
    const readMessageContent = vi.fn(async () => 'Updated both files.');
    const persistAssistantTranslation = vi.fn(async () => undefined);

    const orchestrator = createTranslationRelayOutputOrchestrator({
      turnRegistry: registry,
      readSettings: () => ({ enabled: true, targetLanguage: 'auto', model: '' }),
      getUiLocale: () => 'zh-CN',
      readMessageContent,
      translateAssistantOutput: vi.fn(async ({ text }) => ({
        status: 'translated' as const,
        text: `译文:${text}`,
      })),
      persistAssistantTranslation,
      broadcastUpdate: vi.fn(),
    });

    await orchestrator.translateCompletedAssistantReply('s2', 'a2', '');

    expect(readMessageContent).toHaveBeenCalledWith('s2', 'a2');
    expect(persistAssistantTranslation).toHaveBeenCalledWith('s2', 'a2', expect.objectContaining({
      content: '译文:Updated both files.',
    }));
  });

  it('preserves original content and broadcasts failed state when translation fails', async () => {
    const registry = createTranslationRelayTurnRegistry();
    registry.markTurn('s3', { targetLocale: 'zh-CN', modelRef: '' });

    const broadcasts: TranslationRelayUpdatePayload[] = [];
    const persistAssistantTranslation = vi.fn(async () => undefined);

    const orchestrator = createTranslationRelayOutputOrchestrator({
      turnRegistry: registry,
      readSettings: () => ({ enabled: true, targetLanguage: 'zh-CN', model: '' }),
      getUiLocale: () => 'zh-CN',
      translateAssistantOutput: vi.fn(async () => ({
        status: 'failed' as const,
        text: 'Original English text.',
        errorReason: 'timeout',
      })),
      persistAssistantTranslation,
      broadcastUpdate: (payload) => broadcasts.push(payload),
    });

    await orchestrator.translateCompletedAssistantReply('s3', 'a3', 'Original English text.');

    expect(persistAssistantTranslation).toHaveBeenCalledWith('s3', 'a3', {
      translationRelay: {
        direction: 'from-english',
        status: 'failed',
        targetLanguage: 'zh-CN',
        originalText: 'Original English text.',
        errorReason: 'timeout',
      },
    });
    expect(broadcasts.at(-1)?.status).toBe('failed');
    expect(broadcasts.at(-1)?.content).toBeUndefined();
  });

  it('skips translation when disabled and no active turn state exists', async () => {
    const translateAssistantOutput = vi.fn();
    const orchestrator = createTranslationRelayOutputOrchestrator({
      turnRegistry: createTranslationRelayTurnRegistry(),
      readSettings: () => ({ enabled: false, targetLanguage: 'zh-CN', model: '' }),
      getUiLocale: () => 'zh-CN',
      translateAssistantOutput,
      persistAssistantTranslation: vi.fn(),
      broadcastUpdate: vi.fn(),
    });

    await orchestrator.translateCompletedAssistantReply('s4', 'a4', 'Hello world');
    expect(translateAssistantOutput).not.toHaveBeenCalled();
  });

  it('drops stale translation result when owner scope changes mid-flight', async () => {
    let current = true;
    const persistAssistantTranslation = vi.fn(async () => undefined);
    const broadcasts: TranslationRelayUpdatePayload[] = [];

    const orchestrator = createTranslationRelayOutputOrchestrator({
      turnRegistry: createTranslationRelayTurnRegistry(),
      readSettings: () => ({ enabled: true, targetLanguage: 'zh-CN', model: '' }),
      getUiLocale: () => 'zh-CN',
      translateAssistantOutput: vi.fn(async () => {
        current = false;
        return { status: 'translated' as const, text: '不应写入' };
      }),
      persistAssistantTranslation,
      broadcastUpdate: (payload) => broadcasts.push(payload),
      isCurrent: () => current,
    });

    await orchestrator.translateCompletedAssistantReply('s5', 'a5', 'Stale reply');
    expect(persistAssistantTranslation).not.toHaveBeenCalled();
    expect(broadcasts).toHaveLength(1);
    expect(broadcasts[0].status).toBe('pending');
  });

  it('suppresses done broadcast and preview refresh when persist guard rejects a deleted message', async () => {
    const broadcasts: TranslationRelayUpdatePayload[] = [];
    const refreshSessionListPreview = vi.fn(async () => undefined);
    const orchestrator = createTranslationRelayOutputOrchestrator({
      turnRegistry: createTranslationRelayTurnRegistry(),
      readSettings: () => ({ enabled: true, targetLanguage: 'zh-CN', model: '' }),
      getUiLocale: () => 'zh-CN',
      translateAssistantOutput: vi.fn(async () => ({
        status: 'translated' as const,
        text: '不应复活已删除消息',
      })),
      persistAssistantTranslation: vi.fn(async () => false),
      broadcastUpdate: (payload) => broadcasts.push(payload),
      refreshSessionListPreview,
    });

    await orchestrator.translateCompletedAssistantReply('s6', 'a6', 'Deleted mid-flight');
    expect(broadcasts).toHaveLength(1);
    expect(broadcasts[0].status).toBe('pending');
    expect(refreshSessionListPreview).not.toHaveBeenCalled();
  });

  it('reads post-hook persisted content when preferPersistedContent is enabled and skips if deleted', async () => {
    const readMessageContent = vi.fn<() => Promise<string | null>>(async () => 'Rewritten by plugin.');
    const translateAssistantOutput = vi.fn(async ({ text }: { text: string }) => ({
      status: 'translated' as const,
      text: `译:${text}`,
    }));
    const persistAssistantTranslation = vi.fn(async () => true);

    const orchestrator = createTranslationRelayOutputOrchestrator({
      turnRegistry: createTranslationRelayTurnRegistry(),
      readSettings: () => ({ enabled: true, targetLanguage: 'zh-CN', model: '' }),
      getUiLocale: () => 'zh-CN',
      readMessageContent,
      translateAssistantOutput,
      persistAssistantTranslation,
      broadcastUpdate: vi.fn(),
    });

    await orchestrator.translateCompletedAssistantReply('s7', 'a7', 'Original before hook.', {
      preferPersistedContent: true,
    });
    expect(translateAssistantOutput).toHaveBeenCalledWith(expect.objectContaining({
      text: 'Rewritten by plugin.',
    }));

    readMessageContent.mockResolvedValueOnce(null);
    translateAssistantOutput.mockClear();
    await orchestrator.translateCompletedAssistantReply('s7', 'a8', 'Deleted before translation.', {
      preferPersistedContent: true,
    });
    expect(translateAssistantOutput).not.toHaveBeenCalled();
  });

  it('snapshots relay state synchronously before awaiting waitFor when a later turn mutates the registry', async () => {
    const registry = createTranslationRelayTurnRegistry();
    registry.markTurn('s8', { targetLocale: 'ja', modelRef: 'pin-turn-1' });
    let releaseHook!: () => void;
    const waitFor = new Promise<void>((resolve) => {
      releaseHook = resolve;
    });
    const translateAssistantOutput = vi.fn(async () => ({
      status: 'translated' as const,
      text: '翻訳済み',
    }));

    const orchestrator = createTranslationRelayOutputOrchestrator({
      turnRegistry: registry,
      readSettings: () => ({ enabled: false, targetLanguage: 'zh-CN', model: '' }),
      getUiLocale: () => 'zh-CN',
      readMessageContent: vi.fn(async () => 'Post-hook English reply.'),
      translateAssistantOutput,
      persistAssistantTranslation: vi.fn(async () => true),
      broadcastUpdate: vi.fn(),
    });

    const pending = orchestrator.translateCompletedAssistantReply('s8', 'a9', 'Pre-hook reply.', {
      preferPersistedContent: true,
      waitFor,
    });
    registry.clearTurn('s8');
    releaseHook();
    await pending;

    expect(translateAssistantOutput).toHaveBeenCalledWith(expect.objectContaining({
      targetLocale: 'ja',
      modelRef: 'pin-turn-1',
      text: 'Post-hook English reply.',
    }));
  });

  it('forwards assertCommit and suppresses error broadcast when per-call isCurrent flips false on hold', async () => {
    let admitted = true;
    const broadcasts: TranslationRelayUpdatePayload[] = [];
    const persistAssistantTranslation = vi.fn(
      async (_sid: string, _cid: string, _update: unknown, assertCommit?: () => void) => {
        admitted = false;
        assertCommit?.();
        return true;
      },
    );

    const orchestrator = createTranslationRelayOutputOrchestrator({
      turnRegistry: createTranslationRelayTurnRegistry(),
      readSettings: () => ({ enabled: true, targetLanguage: 'zh-CN', model: '' }),
      getUiLocale: () => 'zh-CN',
      translateAssistantOutput: vi.fn(async () => ({
        status: 'translated' as const,
        text: '被接管后不应写入',
      })),
      persistAssistantTranslation,
      broadcastUpdate: (payload) => broadcasts.push(payload),
    });

    await orchestrator.translateCompletedAssistantReply('s9', 'a10', 'Completed English reply.', {
      isCurrent: () => admitted,
      assertCommit: () => {
        if (!admitted) throw new Error('Host profile ownership changed');
      },
    });

    expect(persistAssistantTranslation).toHaveBeenCalledTimes(1);
    expect(broadcasts).toHaveLength(1);
    expect(broadcasts[0].status).toBe('pending');
  });
});

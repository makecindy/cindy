import {
  resolveTranslationRelayTargetLocale,
  type MessageTranslationRelayMeta,
  type TranslationRelaySettings,
  type TranslationRelayTargetLocale,
  type TranslationRelayUpdatePayload,
} from '../../shared/translationRelaySettings.js';
import type { SupportedLocale } from '../../shared/locale.js';
import {
  shouldTranslateAssistantTextFromEnglish,
  type TranslateAssistantOutputParams,
  type TranslationRelayResult,
} from '../utility-model/translationRelayCore.js';

export interface ActiveTranslationRelayTurn {
  targetLocale: TranslationRelayTargetLocale;
  modelRef: string;
}

export function createTranslationRelayTurnRegistry() {
  const activeBySession = new Map<string, ActiveTranslationRelayTurn>();
  return {
    markTurn(sessionId: string, state: ActiveTranslationRelayTurn): void {
      activeBySession.set(sessionId, state);
    },
    consumeTurn(sessionId: string): ActiveTranslationRelayTurn | null {
      const state = activeBySession.get(sessionId) ?? null;
      activeBySession.delete(sessionId);
      return state;
    },
    peekTurn(sessionId: string): ActiveTranslationRelayTurn | null {
      return activeBySession.get(sessionId) ?? null;
    },
    clearTurn(sessionId: string): void {
      activeBySession.delete(sessionId);
    },
    clearAll(): void {
      activeBySession.clear();
    },
  };
}

export type TranslationRelayTurnRegistry = ReturnType<typeof createTranslationRelayTurnRegistry>;

export interface TranslationRelayOutputOrchestratorDeps {
  turnRegistry: Pick<TranslationRelayTurnRegistry, 'consumeTurn'>;
  readSettings(): TranslationRelaySettings;
  getUiLocale(): SupportedLocale | string | null;
  translateAssistantOutput(params: TranslateAssistantOutputParams): Promise<TranslationRelayResult>;
  readMessageContent?(sessionId: string, clientId: string): Promise<string | null>;
  persistAssistantTranslation(
    sessionId: string,
    clientId: string,
    update: { content?: string; translationRelay: MessageTranslationRelayMeta },
    assertCommit?: () => void,
  ): Promise<boolean | void>;
  broadcastUpdate(payload: TranslationRelayUpdatePayload): void;
  refreshSessionListPreview?(sessionId: string): Promise<void>;
  isCurrent?(): boolean;
  log?: {
    warn(message: string, meta?: Record<string, unknown>): void;
  };
}

export function createTranslationRelayOutputOrchestrator(
  deps: TranslationRelayOutputOrchestratorDeps,
) {
  const inflightByKey = new Set<string>();

  async function translateCompletedAssistantReply(
    sessionId: string,
    clientId: string,
    initialReplyText: string,
    options?: {
      preferPersistedContent?: boolean;
      waitFor?: Promise<unknown>;
      isCurrent?: () => boolean;
      assertCommit?: () => void;
    },
  ): Promise<void> {
    const stillCurrent = () =>
      (!deps.isCurrent || deps.isCurrent()) && (!options?.isCurrent || options.isCurrent());
    if (!sessionId || !clientId) return;
    if (!stillCurrent()) return;

    const turnState = deps.turnRegistry.consumeTurn(sessionId);
    let targetLocale: TranslationRelayTargetLocale | null = turnState?.targetLocale ?? null;
    let modelRef = turnState?.modelRef ?? '';

    if (!targetLocale) {
      const settings = deps.readSettings();
      if (!settings.enabled) return;
      targetLocale = resolveTranslationRelayTargetLocale(
        settings.targetLanguage,
        deps.getUiLocale(),
      );
      modelRef = settings.model;
    }

    if (!targetLocale) return;
    if (options?.waitFor) {
      await options.waitFor.catch(() => undefined);
    }
    if (!stillCurrent()) return;
    let replyText = '';
    if (options?.preferPersistedContent && deps.readMessageContent) {
      const persisted = await deps.readMessageContent(sessionId, clientId);
      if (persisted === null) return;
      replyText = persisted;
    } else if (initialReplyText.trim()) {
      replyText = initialReplyText;
    } else if (deps.readMessageContent) {
      replyText = (await deps.readMessageContent(sessionId, clientId)) ?? '';
    }
    if (!replyText.trim()) return;
    if (!stillCurrent()) return;
    if (!shouldTranslateAssistantTextFromEnglish(replyText, targetLocale)) return;

    const dedupeKey = `${sessionId}\u0000${clientId}`;
    if (inflightByKey.has(dedupeKey)) return;
    inflightByKey.add(dedupeKey);

    const pendingMeta: MessageTranslationRelayMeta = {
      direction: 'from-english',
      status: 'pending',
      targetLanguage: targetLocale,
      originalText: replyText,
    };

    try {
      deps.broadcastUpdate({
        sessionId,
        clientId,
        role: 'assistant',
        status: 'pending',
        translationRelay: pendingMeta,
      });

      const result = await deps.translateAssistantOutput({
        sessionId,
        text: replyText,
        targetLocale,
        modelRef,
      });

      if (!stillCurrent()) return;

      if (result.status === 'skipped') {
        return;
      }

      if (result.status === 'translated') {
        const doneMeta: MessageTranslationRelayMeta = {
          direction: 'from-english',
          status: 'done',
          targetLanguage: targetLocale,
          originalText: replyText,
          translatedText: result.text,
          ...(result.model ? { model: result.model } : {}),
        };
        const update = {
          content: result.text,
          translationRelay: doneMeta,
        };
        const persisted = options?.assertCommit
          ? await deps.persistAssistantTranslation(sessionId, clientId, update, options.assertCommit)
          : await deps.persistAssistantTranslation(sessionId, clientId, update);
        if (persisted === false) return;
        if (!stillCurrent()) return;
        deps.broadcastUpdate({
          sessionId,
          clientId,
          role: 'assistant',
          status: 'done',
          content: result.text,
          translationRelay: doneMeta,
        });
        await deps.refreshSessionListPreview?.(sessionId).catch(() => undefined);
        return;
      }

      const failedMeta: MessageTranslationRelayMeta = {
        direction: 'from-english',
        status: 'failed',
        targetLanguage: targetLocale,
        originalText: replyText,
        ...(result.model ? { model: result.model } : {}),
        ...(result.errorReason ? { errorReason: result.errorReason } : {}),
      };
      const failedUpdate = {
        translationRelay: failedMeta,
      };
      const persisted = options?.assertCommit
        ? await deps.persistAssistantTranslation(sessionId, clientId, failedUpdate, options.assertCommit)
        : await deps.persistAssistantTranslation(sessionId, clientId, failedUpdate);
      if (persisted === false) return;
      if (!stillCurrent()) return;
      deps.broadcastUpdate({
        sessionId,
        clientId,
        role: 'assistant',
        status: 'failed',
        translationRelay: failedMeta,
      });
    } catch (error) {
      if (!stillCurrent()) return;
      deps.log?.warn('translation relay output orchestration failed (fail-open)', {
        sessionId,
        clientId,
        error: error instanceof Error ? error.message : String(error),
      });
      const failedMeta: MessageTranslationRelayMeta = {
        direction: 'from-english',
        status: 'failed',
        targetLanguage: targetLocale,
        originalText: replyText,
        errorReason: 'unexpected_error',
      };
      deps.broadcastUpdate({
        sessionId,
        clientId,
        role: 'assistant',
        status: 'failed',
        translationRelay: failedMeta,
      });
    } finally {
      inflightByKey.delete(dedupeKey);
    }
  }

  return {
    translateCompletedAssistantReply,
  };
}

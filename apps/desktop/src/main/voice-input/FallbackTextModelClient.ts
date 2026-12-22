import type { TextModelClient } from '@cindy/voice-input-core';

import { createLogger } from '../logger.js';
import { describeErrorWithCause, isRefinerModelOutputError } from './refinerErrorKind.js';
import {
  markVoiceInputProviderFailure,
  markVoiceInputProviderSuccess,
  orderVoiceInputProvidersByHealth,
} from './VoiceInputProviderHealth.js';
import type { VoiceInputRefinerProviderKind } from '../../shared/voiceInputRefinerProfiles.js';

const log = createLogger('voice-input:refine-fallback');

const MAX_REFINE_FALLBACK_ATTEMPTS = 2;

export type FallbackTextModelAttempt = {
  profileId: VoiceInputRefinerProviderKind;
  model: string;
  client: TextModelClient;
  promptCacheScope?: string;
};

export class FallbackTextModelClient implements TextModelClient {
  private readonly attempts: FallbackTextModelAttempt[];

  constructor(attempts: FallbackTextModelAttempt[]) {
    if (attempts.length === 0) {
      throw new Error('FallbackTextModelClient requires at least one refiner attempt.');
    }
    this.attempts = attempts;
  }

  async requestJson<T>(input: {
    model: string;
    system: string;
    user: unknown;
    schemaName: string;
    promptCacheScope?: string;
    onTextSnapshot?: (text: string) => void;
  }): Promise<T> {
    const orderedIds = orderVoiceInputProvidersByHealth(
      'refiner',
      this.attempts.map((attempt) => attempt.profileId),
    );
    const ordered = orderedIds
      .map((profileId) => this.attempts.find((attempt) => attempt.profileId === profileId)!)
      .slice(0, MAX_REFINE_FALLBACK_ATTEMPTS);
    log.debug('refine fallback effective attempts', {
      attempts: ordered.map((attempt) => ({
        profileId: attempt.profileId,
        model: attempt.model,
      })),
      configuredAttempts: this.attempts.map((attempt) => attempt.profileId),
      maxAttempts: MAX_REFINE_FALLBACK_ATTEMPTS,
    });

    let lastError: unknown = null;
    for (const [index, attempt] of ordered.entries()) {
      let partialEmitted = false;
      try {
        const result = await attempt.client.requestJson<T>({
          ...input,
          model: attempt.model,
          promptCacheScope: attempt.promptCacheScope ?? input.promptCacheScope,
          onTextSnapshot: input.onTextSnapshot
            ? (text) => {
              partialEmitted = true;
              input.onTextSnapshot?.(text);
            }
            : undefined,
        });
        markVoiceInputProviderSuccess('refiner', attempt.profileId);
        if (index > 0) {
          log.info('refine fallback succeeded', {
            profileId: attempt.profileId,
            model: attempt.model,
            attempt: index + 1,
            skipped: ordered.slice(0, index).map((skipped) => skipped.profileId),
          });
        }
        return result;
      } catch (error) {
        lastError = error;
        const message = describeErrorWithCause(error);
        const modelOutputError = isRefinerModelOutputError(error);
        if (!modelOutputError) {
          markVoiceInputProviderFailure('refiner', attempt.profileId, message);
        }
        if (partialEmitted) {
          log.warn('refine failed after partial output, not falling back', {
            profileId: attempt.profileId,
            model: attempt.model,
            errorKind: modelOutputError ? 'model-output' : 'transport',
            error: message,
          });
          throw error;
        }
        log.warn('refine attempt failed, trying next model', {
          profileId: attempt.profileId,
          model: attempt.model,
          attempt: index + 1,
          totalAttempts: ordered.length,
          errorKind: modelOutputError ? 'model-output' : 'transport',
          error: message,
        });
      }
    }
    throw lastError instanceof Error
      ? lastError
      : new Error('All voice input refiner providers failed.');
  }
}

import type { AsrProvider } from '@cindy/voice-input-core';

import type {
  VoiceInputConnectionTestFailureReason,
  VoiceInputConnectionTestResult,
} from '../../shared/voiceInputConnectionTest.js';
import type { VoiceInputProviderKind } from '../../shared/voiceInputAsrProfiles.js';

export type VoiceInputConnectionTestOptions = {
  provider: VoiceInputProviderKind;
  providerModel: string;
  configurationKey?: string;
  apiKey?: string | null;
  createProvider: () => Promise<AsrProvider>;
  probe?: (provider: AsrProvider) => Promise<void>;
  onError?: (error: unknown) => void;
};

let activeConnectionTest: {
  key: string;
  apiKey: string | null | undefined;
  promise: Promise<VoiceInputConnectionTestResult>;
} | null = null;

export function runSerializedVoiceInputConnectionTest(
  options: VoiceInputConnectionTestOptions,
): Promise<VoiceInputConnectionTestResult> {
  const key = options.configurationKey ?? `${options.provider}:${options.providerModel}`;
  if (activeConnectionTest) {
    if (activeConnectionTest.key === key && activeConnectionTest.apiKey === options.apiKey) {
      return activeConnectionTest.promise;
    }
    return Promise.resolve({
      ok: false,
      provider: options.provider,
      providerModel: options.providerModel,
      reason: 'service-error',
    });
  }
  const current = runVoiceInputConnectionTest(options).finally(() => {
    if (activeConnectionTest?.promise === current) activeConnectionTest = null;
  });
  activeConnectionTest = { key, apiKey: options.apiKey, promise: current };
  return current;
}

export function classifyVoiceInputConnectionTestError(
  error: unknown,
): VoiceInputConnectionTestFailureReason {
  const status = readHttpStatus(error);
  if (status === 401 || status === 403) return 'authentication-failed';
  if (status === 404 || status === 405 || status === 501) return 'route-unavailable';

  const name = error instanceof Error ? error.name.toLowerCase() : '';
  if (name === 'aborterror' || name === 'timeouterror') return 'timeout';

  const message = error instanceof Error ? error.message : String(error);
  const causeText = readErrorCauseText(error);
  const normalized = `${message} ${causeText}`.toLowerCase();

  if (
    /\b(?:401|403)\b/.test(normalized)
    || normalized.includes('unauthorized')
    || normalized.includes('forbidden')
    || normalized.includes('authentication failed')
    || normalized.includes('invalid api key')
    || normalized.includes('invalid token')
  ) {
    return 'authentication-failed';
  }
  if (
    normalized.includes('api key is required')
    || normalized.includes('missing api key')
    || normalized.includes('missing credential')
    || normalized.includes('sign-in is required')
    || normalized.includes('login is required')
    || normalized.includes('configure the realtime asr websocket url')
    || normalized.includes('select a local sherpa-onnx asr model folder')
  ) {
    return 'credentials-missing';
  }
  if (
    /\b(?:404|405|501)\b/.test(normalized)
    || normalized.includes('route not found')
    || normalized.includes('unknown route')
    || normalized.includes('unsupported route')
  ) {
    return 'route-unavailable';
  }
  if (normalized.includes('timed out') || normalized.includes('timeout')) {
    return 'timeout';
  }
  if (
    normalized.includes('econnrefused')
    || normalized.includes('econnreset')
    || normalized.includes('enotfound')
    || normalized.includes('eai_again')
    || normalized.includes('socket hang up')
    || normalized.includes('fetch failed')
    || normalized.includes('network')
    || normalized.includes('certificate')
    || normalized.includes('tls')
  ) {
    return 'network';
  }
  return 'service-error';
}

function readHttpStatus(error: unknown): number | null {
  if (!error || typeof error !== 'object') return null;
  const status = (error as { status?: unknown }).status;
  return typeof status === 'number' && Number.isInteger(status) ? status : null;
}

function readErrorCauseText(error: unknown): string {
  if (!(error instanceof Error) || !error.cause) return '';
  if (error.cause instanceof Error) {
    const code = (error.cause as { code?: unknown }).code;
    return `${error.cause.message} ${typeof code === 'string' ? code : ''}`;
  }
  if (typeof error.cause === 'object') {
    const code = (error.cause as { code?: unknown }).code;
    return typeof code === 'string' ? code : '';
  }
  return String(error.cause);
}

export async function runVoiceInputConnectionTest(
  options: VoiceInputConnectionTestOptions,
): Promise<VoiceInputConnectionTestResult> {
  let provider: AsrProvider | undefined;
  try {
    provider = await options.createProvider();
    await provider.start();
    if (options.probe) {
      await options.probe(provider);
    }
    return {
      ok: true,
      provider: options.provider,
      providerModel: options.providerModel,
    };
  } catch (error) {
    options.onError?.(error);
    return {
      ok: false,
      provider: options.provider,
      providerModel: options.providerModel,
      reason: classifyVoiceInputConnectionTestError(error),
    };
  } finally {
    try {
      await provider?.stop();
    } catch {
    }
    try {
      await provider?.dispose?.();
    } catch {
    }
  }
}

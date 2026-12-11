import { UnsupportedResponsesFeatureError } from './types.js';

export function isUnsupportedResponsesFeatureError(
  error: unknown,
): error is UnsupportedResponsesFeatureError {
  if (error instanceof UnsupportedResponsesFeatureError) return true;
  return error instanceof Error && error.name === 'UnsupportedResponsesFeatureError';
}

export function unsupportedFeatureOf(error: UnsupportedResponsesFeatureError): string | undefined {
  const feature = (error as { feature?: unknown }).feature;
  return typeof feature === 'string' && feature ? feature : undefined;
}

export function unsupportedFeatureErrorBody(error: UnsupportedResponsesFeatureError): Record<string, unknown> {
  return {
    error: {
      type: 'invalid_request_error',
      code: 'unsupported_feature',
      message: error.message,
    },
  };
}

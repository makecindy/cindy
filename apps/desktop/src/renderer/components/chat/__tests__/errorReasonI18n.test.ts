import { describe, expect, it } from 'vitest';

import { errorReasonI18nKey } from '../errorReasonI18n';

describe('errorReasonI18nKey — provider client admission rejection', () => {
  it('explains the upstream official-client rejection instead of falling back to replyFailed', () => {
    const message =
      'unexpected status 422 Unprocessable Entity: litellm.BadRequestError: OpenAIException - {"error":{"message":"litellm.BadRequestError: NovaException - {\\"error\\":{\\"message\\":\\"This account only allows Codex official clients\\",\\"type\\":\\"invalid_request_error\\",\\"param\\":null,\\"code\\":\\"provider_invalid_request\\"}}","type":null,"param":null,"code":"422"}}';
    expect(errorReasonI18nKey(undefined, message)).toBe('chat.errorBanner.providerClientAdmissionRejected');
  });

  it('leaves other upstream failures on the existing path', () => {
    expect(errorReasonI18nKey(undefined, 'unexpected status 500 Internal Server Error')).toBeUndefined();
    expect(errorReasonI18nKey(undefined, 'stream disconnected before completion')).toBeUndefined();
  });
});

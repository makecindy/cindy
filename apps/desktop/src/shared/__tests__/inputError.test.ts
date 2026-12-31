import { describe, expect, it } from 'vitest';

import { isInvalidEncryptedContentError as isRendererInvalidEncryptedContentError } from '../../renderer/utils/encryptedContentError';
import {
  ACP_TOOL_FREE_TURN_UNSUPPORTED_MESSAGE,
  MODEL_IMAGE_INPUT_UNSUPPORTED_CODE,
  MODEL_IMAGE_INPUT_UNSUPPORTED_MARKER,
  PI_IMAGE_CAPABILITY_REFRESH_FAILED_MARKER,
  PI_IMAGE_INPUT_UNSUPPORTED_MARKER,
  createModelImageInputUnsupportedError,
  isAcpToolFreeTurnUnsupportedError,
  isImageInputUnsupportedError,
  isInvalidEncryptedContentError,
  isModelImageInputUnsupportedError,
  isPiImageCapabilityRefreshFailedError,
  isPiImageInputUnsupportedError,
  isClaudeInvalidImageError,
} from '../inputError';

describe('isAcpToolFreeTurnUnsupportedError', () => {
  it('recognizes the tool-free refusal across error, string and structured values', () => {
    expect(isAcpToolFreeTurnUnsupportedError(new Error(ACP_TOOL_FREE_TURN_UNSUPPORTED_MESSAGE))).toBe(true);
    expect(isAcpToolFreeTurnUnsupportedError(`SEND_FAILED: ${ACP_TOOL_FREE_TURN_UNSUPPORTED_MESSAGE}`)).toBe(true);
    expect(isAcpToolFreeTurnUnsupportedError({ message: ACP_TOOL_FREE_TURN_UNSUPPORTED_MESSAGE })).toBe(true);
    expect(isAcpToolFreeTurnUnsupportedError({ sdkError: ACP_TOOL_FREE_TURN_UNSUPPORTED_MESSAGE })).toBe(true);
    expect(isAcpToolFreeTurnUnsupportedError('SEND_FAILED: session not found')).toBe(false);
    expect(isAcpToolFreeTurnUnsupportedError(undefined)).toBe(false);
  });
});

describe('isInvalidEncryptedContentError', () => {
  it('recognizes hydration failures from provider error text', () => {
    const itemError = 'The encrypted content for item amsg_01a2c5af-b534-75b0-92cd-f0c127908dad could not be verified.';
    expect(isInvalidEncryptedContentError({ code: 'invalid_encrypted_content' })).toBe(true);
    expect(isInvalidEncryptedContentError('code=invalid_encrypted_content')).toBe(true);
    expect(isInvalidEncryptedContentError('Encrypted content could not be decrypted or parsed.')).toBe(true);
    expect(isInvalidEncryptedContentError(itemError)).toBe(true);
    expect(isRendererInvalidEncryptedContentError(itemError)).toBe(true);
    expect(isInvalidEncryptedContentError('temporary upstream failure')).toBe(false);
    expect(isRendererInvalidEncryptedContentError('temporary upstream failure')).toBe(false);
  });
});

describe('isClaudeInvalidImageError', () => {
  const message = 'The image data you provided does not represent a valid image. Please check your input and try again.';
  it('requires a concrete invalid-image rejection and HTTP 400', () => {
    expect(isClaudeInvalidImageError({ message: `API Error: 400 ${message}` })).toBe(true);
    expect(isClaudeInvalidImageError({ sdkError: message, errorStatus: 400 })).toBe(true);
    for (const data of [null, { message }, { message: `quoted API Error: 400 ${message}` },
      { message: `API Error: 500 ${message}` }, { message: 'API Error: 400 temporary failure' }]) {
      expect(isClaudeInvalidImageError(data)).toBe(false);
    }
  });
});

describe('isPiImageInputUnsupportedError', () => {
  it('recognizes both the structured code and the wire-safe marker', () => {
    expect(
      isPiImageInputUnsupportedError(
        Object.assign(new Error('disabled'), { code: 'PI_IMAGE_INPUT_UNSUPPORTED' }),
      ),
    ).toBe(true);
    expect(isPiImageInputUnsupportedError(`${PI_IMAGE_INPUT_UNSUPPORTED_MARKER} disabled`)).toBe(
      true,
    );
  });

  it('does not classify unrelated image errors', () => {
    expect(isPiImageInputUnsupportedError('image omitted: model does not support images')).toBe(
      false,
    );
  });
});

describe('isPiImageCapabilityRefreshFailedError', () => {
  it('recognizes both the structured code and the wire-safe marker', () => {
    expect(
      isPiImageCapabilityRefreshFailedError(
        Object.assign(new Error('pending'), { code: 'PI_IMAGE_CAPABILITY_REFRESH_FAILED' }),
      ),
    ).toBe(true);
    expect(
      isPiImageCapabilityRefreshFailedError(`${PI_IMAGE_CAPABILITY_REFRESH_FAILED_MARKER} pending`),
    ).toBe(true);
  });

  it('does not confuse the retryable refresh failure with the unsupported verdict', () => {
    expect(
      isPiImageCapabilityRefreshFailedError(`${PI_IMAGE_INPUT_UNSUPPORTED_MARKER} disabled`),
    ).toBe(false);
    expect(
      isPiImageInputUnsupportedError(`${PI_IMAGE_CAPABILITY_REFRESH_FAILED_MARKER} pending`),
    ).toBe(false);
  });
});

describe('isModelImageInputUnsupportedError and isImageInputUnsupportedError', () => {
  it('recognizes model image-input rejections without conflating them with Pi-only errors', () => {
    const err = createModelImageInputUnsupportedError();
    expect(err.code).toBe(MODEL_IMAGE_INPUT_UNSUPPORTED_CODE);
    expect(err.message).toContain(MODEL_IMAGE_INPUT_UNSUPPORTED_MARKER);
    expect(isModelImageInputUnsupportedError(err)).toBe(true);
    expect(isModelImageInputUnsupportedError(`${MODEL_IMAGE_INPUT_UNSUPPORTED_MARKER} blocked`)).toBe(true);
    expect(isPiImageInputUnsupportedError(err)).toBe(false);
    expect(isImageInputUnsupportedError(err)).toBe(true);
    expect(isImageInputUnsupportedError(`${PI_IMAGE_INPUT_UNSUPPORTED_MARKER} blocked`)).toBe(true);
    expect(isImageInputUnsupportedError('image omitted: model does not support images')).toBe(false);
  });
});

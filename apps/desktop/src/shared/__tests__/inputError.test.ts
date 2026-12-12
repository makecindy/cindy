import { describe, expect, it } from 'vitest';

import {
  MODEL_IMAGE_INPUT_UNSUPPORTED_CODE,
  MODEL_IMAGE_INPUT_UNSUPPORTED_MARKER,
  PI_IMAGE_CAPABILITY_REFRESH_FAILED_MARKER,
  PI_IMAGE_INPUT_UNSUPPORTED_MARKER,
  createModelImageInputUnsupportedError,
  isImageInputUnsupportedError,
  isModelImageInputUnsupportedError,
  isPiImageCapabilityRefreshFailedError,
  isPiImageInputUnsupportedError,
} from '../inputError';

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

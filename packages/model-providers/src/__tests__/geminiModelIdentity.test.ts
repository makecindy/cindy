import { describe, expect, it } from 'vitest';
import { isGeminiModel, recognizedModelFamily } from '../modelIdentityRules.js';

describe('Gemini model identity', () => {
  it.each([
    'models/gemini-2.5-pro',
    'vertex/gemini-2.5-pro',
    'vertexai/gemini-2.5-pro',
    'VERTEX/gemini-2.5-pro',
  ])('recognizes the Google model behind %s without a display name', (id) => {
    expect(recognizedModelFamily(id)).toBe('google');
    expect(isGeminiModel({ id })).toBe(true);
  });

  it('uses the Gemini display name for an opaque Google deployment ID', () => {
    const id = 'google/deployment-preview';
    expect(recognizedModelFamily(id)).toBe('google');
    expect(isGeminiModel({ id, displayName: 'Gemini 2.5 Pro' })).toBe(true);
    expect(isGeminiModel({ id, displayName: 'Vertex Preview' })).toBe(false);
  });

  it.each([
    'google/gemma-3',
    'models/gemma-3',
    'vertexai/lyria-2',
    'gemini/gemma-3',
    'anthropic/claude-sonnet-4-6',
  ])('keeps a known non-Gemini model %s out of the Gemini pool', (id) => {
    expect(isGeminiModel({ id, displayName: 'Gemini Preview' })).toBe(false);
  });

  it.each([
    'custom/gemini-2.5-pro',
    'byok-org/gemini-2.5-pro',
    'models/custom/gemini-2.5-pro',
    'vertexai/custom/gemini-2.5-pro',
  ])('does not infer the model family from a private namespace in %s', (id) => {
    expect(recognizedModelFamily(id)).toBeUndefined();
    expect(isGeminiModel({ id })).toBe(false);
  });
});

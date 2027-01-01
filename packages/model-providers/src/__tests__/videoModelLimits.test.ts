import { describe, expect, it } from 'vitest';

import { discoveredVideoModelMaxOutput } from '../index.js';

describe('discoveredVideoModelMaxOutput', () => {
  it.each([
    'doubao-seedance-2-5-flash-261115',
    'doubao-seedance-2-5-260628',
    'doubao-seedance-1-0-pro-250528',
    'bytedance/seedance-2.5',
    'volcengine/Doubao-Seedance-2-5-Flash-261115',
    'SEEDANCE-2.5',
  ])('returns 12288 for Seedance model id %s', (id) => {
    expect(discoveredVideoModelMaxOutput(id)).toBe(12_288);
  });

  it.each([
    '',
    'doubao-seed-1-6',
    'doubao-1-5-pro-32k',
    'gpt-5',
    'happyhorse-v1',
    'sora-2',
    'veo-3.0-generate',
    'claude-sonnet-4-6',
  ])('returns undefined for non-Seedance model id %s', (id) => {
    expect(discoveredVideoModelMaxOutput(id)).toBeUndefined();
  });
});

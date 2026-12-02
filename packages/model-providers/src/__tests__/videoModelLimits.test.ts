import { describe, expect, it } from 'vitest';

import { discoveredVideoModelMaxOutput } from '../videoModelLimits.js';

describe('discoveredVideoModelMaxOutput', () => {
  // #14575:火山服务端对 seedance 自述上限 12288(400 校验原文);发现模型无元数据时按家族补。
  it.each([
    'doubao-seedance-2-5-flash-261115',
    'doubao-seedance-2-5-260628',
    'doubao-seedance-2-0-fast-260128',
    'volcengine-api/doubao-seedance-2-5-flash-261115',
    'Doubao-Seedance-2-5-PRO',
  ])('returns the server-declared seedance cap for %s', (id) => {
    expect(discoveredVideoModelMaxOutput(id)).toBe(12_288);
  });

  it.each([
    'gpt-6.1-sol',
    'happyhorse-1-0-t2v',
    'sora-2',
    'veo-3',
    'doubao-seed-2-1-pro-260628',
  ])('leaves %s to the existing fallback', (id) => {
    expect(discoveredVideoModelMaxOutput(id)).toBeUndefined();
  });
});
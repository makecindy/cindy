import { describe, expect, it } from 'vitest';

import {
  classifyGlobalDropPath,
  isGlobalDropIntercepted,
  markGlobalDropIntercepted,
} from '../globalDropIntercept';

describe('classifyGlobalDropPath', () => {
  it('routes .cindy to cindy', () => {
    expect(classifyGlobalDropPath('C:\\a\\b\\pack.cindy')).toBe('cindy');
    expect(classifyGlobalDropPath('/tmp/Pack.CINDY')).toBe('cindy');
  });

  it('routes .cshare and legacy .xdtshare', () => {
    expect(classifyGlobalDropPath('/tmp/s.cshare')).toBe('share');
    expect(classifyGlobalDropPath('/tmp/S.CShare')).toBe('share');
    expect(classifyGlobalDropPath('C:\\x\\old.xdtshare')).toBe('share');
  });

  it('returns null for anything else', () => {
    expect(classifyGlobalDropPath('/tmp/readme.md')).toBeNull();
    expect(classifyGlobalDropPath('/tmp/dir')).toBeNull();
    expect(classifyGlobalDropPath('/tmp/a.cindy.txt')).toBeNull();
    expect(classifyGlobalDropPath('/tmp/a.cshare.bak')).toBeNull();
  });
});

describe('drop event intercept mark', () => {
  it('marks and reads back the same event instance', () => {
    const e = new Event('drop');
    expect(isGlobalDropIntercepted(e)).toBe(false);
    markGlobalDropIntercepted(e);
    expect(isGlobalDropIntercepted(e)).toBe(true);
  });

  it('does not leak the mark across event instances', () => {
    const a = new Event('drop');
    const b = new Event('drop');
    markGlobalDropIntercepted(a);
    expect(isGlobalDropIntercepted(b)).toBe(false);
  });
});

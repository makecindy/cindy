import { describe, expect, it } from 'vitest';
import { readGhostDisplayLocale, usesHostUiLocale } from '../ghostDisplayLocale.js';

describe('Host UI locale forwarding', () => {
  it('forwards the UI locale for SSH connect and preserves existing Ghost display channels', () => {
    expect(usesHostUiLocale('maker:remote-ssh:connect')).toBe(true);
    expect(usesHostUiLocale('ghosts:models:list')).toBe(true);
    expect(usesHostUiLocale('maker:remote-ssh:list-codex-models')).toBe(false);
  });

  it('accepts only a configured supported locale and leaves system or unknown values absent', () => {
    expect(readGhostDisplayLocale('zh-CN')).toBe('zh-CN');
    expect(readGhostDisplayLocale('system')).toBeUndefined();
    expect(readGhostDisplayLocale('unsupported-locale')).toBeUndefined();
    expect(readGhostDisplayLocale(undefined)).toBeUndefined();
  });
});

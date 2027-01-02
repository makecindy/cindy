import { describe, expect, it } from 'vitest';
import {
  isMacLoginSessionStale,
  isValidMacLoginSessionId,
  parseMacSecuritySessionInfo,
  readMacLoginSessionId,
} from '../macLoginSessionCore';

describe('macLoginSessionCore', () => {
  it('accepts Aqua GUI security sessions and rejects non-GUI, root, error, or malformed payloads', () => {
    expect(parseMacSecuritySessionInfo('{"rc":0,"sid":100003,"attrs":24624}')).toBe('darwin-audit:100003');
    expect(parseMacSecuritySessionInfo('{"rc":0,"sid":100010,"attrs":16}')).toBe('darwin-audit:100010');
    expect(parseMacSecuritySessionInfo('{"rc":0,"sid":100003,"attrs":0}')).toBeNull();
    expect(parseMacSecuritySessionInfo('{"rc":0,"sid":100003,"attrs":17}')).toBeNull();
    expect(parseMacSecuritySessionInfo('{"rc":-60500,"sid":100003,"attrs":16}')).toBeNull();
    expect(parseMacSecuritySessionInfo('{"rc":0,"sid":0,"attrs":16}')).toBeNull();
    expect(parseMacSecuritySessionInfo('{"rc":0,"sid":-1,"attrs":16}')).toBeNull();
    expect(parseMacSecuritySessionInfo('not-json')).toBeNull();
    expect(isValidMacLoginSessionId('darwin-audit:100003')).toBe(true);
    expect(isValidMacLoginSessionId('darwin-audit:0')).toBe(false);
    expect(isValidMacLoginSessionId('other:100003')).toBe(false);
  });

  it('never marks Host stale on screen lock, fast user switching, unreadable session, or legacy Host without loginSession', () => {
    expect(isMacLoginSessionStale('darwin-audit:100003', 'darwin-audit:100003')).toBe(false);
    expect(isMacLoginSessionStale('darwin-audit:100003', null)).toBe(false);
    expect(isMacLoginSessionStale(undefined, 'darwin-audit:100010')).toBe(false);
    expect(isMacLoginSessionStale('', 'darwin-audit:100010')).toBe(false);
    expect(isMacLoginSessionStale('invalid', 'darwin-audit:100010')).toBe(false);
    expect(isMacLoginSessionStale('darwin-audit:100003', 'darwin-audit:100010')).toBe(true);
  });

  it('returns null on non-macOS and fails open (null) when osascript errors', async () => {
    expect(await readMacLoginSessionId({ platform: 'win32' })).toBeNull();
    expect(await readMacLoginSessionId({ platform: 'linux' })).toBeNull();
    expect(await readMacLoginSessionId({
      platform: 'darwin',
      exec: async () => { throw new Error('osascript failed'); },
    })).toBeNull();
    expect(await readMacLoginSessionId({
      platform: 'darwin',
      exec: async () => ({ stdout: '{"rc":0,"sid":100042,"attrs":24624}\n' }),
    })).toBe('darwin-audit:100042');
  });

  it.skipIf(process.platform !== 'darwin')('reads Security.framework session cleanly on live macOS without throwing', async () => {
    const id = await readMacLoginSessionId({ bypassCache: true });
    expect(id === null || isValidMacLoginSessionId(id)).toBe(true);
  });
});

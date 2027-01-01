import { describe, expect, it, vi } from 'vitest';
import { correctWindowsTempEnvironment, planWindowsTempCorrection } from '../windowsTempEnvironment.js';

const userTemp = 'C:\\Users\\Sample\\AppData\\Local\\Temp';

function createEnv(overrides: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return {
    SystemRoot: 'C:\\Windows',
    windir: 'D:\\Windows',
    LOCALAPPDATA: 'C:\\Users\\Sample\\AppData\\Local',
    ...overrides,
  };
}

describe('Windows desktop startup temporary directory', () => {
  it.each(['c:\\WINDOWS\\tEmP\\', '%sYsTeMrOoT%\\Temp', '%WINDIR%/Temp/'])(
    'corrects the inherited system directory %s and a missing TMP before startup',
    (TEMP) => {
      const env = createEnv({ TEMP });
      const setElectronTemp = vi.fn();
      const probe = vi.fn(() => true);

      expect(correctWindowsTempEnvironment(env, 'user', setElectronTemp, probe)).toEqual({
        temp: 'system', tmp: 'missing', corrected: true, reason: 'none',
      });
      expect(env).toMatchObject({ TEMP: userTemp, TMP: userTemp });
      expect(probe).toHaveBeenCalledExactlyOnceWith(userTemp);
      expect(setElectronTemp).toHaveBeenCalledExactlyOnceWith(userTemp);
    },
  );

  it('preserves custom TMP and Electron lookup when replacing empty TEMP', () => {
    const custom = 'D:\\MyTemp';
    const env = createEnv({ TEMP: '  ', TMP: custom });
    const setElectronTemp = vi.fn();

    expect(correctWindowsTempEnvironment(env, 'user', setElectronTemp, () => true)).toEqual({
      temp: 'missing', tmp: 'custom', corrected: true, reason: 'none',
    });
    expect(env).toMatchObject({ TEMP: userTemp, TMP: custom });
    expect(setElectronTemp).not.toHaveBeenCalled();
  });

  it.each([{}, { TMP: '' }])(
    'keeps custom TEMP effective when TMP is missing or empty (%j)',
    (overrides) => {
      const env = createEnv({ TEMP: 'D:\\CustomTemp', ...overrides });
      const original = { ...env };
      const setElectronTemp = vi.fn();
      const probe = vi.fn(() => true);

      expect(correctWindowsTempEnvironment(env, 'user', setElectronTemp, probe)).toEqual({
        temp: 'custom', tmp: 'missing', corrected: false, reason: 'already-configured',
      });
      expect(env).toEqual(original);
      expect(probe).not.toHaveBeenCalled();
      expect(setElectronTemp).not.toHaveBeenCalled();
    },
  );

  it.each(['  ', '\t '])('redirects whitespace-only TMP to custom TEMP (%j)', (TMP) => {
    const custom = 'D:\\CustomTemp';
    const env = createEnv({ TEMP: custom, TMP });
    const setElectronTemp = vi.fn();
    const probe = vi.fn(() => true);

    expect(correctWindowsTempEnvironment(env, 'user', setElectronTemp, probe)).toEqual({
      temp: 'custom', tmp: 'missing', corrected: true, reason: 'blank-tmp',
    });
    expect(probe).toHaveBeenCalledExactlyOnceWith(custom);
    expect(setElectronTemp).toHaveBeenCalledExactlyOnceWith(custom);
    expect(env).toMatchObject({ TEMP: custom, TMP: custom });
  });

  it.each(['relative', '%UNRESOLVED%\\Temp'])('does not probe an unusable custom TEMP %s for blank TMP', (TEMP) => {
    const env = createEnv({ TEMP, TMP: ' ' });
    const probe = vi.fn(() => true);

    expect(correctWindowsTempEnvironment(env, 'user', vi.fn(), probe)).toMatchObject({
      corrected: false, reason: 'user-directory-unavailable',
    });
    expect(probe).not.toHaveBeenCalled();
    expect(env).toMatchObject({ TEMP, TMP: ' ' });
  });

  it('does not redirect blank TMP when custom TEMP is unwritable', () => {
    const env = createEnv({ TEMP: 'D:\\CustomTemp', TMP: ' ' });
    const setElectronTemp = vi.fn();

    expect(correctWindowsTempEnvironment(env, 'user', setElectronTemp, () => false)).toMatchObject({
      corrected: false, reason: 'user-directory-unavailable',
    });
    expect(setElectronTemp).not.toHaveBeenCalled();
    expect(env.TMP).toBe(' ');
  });

  it('keeps the original variables if Electron rejects the custom path for blank TMP', () => {
    const env = createEnv({ TEMP: 'D:\\CustomTemp', TMP: '  ' });
    const original = { ...env };
    const setElectronTemp = () => { throw new Error('unavailable'); };

    expect(correctWindowsTempEnvironment(env, 'user', setElectronTemp, () => true)).toMatchObject({
      corrected: false, reason: 'electron-temp-unavailable',
    });
    expect(env).toEqual(original);
  });

  it('retains the identity check when only custom TEMP is set', () => {
    const env = createEnv({ TEMP: 'D:\\CustomTemp' });

    expect(planWindowsTempCorrection(env, 'unknown', true)).toMatchObject({
      kind: 'skip', reason: 'identity-unavailable',
    });
  });

  it('preserves the original custom TEMP when replacing system TMP', () => {
    const env = createEnv({ TEMP: 'D:\\CustomTemp', TMP: '%SystemRoot%\\Temp' });
    const setElectronTemp = vi.fn();

    expect(correctWindowsTempEnvironment(env, 'user', setElectronTemp, () => true).corrected).toBe(true);
    expect(env).toMatchObject({ TEMP: 'D:\\CustomTemp', TMP: userTemp });
    expect(setElectronTemp).toHaveBeenCalledExactlyOnceWith(userTemp);
  });

  it('skips the probe when user default and custom paths are already set', () => {
    const env = createEnv({ TEMP: '%localappdata%\\Temp', TMP: 'C:\\Windows\\TempArchive' });
    const probe = vi.fn(() => true);

    expect(correctWindowsTempEnvironment(env, 'user', vi.fn(), probe)).toEqual({
      temp: 'user-default', tmp: 'custom', corrected: false, reason: 'already-configured',
    });
    expect(probe).not.toHaveBeenCalled();
  });

  it.each([
    { kind: 'elevated', local: 'D:\\User', reason: 'elevated' },
    { kind: 'service', local: 'D:\\ServiceData', reason: 'service' },
    { kind: 'user', local: '%SystemRoot%\\System32\\config\\systemprofile\\AppData\\Local', reason: 'service' },
    { kind: 'user', local: 'C:\\Windows\\ServiceProfiles\\LocalService\\AppData\\Local', reason: 'service' },
    { kind: 'user', local: undefined, reason: 'service' },
    { kind: 'unknown', local: 'D:\\User', reason: 'identity-unavailable' },
  ] as const)('keeps the environment when $reason (identity $kind)', ({ kind, local, reason }) => {
    const env = createEnv({ TEMP: '%SystemRoot%\\Temp', LOCALAPPDATA: local });
    const original = { ...env };
    const probe = vi.fn(() => true);

    expect(correctWindowsTempEnvironment(env, kind, vi.fn(), probe)).toMatchObject({ corrected: false, reason });
    expect(env).toEqual(original);
    expect(probe).not.toHaveBeenCalled();
  });

  it('keeps both variables if the user directory is not writable', () => {
    const env = createEnv({ TMP: '%windir%\\Temp' });
    const original = { ...env };
    const setElectronTemp = vi.fn();

    expect(planWindowsTempCorrection(env, 'user', false)).toMatchObject({
      kind: 'skip', reason: 'user-directory-unavailable',
    });
    expect(correctWindowsTempEnvironment(env, 'user', setElectronTemp, () => false)).toEqual({
      temp: 'missing', tmp: 'system', corrected: false, reason: 'user-directory-unavailable',
    });
    expect(env).toEqual(original);
    expect(setElectronTemp).not.toHaveBeenCalled();
  });

  it('does not change the environment if the Electron path override fails', () => {
    const env = createEnv({ TEMP: 'C:\\Windows\\Temp' });
    const original = { ...env };
    const setElectronTemp = () => { throw new Error(userTemp); };

    expect(correctWindowsTempEnvironment(env, 'user', setElectronTemp, () => true)).toEqual({
      temp: 'system', tmp: 'missing', corrected: false, reason: 'electron-temp-unavailable',
    });
    expect(env).toEqual(original);
  });
});

import { describe, expect, it, vi } from 'vitest';
import { ensureMacPackageManagerPath, getDesktopShellNvmBin, repairDesktopShellPath } from '../agentToolPath';

describe('Desktop shell PATH repair', () => {
  it('retains the nvm selector from the same shell read without importing its environment', () => {
    const env = { PATH: '/usr/bin:/bin' };
    const selectedBin = '/Users/fixture/.nvm/versions/node/v24.15.0/bin';
    const readShell = vi.fn(() => ({
      PATH: `${selectedBin}:/usr/bin`,
      NVM_BIN: selectedBin,
      UNRELATED_SHELL_VALUE: 'ignore',
    }));

    repairDesktopShellPath(env, 'darwin', readShell);

    expect(readShell).toHaveBeenCalledTimes(1);
    expect(env).toEqual({ PATH: `${selectedBin}:/usr/bin` });
    expect(getDesktopShellNvmBin()).toBe(selectedBin);
  });

  it('keeps the existing fallback if the shell has no PATH and never treats PATH as an nvm selector', () => {
    const inheritedPath = '/Users/fixture/.nvm/versions/node/v24.15.0/bin:/usr/bin';
    const env = { PATH: inheritedPath };

    repairDesktopShellPath(env, 'darwin', () => ({}));

    expect(env.PATH).toBe(`./node_modules/.bin:/.nodebrew/current/bin:/usr/local/bin:${inheritedPath}`);
    expect(getDesktopShellNvmBin()).toBeUndefined();
  });

  it('does not read the shell or change PATH on Windows', () => {
    const env = { PATH: 'C:\\Windows' };
    const readShell = vi.fn();

    repairDesktopShellPath(env, 'win32', readShell);

    expect(readShell).not.toHaveBeenCalled();
    expect(env.PATH).toBe('C:\\Windows');
  });
});

describe('macOS package manager PATH fallback', () => {
  it('restores installed Homebrew bins after a GUI shell PATH recovery failure', () => {
    const env = { PATH: '/usr/bin:/bin' };
    ensureMacPackageManagerPath(env, 'darwin', () => true);
    expect(env.PATH).toBe('/usr/bin:/bin:/opt/homebrew/bin:/usr/local/bin');
  });

  it('keeps custom pnpm/node precedence and is idempotent', () => {
    const env = { PATH: '/custom/node/bin:/opt/homebrew/bin:/usr/bin' };
    ensureMacPackageManagerPath(env, 'darwin', () => true);
    ensureMacPackageManagerPath(env, 'darwin', () => true);
    expect(env.PATH).toBe('/custom/node/bin:/opt/homebrew/bin:/usr/bin:/usr/local/bin');
  });

  it('does not add absent directories or change other platforms', () => {
    const env = { PATH: '/usr/bin' };
    ensureMacPackageManagerPath(env, 'darwin', () => false);
    ensureMacPackageManagerPath(env, 'linux', () => true);
    expect(env.PATH).toBe('/usr/bin');
  });
});

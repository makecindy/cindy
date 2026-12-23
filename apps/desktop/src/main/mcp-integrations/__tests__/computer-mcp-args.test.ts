import { afterEach, describe, expect, it, vi } from 'vitest';

const execFileMock = vi.hoisted(() => vi.fn());

vi.mock('node:child_process', () => ({ execFile: execFileMock }));

import { resolveCuaMcpArgs } from '../computer-mcp-args.js';

afterEach(() => {
  vi.clearAllMocks();
});

describe('resolveCuaMcpArgs', () => {
  it('uses the legacy MCP invocation when the driver advertises it', async () => {
    execFileMock.mockImplementationOnce((_file, _args, _options, callback) => {
      callback(null, 'Options:\n  --legacy-mcp    Serve individual tools\n', '');
    });

    await expect(resolveCuaMcpArgs('cua-driver.exe')).resolves.toEqual(['mcp', '--legacy-mcp']);
    expect(execFileMock).toHaveBeenCalledWith(
      'cua-driver.exe',
      ['mcp', '--help'],
      expect.objectContaining({
        encoding: 'utf8',
        killSignal: 'SIGKILL',
        timeout: 3_000,
        windowsHide: true,
      }),
      expect.any(Function),
    );
  });

  it('keeps the default MCP invocation when the driver does not advertise it', async () => {
    execFileMock.mockImplementationOnce((_file, _args, _options, callback) => {
      callback(null, 'Options:\n  --direct    Own the runtime\n', '');
    });

    await expect(resolveCuaMcpArgs('cua-driver.exe')).resolves.toEqual(['mcp']);
  });

  it('keeps the default MCP invocation when help probing fails', async () => {
    execFileMock.mockImplementationOnce((_file, _args, _options, callback) => {
      callback(new Error('timed out'), '', '');
    });

    await expect(resolveCuaMcpArgs('cua-driver.exe')).resolves.toEqual(['mcp']);
  });
});

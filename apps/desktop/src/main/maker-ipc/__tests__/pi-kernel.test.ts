import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createPiKernelIpc } from '../pi-kernel.js';
import { PiKernelError } from '../../agent-binaries/pi-kernel-manager.js';
import { piBinaryUpdateError } from '../../agent-binaries/pi-self-update.js';
import { createIpcError } from '../../../shared/ipc-errors.js';
const logError = vi.hoisted(() => vi.fn());
vi.mock('../../logger.js', () => ({ createLogger: () => ({ trace: vi.fn(), debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: logError, fatal: vi.fn() }) }));
vi.mock('../../agent-binaries/index.js', () => ({ getPiKernelManager: vi.fn() }));
vi.mock('../../manifestService.js', () => ({ getBaseUrl: vi.fn(), getPlatformKey: vi.fn() }));
const manager = { state: vi.fn(), check: vi.fn(), install: vi.fn() };
const assertSender = vi.fn();
const handlers = createPiKernelIpc({ assertSender, manager: () => manager });
beforeEach(() => { vi.resetAllMocks(); manager.state.mockResolvedValue({ currentVersion: '0.87.1' }); });
describe('Pi version IPC boundary', () => {
  it('requires the trusted main renderer before any read or write', async () => {
    assertSender.mockImplementation(() => { throw new Error('untrusted'); });
    await expect(handlers.state({}, true)).rejects.toThrow('untrusted');
    await expect(handlers.install({}, { source: 'upstream', version: '0.87.1' })).rejects.toThrow('untrusted');
    expect(manager.check).not.toHaveBeenCalled(); expect(manager.install).not.toHaveBeenCalled();
  });
  it.each([null, [], { source: 'local', version: '0.87.1' }, { source: 'upstream', version: '../pi' }, { source: 'official', version: '0.84.4', url: 'https://example.test' }])('rejects arbitrary targets and malformed requests', async input => {
    await expect(handlers.install({}, input)).rejects.toMatchObject({ code: 'INVALID_PARAMS' });
    expect(manager.install).not.toHaveBeenCalled();
  });
  it('passes only a source and expected version to the shared manager', async () => {
    await expect(handlers.install({}, { source: 'official', version: '0.84.4' })).resolves.toEqual({ currentVersion: '0.87.1' });
    expect(manager.install).toHaveBeenCalledWith({ source: 'official', version: '0.84.4' });
  });
  it('preserves the changed-target error but never returns internal filesystem details', async () => {
    manager.install.mockRejectedValueOnce(new PiKernelError('version-changed'));
    await expect(handlers.install({}, { source: 'upstream', version: '0.87.1' })).rejects.toMatchObject({ code: 'PRECONDITION_FAILED', message: '[PRECONDITION_FAILED] version-changed' });
    manager.install.mockRejectedValueOnce(new Error('/Users/private/secret'));
    await expect(handlers.install({}, { source: 'upstream', version: '0.87.1' })).rejects.toMatchObject({ code: 'INTERNAL', message: '[INTERNAL] Pi kernel installation failed' });
  });
  it('logs the failure stage and errno locally without the path-bearing message (#5204)', async () => {
    manager.install.mockRejectedValueOnce(piBinaryUpdateError(Object.assign(new Error("EPERM: rename 'C:\\Users\\me\\x'"), { code: 'EPERM' }), 'publish'));
    await expect(handlers.install({}, { source: 'upstream', version: '0.87.1' })).rejects.toMatchObject({ code: 'INTERNAL', message: '[INTERNAL] Pi kernel installation failed' });
    expect(logError).toHaveBeenCalledWith('Pi kernel installation failed', { source: 'upstream', stage: 'publish', code: 'EPERM' });
    expect(JSON.stringify(logError.mock.calls)).not.toContain('Users');
    logError.mockClear();
    manager.install.mockRejectedValueOnce(new PiKernelError('busy'));
    await expect(handlers.install({}, { source: 'upstream', version: '0.87.1' })).rejects.toMatchObject({ code: 'INTERNAL' });
    expect(logError).not.toHaveBeenCalled();
    manager.state.mockRejectedValueOnce(new Error('state unavailable'));
    await expect(handlers.install({}, { source: 'upstream', version: '0.87.1' })).rejects.toMatchObject({ code: 'INTERNAL' });
    expect(logError).not.toHaveBeenCalled();
  });
  it('keeps only the refusal its own write guard threw; any other coded error leaves as the fixed failure', async () => {
    const target = { source: 'upstream', version: '0.87.1' };
    const privateDetail = 'synthetic-private-directory';
    // Desktop shape, no guard: an Error that looks like an IPC error is still redacted.
    manager.install.mockRejectedValueOnce(Object.assign(new Error(privateDetail), { code: 'INTERNAL' }));
    await expect(handlers.install({}, target)).rejects.toMatchObject({ code: 'INTERNAL', message: '[INTERNAL] Pi kernel installation failed' });
    // Host shape: the guard's own refusal keeps its code and message ...
    const refusal = createIpcError('PRECONDITION_FAILED', 'desktop-handover');
    let calls = 0;
    const guard = () => { calls += 1; if (calls > 1) throw refusal; };
    manager.install.mockImplementationOnce(async (_request: unknown, publishGuard: () => void) => { publishGuard(); });
    await expect(handlers.install({}, target, guard)).rejects.toBe(refusal);
    // ... while a coded error the manager threw does not borrow that path.
    manager.install.mockRejectedValueOnce(Object.assign(new Error(privateDetail), { code: 'PRECONDITION_FAILED' }));
    const leaked = await handlers.install({}, target, () => {}).catch((error: Error) => error);
    expect(leaked).toMatchObject({ code: 'INTERNAL', message: '[INTERNAL] Pi kernel installation failed' });
    expect(JSON.stringify(logError.mock.calls)).not.toContain(privateDetail);
  });
});

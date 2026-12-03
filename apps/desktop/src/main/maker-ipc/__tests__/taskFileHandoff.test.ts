import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

const host = vi.hoisted(() => ({ root: '' }));
vi.mock('../../appSessionState.js', () => ({ ownerScopedUserDataPath: (...parts: string[]) => path.join(host.root, ...parts) }));
vi.mock('../../logger', () => ({ createLogger: () => ({ warn: vi.fn() }) }));
import { prepareTaskFileHandoff, taskFileHandoffRoot } from '../taskFileHandoff';

const dirs: string[] = [];
afterEach(async () => { for (const dir of dirs.splice(0)) await fs.rm(dir, { recursive: true, force: true }); });

// Integration: real cross-project report paths cannot inherit the buddy's filesystem authority.
// Existing message tests cover text only; source deletion, repeat completion and escaped paths expose the gap.
describe('authorized task artifact handoff', () => {
  // Integration, #14217: short-name coverage missed digest + name exceeding 255 UTF-8 bytes.
  // Production handoff must retain readable bytes, extension and repeat identity for long ASCII/Unicode names.
  it.each(['a'.repeat(196) + '.txt', '界'.repeat(65) + '.txt'])('hands off long filename %s', async (name) => {
    const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-handoff-')));
    dirs.push(dir); host.root = path.join(dir, 'host');
    const project = path.join(dir, 'project');
    await fs.mkdir(project);
    const source = path.join(project, name);
    await fs.writeFile(source, 'long filename artifact');
    const args = { sourceSessionId: 'source', sourceRoot: project, targetSessionId: 'target', paths: [source], assertCurrent: async () => {} };
    const [file] = await prepareTaskFileHandoff(args);
    expect(Buffer.byteLength(path.basename(file.path), 'utf8')).toBeLessThanOrEqual(255);
    expect(path.extname(file.path)).toBe('.txt');
    expect(file.name).toBe(name);
    expect(await fs.readFile(file.path, 'utf8')).toBe('long filename artifact');
    expect((await prepareTaskFileHandoff(args))[0].path).toBe(file.path);
  });

  it('copies a separate project artifact to only the recipient and reuses the same snapshot', async () => {
    const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-handoff-')));
    dirs.push(dir); host.root = path.join(dir, 'host');
    const project = path.join(dir, 'hr-project');
    await fs.mkdir(project);
    const report = path.join(project, 'report.md');
    await fs.writeFile(report, '# Verification');
    const args = { sourceSessionId: 'research', sourceRoot: project, targetSessionId: 'buddy-group', paths: [report], assertCurrent: async () => {} };
    const [first] = await prepareTaskFileHandoff(args);
    expect(path.dirname(first.path)).toBe(taskFileHandoffRoot('buddy-group'));
    expect(path.dirname(first.path)).not.toBe(taskFileHandoffRoot('other-group'));
    expect((await prepareTaskFileHandoff(args))[0].path).toBe(first.path);
    await fs.unlink(report);
    expect(await fs.readFile(first.path, 'utf8')).toBe('# Verification');
    const outside = path.join(dir, 'private.md');
    await fs.writeFile(outside, 'private');
    await expect(prepareTaskFileHandoff({ ...args, paths: [outside] })).rejects.toThrow();
    await fs.symlink(outside, report);
    await expect(prepareTaskFileHandoff(args)).rejects.toThrow();
    await expect(prepareTaskFileHandoff({ ...args, assertCurrent: async () => { throw new Error('revoked'); } })).rejects.toThrow('revoked');
    expect(() => taskFileHandoffRoot('../other')).toThrow('FILE_HANDOFF_INVALID_TARGET');
    expect(await fs.readdir(taskFileHandoffRoot('buddy-group'))).toHaveLength(1);
  });
});

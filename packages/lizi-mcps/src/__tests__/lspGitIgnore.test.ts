import { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { filterGitIgnoredUris } from '../lsp/_shared.js';

type GitCallback = (error: Error | null, stdout: Buffer) => void;
const git = vi.hoisted(() => vi.fn());

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return { ...actual, execFile: git.mockImplementation(actual.execFile) };
});

describe('filterGitIgnoredUris', () => {
  let root: string;
  const uri = (file: string) => pathToFileURL(path.resolve(root, file)).href;

  beforeEach(() => {
    root = realpathSync(mkdtempSync(path.join(tmpdir(), 'lsp-ignore-')));
    git.mockClear();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  });

  function init() {
    execFileSync('git', ['init', '--quiet'], { cwd: root, windowsHide: true });
    writeFileSync(path.join(root, '.gitignore'), 'vendor/\n*.generated\n');
  }

  it('checks exact paths in one process from a nested directory and keeps tracked files', async () => {
    init();
    const cwd = path.join(root, 'nested dir');
    mkdirSync(cwd);
    writeFileSync(path.join(cwd, 'tracked.generated'), 'tracked');
    execFileSync('git', ['add', '-f', '--', 'tracked.generated'], { cwd, windowsHide: true });
    const ignored = Array.from({ length: 128 }, (_, i) =>
      uri('nested dir/vendor/中文 ' + i + '/file.ts'),
    );
    ignored.push(uri('nested dir/..ok.generated'), uri('nested dir/vendor/a #%.ts'));
    if (process.platform !== 'win32') ignored.push(uri('nested dir/vendor/line\n"\\tab\t '));
    const alias = ignored[0].replace('file.ts', '%66ile.ts');
    const result = await filterGitIgnoredUris(cwd, [
      ...ignored, alias, ignored[0], uri('nested dir/visible.ts'),
      uri('nested dir/invalid') + '%00bad', uri('nested dir/tracked.generated'), 'untitled:buffer',
    ]);
    expect(result).toEqual(new Set([...ignored, alias]));
    expect(git).toHaveBeenCalledTimes(1);
  });

  it('resolves the repository once for same-drive paths outside a nested workdir', async () => {
    init();
    const cwd = path.join(root, 'nested');
    mkdirSync(cwd);
    const files = [uri('nested/vendor/local.ts'), uri('vendor/root.ts')];
    const otherDrive = process.platform === 'win32'
      ? 'file:///' + (cwd[0].toUpperCase() === 'Z' ? 'Y' : 'Z') + ':/other.generated'
      : 'file:///other.generated';
    const result = await filterGitIgnoredUris(cwd, [...files, uri('../outside.generated'), otherDrive]);
    expect(result).toEqual(new Set(files));
    expect(git).toHaveBeenCalledTimes(2);
  });

  it('keeps submodule paths without losing ignored results around them', async () => {
    init();
    execFileSync('git', ['update-index', '--add', '--cacheinfo', '160000,' + '1'.repeat(40) + ',sub'], {
      cwd: root, windowsHide: true,
    });
    const first = uri('vendor/first.ts');
    const last = uri('vendor/last.ts');
    const result = await filterGitIgnoredUris(root, [first, uri('sub/file.ts'), last]);
    expect(result).toEqual(new Set([first, last]));
    expect(git).toHaveBeenCalledTimes(2);
  });

  it('retains all paths when nothing matches, outside Git or with no Git executable', async () => {
    const files = [uri('a.ts')];
    expect(await filterGitIgnoredUris(root, [])).toEqual(new Set());
    expect(await filterGitIgnoredUris(root, ['bad URI', 'untitled:external'])).toEqual(new Set());
    expect(git).not.toHaveBeenCalled();
    expect(await filterGitIgnoredUris(root, files)).toEqual(new Set());
    init();
    expect(await filterGitIgnoredUris(root, files)).toEqual(new Set());
    vi.stubEnv('PATH', root);
    expect(await filterGitIgnoredUris(root, [uri('vendor/a.ts')])).toEqual(new Set());
  });

  it('serializes batches by UTF-8 size and deduplicates paths beyond the usual stdout limit', async () => {
    const files = Array.from({ length: 1800 }, (_, i) =>
      uri('vendor/' + '长'.repeat(1000) + '/' + i + '.ts'),
    );
    const alias = files[0].replace('0.ts', '%30.ts');
    const sizes: number[] = [];
    let active = 0;
    let peak = 0;
    let count = 0;
    const echo = (_git: string, _args: string[], options: { maxBuffer: number }, done: GitCallback) => {
      peak = Math.max(peak, ++active);
      const stdin = new EventEmitter();
      return {
        stdin: Object.assign(stdin, {
          end(input: string) {
            sizes.push(Buffer.byteLength(input) / options.maxBuffer);
            count += input.split('\0').length - 1;
            queueMicrotask(() => {
              active--;
              done(null, Buffer.from(input));
            });
          },
        }),
      };
    };
    git.mockImplementationOnce(echo).mockImplementationOnce(echo);
    const result = await filterGitIgnoredUris(root, [...files, alias]);
    expect([...result]).toEqual([...files, alias]);
    expect(count).toBe(files.length);
    expect(peak).toBe(1);
    expect(sizes).toHaveLength(2);
    expect(Math.max(...sizes)).toBeLessThanOrEqual(1);
  });

  it('discards partial replies on pipe failures, timeouts and spawn errors', async () => {
    const files = [uri('vendor/a.ts')];
    const kill = vi.fn();
    for (const failure of ['pipe', 'timeout', 'spawn']) {
      git.mockImplementationOnce((_git: string, _args: string[], _options: unknown, done: GitCallback) => {
        if (failure === 'spawn') throw new Error('spawn failed');
        const stdin = new EventEmitter();
        return {
          kill,
          stdin: Object.assign(stdin, {
            end(input: string) {
              if (failure === 'pipe') stdin.emit('error', new Error('EPIPE'));
              done(failure === 'timeout' ? new Error('timeout') : null, Buffer.from(input));
            },
          }),
        };
      });
      expect(await filterGitIgnoredUris(root, files)).toEqual(new Set());
    }
    expect(kill).toHaveBeenCalledOnce();
  });
});

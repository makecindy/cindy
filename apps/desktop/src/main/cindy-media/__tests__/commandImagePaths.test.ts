import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { commandImageItems, commandImageSource, readCommandImageScope } from '../commandImagePaths';
import { createToolProcessMedia } from '../toolProcessMediaCore';
import type { LedgerDb } from '../ledger';

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aL1kAAAAASUVORK5CYII=',
  'base64',
);
const STARTED_AT = 1_800_000_000_000;

const portable = (value: string) => value.replace(/\\/g, '/').replace(/^[A-Za-z]:(?=\/)/, '');

function pathsFor(command: string, output = '', workdir = '/work', input: Record<string, unknown> = {}) {
  const scope = readCommandImageScope('Bash', { command, ...input });
  const source = scope && commandImageSource(scope, output, STARTED_AT);
  return source ? commandImageItems(source, workdir).map((item) => portable(item.path ?? '')) : [];
}

describe('image paths named by a command step', () => {
  it('reads quoted, relative, variable and option paths from the command', () => {
    expect(pathsFor('screencapture -x "/tmp/My Shot.png"')).toContain('/tmp/My Shot.png');
    expect(pathsFor('convert in.txt out/card.webp')).toContain('/work/out/card.webp');
    expect(pathsFor('S=/tmp/run; mkdir -p $S && shoot --out="$S/a.png" ${S}/b.jpg')).toEqual(
      expect.arrayContaining(['/tmp/run/a.png', '/tmp/run/b.jpg']),
    );
    expect(pathsFor("python3 - <<'PY'\nimg.save('/tmp/plot.png')\nPY")).toContain('/tmp/plot.png');
    expect(pathsFor('shoot ~/shots/a.png')).toContain(portable(path.join(os.homedir(), 'shots/a.png')));
  });

  it('resolves relative paths against cd targets and the reported working directory', () => {
    expect(pathsFor('cd web && node shoot.mjs home.png')).toContain('/work/web/home.png');
    expect(pathsFor('node shoot.mjs home.png', '', '/work', { cwd: '/other' })).toContain('/other/home.png');
  });

  it('reads paths the command prints', () => {
    expect(pathsFor('node shoot.mjs', 'saved: /tmp/a.png')).toContain('/tmp/a.png');
    expect(pathsFor('node shoot.mjs', '{"path":"/tmp/b.png","ok":true}')).toContain('/tmp/b.png');
    expect(pathsFor('node shoot.mjs', 'Wrote /Users/me/Application Support/c.jpg')).toContain(
      '/Users/me/Application Support/c.jpg',
    );
  });

  it('ignores patterns, unknown variables, background runs and tools that are not commands', () => {
    expect(pathsFor('ls *.png $UNKNOWN/a.png frame_{1,2}.png')).toEqual([]);
    expect(pathsFor('shoot /tmp/a.png', '', '/work', { run_in_background: true })).toEqual([]);
    expect(readCommandImageScope('Read', { file_path: '/tmp/a.png', command: 'x a.png' })).toBeUndefined();
    expect(pathsFor('pnpm test', 'all good')).toEqual([]);
  });

  it('recognizes an ACP command only by its execute kind', () => {
    expect(readCommandImageScope('Run npm test', { command: 'shoot /tmp/a.png' }, 'execute')?.paths).toEqual(['/tmp/a.png']);
    expect(readCommandImageScope('execute', { command: 'shoot /tmp/a.png' }, 'Execute')?.paths).toEqual(['/tmp/a.png']);
    expect(readCommandImageScope('Run npm test', { command: 'shoot /tmp/a.png' }, 'read')).toBeUndefined();
    expect(readCommandImageScope('execute', { command: 'shoot /tmp/a.png' }, 'read')).toBeUndefined();
    expect(readCommandImageScope('Bash', { command: 'shoot /tmp/a.png' }, 'read')).toBeUndefined();
    expect(readCommandImageScope('execute', { command: 'shoot /tmp/a.png' })).toBeUndefined();
  });

  it('reads ACP execute command inputs, title fallbacks and output, and skips daemon commands', () => {
    for (const input of [
      { CommandLine: 'python render.py /tmp/a.png', WaitMsBeforeAsync: 10000 },
      { commandLine: 'shoot /tmp/a.png' },
      { command_line: 'shoot /tmp/a.png' },
    ]) {
      expect(readCommandImageScope('Run command', input, 'execute')?.paths).toEqual(['/tmp/a.png']);
    }
    expect(readCommandImageScope('shoot /tmp/b.png', {}, 'execute')?.paths).toEqual(['/tmp/b.png']);
    const empty = readCommandImageScope('Run command', {}, 'execute');
    expect(empty).toEqual({ paths: [], dirs: [] });
    expect(commandImageSource(empty!, 'saved /tmp/c.png', STARTED_AT)?.paths).toEqual(['/tmp/c.png']);
    expect(readCommandImageScope('Run server', { command: 'pnpm dev /tmp/a.png', IsDaemon: true }, 'execute')).toBeUndefined();
    expect(readCommandImageScope('Run server', { CommandLine: 'pnpm dev /tmp/a.png', IsDaemon: true }, 'execute')).toBeUndefined();
  });

  it('stays bounded on huge output', () => {
    const output = Array.from({ length: 20_000 }, (_, index) => `/tmp/frame-${index}.png "`).join('\n');
    const started = performance.now();
    expect(pathsFor('node frames.mjs', '/a'.repeat(32_000))).toEqual([]);
    expect(pathsFor('node frames.mjs', '\\"x'.repeat(21_000))).toEqual([]);
    expect(pathsFor('node frames.mjs', output).length).toBeLessThanOrEqual(60);
    expect(performance.now() - started).toBeLessThan(2_000);
  });
});

describe('Windows command image paths (platform-specific)', () => {
  it('keeps raw backslash, drive and UNC candidates on Windows while preserving POSIX unescaping', () => {
    const cases = [
      ['python .\\out\\chart.png', '.\\out\\chart.png', '.outchart.png'],
      ['python out\\chart.png', 'out\\chart.png', 'outchart.png'],
      ['python save.py C:\\tmp\\shot\\a.png', 'C:\\tmp\\shot\\a.png', 'C:tmpshota.png'],
      ['python save.py "\\\\server\\share\\pics\\a.png"', '\\\\server\\share\\pics\\a.png', '\\server\\share\\pics\\a.png'],
    ] as const;
    for (const [command, windows, posix] of cases) {
      const paths = readCommandImageScope('PowerShell', { command })?.paths ?? [];
      expect(paths).toContain(process.platform === 'win32' ? windows : posix);
    }
    expect(readCommandImageScope('PowerShell', { command: 'python .\\out\\chart.png' })?.paths).toEqual(
      process.platform === 'win32' ? ['.\\out\\chart.png', '.outchart.png'] : ['.outchart.png'],
    );
    expect(readCommandImageScope('PowerShell', { command: 'python out\\chart.png' })?.paths).toEqual(
      process.platform === 'win32' ? ['out\\chart.png', 'outchart.png'] : ['outchart.png'],
    );
    expect(pathsFor('shoot My\\ Pictures/a.png')).toContain('/work/My Pictures/a.png');
  });

  it.each([
    ['outputs/images\\chart.png', 'outputs/imageschart.png'],
    ['./out\\a.png', './outa.png'],
    ['D:/data/out\\a.png', 'D:/data/outa.png'],
  ])('reads %s with mixed separators only on Windows', (mixed, posix) => {
    const command = readCommandImageScope('PowerShell', { command: `python save.py --out=${mixed}` });
    const printed = commandImageSource({ paths: [], dirs: [] }, `saved ${mixed}`, STARTED_AT);
    for (const paths of [command?.paths ?? [], printed?.paths ?? []]) {
      expect(paths).toContain(posix);
      if (process.platform === 'win32') expect(paths).toContain(mixed);
      else expect(paths).not.toContain(mixed);
    }
  });

  it('resolves a cd target with mixed separators by platform', () => {
    expect(pathsFor('cd outputs/images\\sub && shoot a.png')).toContain(
      process.platform === 'win32' ? '/work/outputs/images/sub/a.png' : '/work/outputs/imagessub/a.png',
    );
  });

  it('does not turn a slash-first cd target into a network path', () => {
    expect(readCommandImageScope('PowerShell', { command: 'cd /\\server\\share && shoot a.png' })?.dirs).toEqual(['/servershare']);
  });

  it('leaves paths written only with forward slashes unchanged', () => {
    expect(readCommandImageScope('Bash', { command: 'shoot out/a.png /tmp/b.png --force' })?.paths).toEqual(['out/a.png', '/tmp/b.png']);
  });

  it('expands ~\\ only with Windows host path semantics', () => {
    const command = 'python save.py ~\\Pictures\\a.png';
    const paths = readCommandImageScope('PowerShell', { command })?.paths ?? [];
    if (process.platform === 'win32') {
      expect(paths).toContain(`${os.homedir()}\\Pictures\\a.png`);
    } else {
      expect(paths).toEqual(['~Picturesa.png']);
    }
  });

  it('reads a drive path with spaces followed by output text', () => {
    const drivePath = 'C:\\Users\\me\\My Pictures\\a.png';
    const scope = readCommandImageScope('PowerShell', { command: 'python save.py' });
    const source = scope && commandImageSource(scope, `saved ${drivePath} (1.2 MB)`, STARTED_AT);
    if (process.platform === 'win32') {
      expect(source?.paths).toContain(drivePath);
    } else {
      expect(source?.paths).not.toContain(drivePath);
    }
  });

  it.each([
    ['a JSON drive path', 'python save.py', JSON.stringify({ path: 'C:\\tmp\\shot\\a.png' }), 'C:\\\\tmp\\\\shot\\\\a.png'],
    ['a double-backslash drive path in the command', 'python save.py "C:\\\\tmp\\\\shot\\\\a.png"', '', 'C:\\\\tmp\\\\shot\\\\a.png'],
    ['an unquoted UNC path', 'shoot b.png', 'see \\\\server\\share\\a.png now', 'b.png'],
    ['a UNC option value', 'shoot b.png', 'file=\\\\server\\share\\a.png', 'b.png'],
    ['a quoted UNC path', 'shoot b.png', 'see "\\\\server\\share\\a.png" now', 'b.png'],
    ['a printed URL', 'shoot b.png', 'see https://cindy-test.invalid/x/a.png now', 'b.png'],
    ['a printed URL with a backslash', 'shoot b.png', 'see https://cindy-test.invalid/x\\a.png now', 'b.png'],
    ['a slash-first network path with a backslash', 'shoot //server/share\\a.png b.png', 'see //server/share\\a.png', 'b.png'],
    ['a URL in the command', 'curl https://cindy-test.invalid/x/a.png -o a.png', '', 'a.png'],
  ])('does not derive a Windows network path from %s', (_name, command, output, expected) => {
    const scope = readCommandImageScope('PowerShell', { command });
    const paths = (scope && commandImageSource(scope, output, STARTED_AT))?.paths ?? [];
    expect(paths).toContain(expected);
    if (process.platform === 'win32') expect(paths.filter((value) => /^[\\/]{2}/.test(value))).toEqual([]);
  });

  it.each([
    ['cd ..\\..', '/work/a.png', '/work/a/b/..../a.png'],
    ['cd .\\out\\..', '/work/a/b/a.png', '/work/a/b/.out../a.png'],
    ['cd .\\out\\', '/work/a/b/out/a.png', '/work/a/b/.out /a.png'],
  ])('resolves the whole target of %s', (command, windows, posix) => {
    const expected = process.platform === 'win32' ? windows : posix;
    expect(pathsFor(`${command} && shoot a.png`, '', '/work/a/b')).toEqual([...new Set(['/work/a/b/a.png', expected])]);
  });

  it('resolves backslash cd targets and relative paths by platform', () => {
    const workdir = path.resolve('/work');
    const itemsFor = (command: string) => {
      const scope = readCommandImageScope('PowerShell', { command });
      const source = scope && commandImageSource(scope, '', STARTED_AT);
      return source ? commandImageItems(source, workdir).map((item) => portable(item.path ?? '')) : [];
    };
    expect(itemsFor('cd My\\ Dir && shoot a.png')).toContain(portable(path.resolve(workdir, 'My Dir', 'a.png')));
    expect(itemsFor('cd .\\out && shoot a.png')).toContain(
      portable(path.resolve(workdir, process.platform === 'win32' ? '.\\out' : '.out', 'a.png')),
    );
    expect(itemsFor('cd .\\out && cd ..\\img && shoot a.png')).toContain(
      process.platform === 'win32'
        ? portable(path.resolve(workdir, 'img', 'a.png'))
        : portable(path.resolve(workdir, '.out', '..img', 'a.png')),
    );
    expect(pathsFor('python .\\out\\chart.png', '', workdir)).toContain(
      portable(path.resolve(workdir, process.platform === 'win32' ? '.\\out\\chart.png' : '.outchart.png')),
    );
  });

  it('handles a Windows path after noisy image-like tokens by platform', () => {
    const want = 'C:\\Users\\me\\My Pictures\\a.png';
    const noise = Array.from({ length: 59 }, (_, index) => `noise-${index}.png`).join(' ');
    const scope = readCommandImageScope('PowerShell', { command: 'python save.py' });
    const source = scope && commandImageSource(scope, `${noise} ${want}`, STARTED_AT);
    if (process.platform === 'win32') {
      expect(source?.paths).toContain(want);
    } else {
      expect(source?.paths).not.toContain(want);
    }
  });

  it('keeps My Pic.png within the 60-path cap on every platform', () => {
    const workdir = path.resolve('/work');
    const noise = Array.from({ length: 59 }, (_, index) => `noise-${index}.png`).join(' ');
    const paths = pathsFor(`shoot ${noise} My\\ Pic.png`, '', workdir);
    expect(paths).toHaveLength(60);
    expect(paths).toContain(portable(path.resolve(workdir, 'My Pic.png')));
    expect(paths).not.toContain(portable(path.resolve(workdir, 'My\\ Pic.png')));
  });

  it('maps Git Bash drive paths in command arguments only on Windows', () => {
    const expected = process.platform === 'win32' ? '/Users/me/My Pictures/a.png' : '/c/Users/me/My Pictures/a.png';
    expect(pathsFor('python save.py "/c/Users/me/My Pictures/a.png"')).toContain(expected);
    expect(pathsFor('python save.py /c/Users/me/a.png')).toContain(
      process.platform === 'win32' ? '/Users/me/a.png' : '/c/Users/me/a.png',
    );
  });

  it('maps Git Bash drive cd directories only on Windows', () => {
    const expected = process.platform === 'win32' ? '/Users/me/My Dir/a.png' : '/c/Users/me/My Dir/a.png';
    expect(pathsFor('cd "/c/Users/me/My Dir" && shoot a.png')).toContain(expected);
  });

  it('does not treat abc:\\dir\\a.png as a relative Windows path', () => {
    const paths = readCommandImageScope('PowerShell', { command: 'python save.py abc:\\dir\\a.png' })?.paths ?? [];
    expect(paths).not.toContain('abc:\\dir\\a.png');
  });

  it('does not backtrack catastrophically on 64 KB of backslashes and spaces', () => {
    const output = '\\ '.repeat(32_768);
    const started = performance.now();
    expect(pathsFor('node frame.mjs', output)).toEqual([]);
    expect(performance.now() - started).toBeLessThan(2_000);
  });
});

describe('images generated by a command step', () => {
  let dir: string;
  const ingestMedia = vi.fn(async ({ buffer }: { buffer: Buffer }) => ({
    url: `cindy-media://blobs/${buffer.length.toString(16).padStart(64, '0')}.png`,
  }));
  const shrinkCommandImage = vi.fn(async (): Promise<{ bytes: Buffer; contentType: string } | null> => null);
  const materialize = createToolProcessMedia({
    shrinkCommandImage,
    ingestMedia: ingestMedia as never,
    materializeSshRemoteMedia: vi.fn(async () => { throw new Error('unexpected remote read'); }) as never,
  });
  const write = async (name: string, modifiedAt: number, extra = 0) => {
    const file = path.join(dir, name);
    await fs.writeFile(file, Buffer.concat([PNG, Buffer.alloc(extra)]));
    await fs.utimes(file, modifiedAt / 1000, modifiedAt / 1000);
    return file;
  };
  const items = (files: string[]) => files.map((file) => ({ kind: 'image' as const, path: file, createdAfter: STARTED_AT }));

  beforeEach(async () => {
    ingestMedia.mockClear();
    shrinkCommandImage.mockClear();
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'command-images-'));
  });
  afterEach(() => fs.rm(dir, { recursive: true, force: true }));

  it('stores only images written after the step started', async () => {
    const files = [
      await write('old.png', STARTED_AT - 1_000),
      await write('new.png', STARTED_AT + 1_000, 1),
      path.join(dir, 'missing.png'),
    ];
    await fs.writeFile(path.join(dir, 'fake.png'), 'not an image');
    const refs = await materialize(items([...files, path.join(dir, 'fake.png'), dir]), {} as LedgerDb, () => {});
    expect(refs).toHaveLength(1);
    expect(ingestMedia).toHaveBeenCalledTimes(1);
    expect(ingestMedia.mock.calls[0]![0].buffer).toHaveLength(PNG.length + 1);
  });

  it('stores a smaller preview of a command image and leaves other tool images untouched', async () => {
    const file = await write('large.png', STARTED_AT + 1_000, 50);
    const small = Buffer.concat([PNG, Buffer.alloc(3)]);
    shrinkCommandImage.mockResolvedValueOnce({ bytes: small, contentType: 'image/jpeg' });
    const refs = await materialize([...items([file]), { kind: 'image', path: file }], {} as LedgerDb, () => {});
    expect(refs.map((ref) => ref.source)).toEqual(['command', undefined]);
    expect(shrinkCommandImage).toHaveBeenCalledTimes(1);
    expect(ingestMedia.mock.calls.map(([params]) => params)).toEqual([
      expect.objectContaining({ buffer: small, mimeType: 'image/jpeg' }),
      expect.objectContaining({ mimeType: 'image/png' }),
    ]);
    expect(ingestMedia.mock.calls[1]![0].buffer).toHaveLength(PNG.length + 50);
  });

  it('keeps the first six images and never treats an SSH path as a local file', async () => {
    const files: string[] = [];
    for (let index = 0; index < 8; index += 1) files.push(await write(`${index}.png`, STARTED_AT + 1_000, index));
    expect(await materialize(items(files), {} as LedgerDb, () => {})).toHaveLength(6);
    ingestMedia.mockClear();
    expect(await materialize(items(files), {} as LedgerDb, () => {}, { workdir: dir, remoteHostId: 'ssh' })).toEqual([]);
    expect(ingestMedia).not.toHaveBeenCalled();
  });
});

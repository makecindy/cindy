import { beforeEach, describe, expect, it, vi } from 'vitest';

const touched = vi.hoisted(() => [] as string[]);

vi.mock('node:path', async (importOriginal) => {
  const { win32 } = await importOriginal<typeof import('node:path')>();
  return { ...win32, default: win32 };
});

vi.mock('node:fs', async (importOriginal) => {
  const original = await importOriginal<typeof import('node:fs')>();
  const record = (name: string) => (target: unknown) => {
    touched.push(`${name} ${String(target)}`);
    throw Object.assign(new Error('missing'), { code: 'ENOENT' });
  };
  const recordAsync = (name: string) => async (target: unknown) => record(name)(target);
  const promises = {
    ...original.promises,
    stat: recordAsync('stat'),
    lstat: recordAsync('lstat'),
    open: recordAsync('open'),
    access: recordAsync('access'),
    readdir: recordAsync('readdir'),
    readFile: recordAsync('readFile'),
    realpath: recordAsync('realpath'),
  };
  const fs = {
    ...original,
    promises,
    statSync: record('statSync'),
    existsSync: (target: unknown) => {
      touched.push(`existsSync ${String(target)}`);
      return false;
    },
    readdirSync: record('readdirSync'),
    createReadStream: record('createReadStream'),
  };
  return { ...fs, default: fs };
});
vi.mock('node:fs/promises', async () => {
  const { promises } = await import('node:fs');
  return { ...promises, default: promises };
});

vi.mock('electron', () => ({
  app: { getPath: () => 'C:\\Users\\me\\AppData', isPackaged: false, on: vi.fn() },
  protocol: { handle: vi.fn(), registerSchemesAsPrivileged: vi.fn() },
}));
vi.mock('../filePathPolicy', () => ({
  getSensitiveMediaBlocklist: () => [],
  isPathAllowedAgainst: () => true,
}));

vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
vi.spyOn(process, 'cwd').mockReturnValue('D:\\app');

const { protocol } = await import('electron');
const { resolveWorkspacePath, resolveWorkspacePathBatch, _clearResolveCache } = await import('../pathResolver');
const { registerAudioFileProtocolHandler } = await import('../audioFileProtocol');
const { registerLocalFileProtocolHandler } = await import('../localFileProtocol');
const { registerImageProtocolHandler } = await import('../imageProtocol');
const { registerVideoProtocolHandler } = await import('../videoProtocol');
const { NETWORK_FILE_KEY_PARAM, readNetworkFileKeyFromArgv } = await import('../../shared/networkPath');
const { networkFileKey, networkFileKeyArguments } = await import('../networkFileKey');

registerAudioFileProtocolHandler();
registerLocalFileProtocolHandler();
registerImageProtocolHandler();
registerVideoProtocolHandler();
const handlers = new Map(
  vi.mocked(protocol.handle).mock.calls.map(([scheme, handler]) => [scheme, handler]),
);
const load = (url: string) => handlers.get(new URL(url).protocol.slice(0, -1))!(new Request(url)) as Promise<Response>;

const SHARE_SPELLINGS = [
  '//nas/share/a.EXT',
  '\\\\nas\\share\\a.EXT',
  '/\\nas/share\\a.EXT',
  '\\/nas\\share/a.EXT',
  '//?/UNC/nas/share/a.EXT',
  '\\\\?\\UNC\\nas\\share\\a.EXT',
  '//./UNC/nas/share/a.EXT',
  '\\\\.\\unc\\nas\\share\\a.EXT',
  '\\??\\UNC\\nas\\share\\a.EXT',
  '/??/UNC/nas/share/a.EXT',
  '//?/GLOBALROOT/Device/Mup/nas/share/a.EXT',
  '//na%73/share/a.EXT',
];

beforeEach(() => {
  touched.length = 0;
  _clearResolveCache();
});

describe('Windows network shares while a message is displayed', () => {
  it.each(SHARE_SPELLINGS)('never touches %s for a media URL', async (spelling) => {
    for (const [scheme, ext] of [['xdt-file', 'png'], ['xdt-file', 'mp4'], ['xdt-audio', 'mp3'], ['xdt-image', 'png'], ['xdt-video', 'mp4']]) {
      const target = spelling.replace('EXT', ext!);
      for (const url of [
        `${scheme}://local/?path=${encodeURIComponent(target)}`,
        `${scheme}://local/?path=${encodeURIComponent(target)}&${NETWORK_FILE_KEY_PARAM}=guess`,
        `${scheme}:///${encodeURIComponent(target)}`,
      ]) {
        expect((await load(url)).ok).toBe(false);
      }
    }
    expect(touched).toEqual([]);
  });

  it.each([
    ...SHARE_SPELLINGS,
    '%5C%5Cnas%5Cshare%5Ca.EXT',
    '%2F%2Fnas%2Fshare%2Fa.EXT',
    '/%5Cnas/share/a.EXT',
  ])('never touches %s when message links are checked', async (spelling) => {
    const href = spelling.replace('EXT', 'txt');
    await expect(resolveWorkspacePathBatch([href], 'C:\\proj')).resolves.toEqual({
      [href]: { status: 'none', candidates: [] },
    });
    expect(touched).toEqual([]);
  });

  it.each([
    ['//nas/share/task', '//NAS/Share/a.txt', true],
    ['\\\\nas\\share\\task', '//nas/share/other/a.txt', true],
    ['//nas/share/task', '\\\\?\\UNC\\nas\\share\\a.txt', true],
    ['//nas/share/task', '//nas/share2/a.txt', false],
    ['//nas/share/task', '//nas/other/a.txt', false],
    ['//nas/share/task', '//nas2/share/a.txt', false],
    ['//nas/share/task', '//?/UNC/nas/share/../../nas2/share/a.txt', false],
  ])('with the task in %s, checking %s reads the share: %s', async (workingDir, href, reads) => {
    await resolveWorkspacePathBatch([href], workingDir);
    expect(touched.length > 0).toBe(reads);
  });

  it.each(['share%20data', 'share%2Fdata', 'share%5Cdata', 'share%25data'])('with the task on the share named %s, reads only links that decode to it', async (share) => {
    const workingDir = `//nas/${share}/task`;
    await resolveWorkspacePathBatch([`//nas/${share}/a.txt`, `//nas/${share.replace('%', '%2525')}/a.txt`], workingDir);
    expect(touched).toEqual([]);
    await resolveWorkspacePathBatch([`//nas/${share.replace('%', '%25')}/a.txt`], workingDir);
    expect(touched).toEqual([`stat //nas/${share}/a.txt`]);
  });

  it('still reads a share when the user opens the link', async () => {
    await resolveWorkspacePath('//nas/share/a.txt', 'C:\\proj');
    expect(touched).toEqual(['stat //nas/share/a.txt']);
  });

  it('checks the path policy before reading any file status', async () => {
    const options = { isPathAllowed: () => false };
    await resolveWorkspacePath('C:\\blocked\\a.txt', 'C:\\proj', options);
    await resolveWorkspacePathBatch(['C:\\blocked\\a.txt'], 'C:\\proj', options);
    expect(touched).toEqual([]);
  });

  it.each([['xdt-file', 'a.png'], ['xdt-audio', 'a.mp3']])('loads a share through %s only with the key issued to the app', async (scheme, name) => {
    await load(`${scheme}://local/?path=${encodeURIComponent(`//nas/share/${name}`)}&${NETWORK_FILE_KEY_PARAM}=${networkFileKey}`);
    expect(touched).toEqual([`realpath \\\\nas\\share\\${name}`]);
  });

  it.each([
    'xdt-file://local/?path=C:/pics/a.png&path=//nas/share/b.png',
    'xdt-file://local/?path=C:/pics/a.png&path=C:/pics/b.png',
    'xdt-file:///C:/pics/a.png?path=C:/pics/b.png',
    'xdt-audio://local/?path=C:/pics/a.mp3&path=C:/pics/b.mp3',
  ])('refuses %s because it names two files', async (url) => {
    expect((await load(`${url}&${NETWORK_FILE_KEY_PARAM}=${networkFileKey}`)).ok).toBe(false);
    expect(touched).toEqual([]);
  });

  it.each([
    ['xdt-file://local/?path=%2F%2Fnas%2Fshare%2Fphoto%2520final.png', '//nas/share/photo%20final.png'],
    ['xdt-file://local/?path=%2F%2Fnas%2Fshare%2Fa%252Fb.png', '//nas/share/a%2Fb.png'],
    ['xdt-file://nas/share/a.png?path=C:/pics/safe.png', 'C:/pics/safe.png'],
    ['xdt-file://local/?path=/\t/nas/share/a.png', '//nas/share/a.png'],
    ['xdt-audio://local/?path=//nas/share/a%2520b.mp3#path=C:/x.mp3', '//nas/share/a%20b.mp3'],
  ])('takes the same path from %s as the message view', async (url, expected) => {
    const { localMediaUrlPaths } = await import('../../shared/localMediaUrl');
    expect(localMediaUrlPaths(url)).toEqual([expected]);
    const [address, hash] = url.split('#');
    await load(`${address}&${NETWORK_FILE_KEY_PARAM}=${networkFileKey}${hash ? `#${hash}` : ''}`);
    expect(touched).toEqual([`realpath ${expected.replace(/\//g, '\\')}`]);
  });

  describe.each([['tab', '\t'], ['line feed', '\n'], ['carriage return', '\r']])('with a %s in the address', (_name, char) => {
    const encoded = encodeURIComponent(char);

    it.each([
      `/${char}/nas/share/a.EXT`,
      `${char}//nas/share/a.EXT`,
      `/${char}${char}/nas/share/a.EXT`,
      `//${char}nas/sh${char}are/a.EXT`,
      `\\${char}\\nas\\share\\a.EXT`,
      `/%2${char}Fnas/share/a.EXT`,
      `/${char}/?/UNC/nas/share/a.EXT`,
    ])('never touches %j once the character is dropped', async (spelling) => {
      for (const [scheme, ext] of [['xdt-file', 'png'], ['xdt-file', 'mp4'], ['xdt-audio', 'mp3']]) {
        const target = spelling.replace('EXT', ext!);
        for (const url of [
          `${scheme}://local/?path=${target}`,
          `${scheme}://local/?pa${char}th=${target}&${NETWORK_FILE_KEY_PARAM}=guess`,
        ]) {
          expect((await load(url)).status).toBe(403);
        }
      }
      expect(touched).toEqual([]);
    });

    it('never takes a path without a drive for a share when the character is encoded', async () => {
      expect((await load(`xdt-file://local/?path=/${encoded}/nas/share/a.png`)).status).toBe(403);
      expect(touched).toEqual([]);
      await load(`xdt-audio://local/?path=/${encoded}/nas/share/a.mp3`);
      expect(touched).toEqual([`realpath D:\\${char}\\nas\\share\\a.mp3`]);
    });

    it('keeps an encoded character as part of a local path', async () => {
      await load(`xdt-file://local/?path=C:/${encoded}/nas/share/a.png`);
      expect(touched).toEqual([`realpath C:\\${char}\\nas\\share\\a.png`]);
    });

    it('never reads a share when message links are checked', async () => {
      await resolveWorkspacePathBatch([
        `/${char}/nas/share/a.txt`, `/${encoded}/nas/share/a.txt`, `${char}//nas/share/a.txt`, `//${char}nas/share/a.txt`,
      ], 'C:\\proj');
      expect(touched.filter((entry) => / (?:[\\/]{2}|[\\/]\?\?[\\/])/.test(entry))).toEqual([]);
    });
  });

  it('keeps the key out of logged page errors', async () => {
    const { formatRendererConsoleMessage } = await import('../rendererConsoleMessage');
    const url = `xdt-file://local/?path=%2F%2Fnas%2Fshare%2Fa.png&${NETWORK_FILE_KEY_PARAM}=${networkFileKey}`;
    const line = formatRendererConsoleMessage({ sourceId: url, lineNumber: 0, message: `Failed to load ${url}&v=1 (404)` });
    expect(line).toBe('xdt-file://local/?path=%2F%2Fnas%2Fshare%2Fa.png:0 Failed to load xdt-file://local/?path=%2F%2Fnas%2Fshare%2Fa.png&v=1 (404)');
  });

  it('keeps file names that contain the parameter name in logged page errors', async () => {
    const { formatRendererConsoleMessage } = await import('../rendererConsoleMessage');
    const name = '//nas/share/photo&network-key=blue.png';
    const url = `xdt-file://local/?path=a&${NETWORK_FILE_KEY_PARAM}=${networkFileKey}`;
    expect(formatRendererConsoleMessage({
      sourceId: name, lineNumber: 3, message: `${name} from ${url}&v=1, ${encodeURIComponent(url)}`,
    })).toBe(`${name}:3 ${name} from xdt-file://local/?path=a&v=1, ${encodeURIComponent('xdt-file://local/?path=a')}`);
  });

  it('hands the key to app windows through their startup arguments', () => {
    expect(readNetworkFileKeyFromArgv(['electron', ...networkFileKeyArguments()])).toBe(networkFileKey);
    expect(readNetworkFileKeyFromArgv(['electron'])).toBe('');
  });

  it.each(['C:\\pics\\a.png', '//?/C:/pics/a.png'])('keeps loading the local file %s', async (target) => {
    await load(`xdt-file://local/?path=${encodeURIComponent(target)}`);
    expect(touched).toHaveLength(1);
  });
});

it('skips batch probes above the share root', async () => {
  await resolveWorkspacePathBatch([
    '//nas/share/../../nas2/share/a.txt',
    '\\\\nas\\share\\..\\b.txt',
    '//nas/share/%2e%2e/c.txt',
    '//nas/share/task\\.././..\\d.txt',
    '../../e.txt',
  ], '//nas/share/task');
  expect(touched).toEqual([]);
});

it('allows batch probes returning to the share root', async () => {
  const href = '//nas/share/task/../img/a.txt';
  await resolveWorkspacePathBatch([href], '//nas/share/task');
  expect(touched).toEqual(['stat ' + href]);
});

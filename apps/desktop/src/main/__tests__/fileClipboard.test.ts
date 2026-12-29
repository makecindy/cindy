import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ execFile: vi.fn(), writeBuffer: vi.fn() }));

vi.mock('electron', () => ({ clipboard: { writeBuffer: h.writeBuffer } }));
vi.mock('node:child_process', () => ({ execFile: h.execFile }));

import {
  copyFileToClipboardLinux,
  copyFileToClipboardMacOS,
  copyFileToClipboardWindows,
} from '../fileClipboard.js';

type ExecCall = [string, string[], { env?: NodeJS.ProcessEnv }, (error: Error | null) => void];

const NAMES = [
  'report.pdf',
  'my report.pdf',
  '季度 报告.pdf',
  'report [final].pdf',
  "John's report.pdf",
  'John\u2018s report.pdf',
  'John\u2019s report.pdf',
  'John\u201as report.pdf',
  'John\u201bs report.pdf',
];

beforeEach(() => {
  h.writeBuffer.mockReset();
  h.execFile.mockReset().mockImplementation((...call: ExecCall) => call[3](null));
});

describe('copyFileToClipboardWindows', () => {
  it.each(NAMES)('按字面路径复制 %s', async (name) => {
    const target = `C:\\Users\\me\\${name}`;
    await copyFileToClipboardWindows('C:\\plain.txt');
    await copyFileToClipboardWindows(target);
    const [[, plainArgs], [file, args, options]] = h.execFile.mock.calls as ExecCall[];
    expect(file).toBe('powershell');
    expect(args).toEqual(plainArgs);
    const variable = /Set-Clipboard -LiteralPath \$env:(\w+)$/.exec(args.at(-1)!)?.[1];
    expect(variable).toBeDefined();
    expect(options.env).toEqual({ ...process.env, [variable!]: target });
    expect(options).toMatchObject({ windowsHide: true, timeout: 10_000 });
  });

  it('PowerShell 失败时返回错误', async () => {
    h.execFile.mockImplementation((...call: ExecCall) => call[3](new Error('copy failed')));
    await expect(copyFileToClipboardWindows('C:\\plain.txt')).rejects.toThrow('copy failed');
  });
});

it.each(NAMES)('macOS 把 %s 作为独立参数传入，不改环境变量', async (name) => {
  await copyFileToClipboardMacOS(`/Users/me/${name}`);
  const [file, args, options] = h.execFile.mock.calls[0] as ExecCall;
  expect(file).toBe('osascript');
  expect(args.at(-1)).toBe(`/Users/me/${name}`);
  expect(args.slice(0, -1).join('\n')).not.toContain(name);
  expect(options.env).toBeUndefined();
});

it.each(NAMES)('Linux 把 %s 写成 URI 列表', async (name) => {
  await copyFileToClipboardLinux(`/home/me/${name}`);
  expect(h.execFile).not.toHaveBeenCalled();
  const [format, data] = h.writeBuffer.mock.calls[0] as [string, Buffer];
  expect(format).toBe('text/uri-list');
  expect(decodeURIComponent(data.toString('utf8'))).toBe(`file:///home/me/${name}\r\n`);
});

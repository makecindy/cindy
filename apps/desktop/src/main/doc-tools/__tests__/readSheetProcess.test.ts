import { randomBytes } from 'node:crypto';
import { fork as forkChildProcess, type ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { pathToFileURL } from 'node:url';

// eslint-disable-next-line no-restricted-imports -- tests spy on the Electron utilityProcess fork boundary.
import { utilityProcess } from 'electron';
import ExcelJS from 'exceljs';
import JSZip from 'jszip';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { ReadXlsxSheetInput } from '@cindy/mcps';

import {
  createReadXlsxSheetExecutor,
  type ReadSheetProcessChildLike,
} from '../readSheetProcessCore.js';
import {
  parseReadSheetProcessRequest,
  parseReadSheetProcessResponse,
  type ReadSheetProcessFailure,
} from '../readSheetProcessProtocol.js';
import { readXlsxSheet } from '../readSheetProcess.js';
import { respondToReadSheetProcessRequest } from '../readSheetUtilityProcess.js';

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

class FakeChild extends EventEmitter {
  posted: unknown[] = [];
  killCalls = 0;
  stderr: PassThrough | null;
  respond: ((message: unknown) => void) | null = null;

  constructor(mode: 'respond' | 'silent' = 'respond', withStderr = true) {
    super();
    this.stderr = withStderr ? new PassThrough() : null;
    if (mode === 'respond') {
      this.respond = (message) => {
        void respondToReadSheetProcessRequest(message).then((response) => {
          if (response && this.killCalls === 0) this.emit('message', response);
        });
      };
    }
  }

  postMessage(message: unknown): void {
    this.posted.push(message);
    this.respond?.(message);
  }

  kill(): boolean {
    this.killCalls += 1;
    return true;
  }

  crash(code: number, stderrText: string): void {
    if (stderrText) this.stderr?.write(stderrText);
    this.stderr?.end();
    this.emit('exit', code);
  }
}

function asChild(child: FakeChild): ReadSheetProcessChildLike {
  return child as unknown as ReadSheetProcessChildLike;
}

const tsxLoader = createRequire(import.meta.url).resolve('tsx');
const tsxLoaderSpecifier = pathToFileURL(tsxLoader).href;
const utilityEntry = path.resolve(process.cwd(), 'src/main/doc-tools/readSheetUtilityProcess.ts');

function toNodeChild(child: ChildProcess): ReadSheetProcessChildLike {
  const emitter = new EventEmitter();
  child.on('message', (message) => emitter.emit('message', message));
  child.on('error', (error) => emitter.emit('error', error));
  child.on('exit', (code, signal) => emitter.emit('exit', code ?? (signal ? 1 : 0)));
  const wrapper = {
    postMessage(message: unknown) {
      child.send(message as never);
    },
    on(event: 'message' | 'exit' | 'error', listener: (...args: unknown[]) => void) {
      emitter.on(event, listener);
    },
    kill() {
      return child.kill();
    },
    stderr: child.stderr,
  };
  return wrapper as unknown as ReadSheetProcessChildLike;
}

function realChildFork(execArgv: string[]) {
  return () => {
    const env: NodeJS.ProcessEnv = {};
    for (const key of ['PATH', 'SystemRoot', 'WINDIR', 'TEMP', 'TMP', 'TMPDIR', 'LANG', 'LC_ALL'] as const) {
      if (process.env[key] !== undefined) env[key] = process.env[key];
    }
    env.CINDY_READ_SHEET_NODE_IPC = '1';
    const child = forkChildProcess(utilityEntry, [], {
      cwd: os.tmpdir(),
      env,
      execArgv: ['--import', tsxLoaderSpecifier, ...execArgv],
      serialization: 'advanced',
      stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
    });
    return toNodeChild(child);
  };
}

async function buildSampleWorkbook(): Promise<Buffer> {
  const workbook = new ExcelJS.Workbook();
  const jan = workbook.addWorksheet('一月');
  jan.addRow(['一月', '区域', '数量']);
  jan.addRow(['华东', '上海', 12]);
  const feb = workbook.addWorksheet('二月');
  feb.addRow(['二月', '产品', '单价']);
  feb.addRow(['A001', '键盘', 299.5]);
  return Buffer.from(await workbook.xlsx.writeBuffer());
}

async function buildLargeWorkbook(rows: number, columns: number): Promise<Buffer> {
  const seed = new ExcelJS.Workbook();
  seed.addWorksheet('Sheet1').getCell('A1').value = 'seed';
  const zip = await JSZip.loadAsync(await seed.xlsx.writeBuffer());
  const columnNames: string[] = [];
  for (let column = 0; column < columns; column += 1) {
    let n = column + 1;
    let name = '';
    while (n > 0) {
      const remainder = (n - 1) % 26;
      name = String.fromCharCode(65 + remainder) + name;
      n = Math.floor((n - 1) / 26);
    }
    columnNames.push(name);
  }
  const parts: string[] = [
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
    '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>',
  ];
  for (let row = 1; row <= rows; row += 1) {
    parts.push(`<row r="${row}">`);
    for (let column = 0; column < columns; column += 1) {
      parts.push(`<c r="${columnNames[column]}${row}"><v>${row * 31 + column}</v></c>`);
    }
    parts.push('</row>');
  }
  parts.push('</sheetData></worksheet>');
  zip.file('xl/worksheets/sheet1.xml', parts.join(''));
  zip.file('xl/media/pad.bin', randomBytes(1_000_000));
  return Buffer.from(await zip.generateAsync({ type: 'arraybuffer', compression: 'DEFLATE' }));
}

function input(
  archive: Uint8Array,
  overrides: Partial<ReadXlsxSheetInput> = {},
): ReadXlsxSheetInput {
  return {
    archive,
    sheetSelector: undefined,
    startRow: 1,
    maxRows: 10,
    startColumn: 1,
    maxColumns: 10,
    timeoutMs: 5_000,
    ...overrides,
  };
}

function validRequest(): Record<string, unknown> {
  return {
    id: 1,
    archive: new Uint8Array([1, 2, 3]),
    jszipPath: '/pkg/jszip.js',
    exceljsPath: '/pkg/exceljs.js',
    sheetSelector: 'Sheet1',
    startRow: 1,
    maxRows: 10,
    startColumn: 1,
    maxColumns: 10,
  };
}

function expectRejection(promise: Promise<unknown>): Promise<unknown> {
  return promise.then(
    () => {
      throw new Error('expected rejection');
    },
    (error: unknown) => error,
  );
}

describe('read_sheet process protocol', () => {
  it('accepts only valid requests', () => {
    expect(parseReadSheetProcessRequest(validRequest())).not.toBeNull();
    expect(parseReadSheetProcessRequest({ ...validRequest(), sheetSelector: 2 })).not.toBeNull();
    expect(parseReadSheetProcessRequest({ ...validRequest(), sheetSelector: undefined })).not.toBeNull();

    const invalid: unknown[] = [
      null,
      [],
      { ...validRequest(), id: -1 },
      { ...validRequest(), id: 1.5 },
      { ...validRequest(), archive: new Uint8Array() },
      { ...validRequest(), archive: new ArrayBuffer(3) },
      { ...validRequest(), jszipPath: '' },
      { ...validRequest(), exceljsPath: 3 },
      { ...validRequest(), startRow: 0 },
      { ...validRequest(), maxRows: 0 },
      { ...validRequest(), startColumn: 0 },
      { ...validRequest(), maxColumns: 0 },
      { ...validRequest(), sheetSelector: 0 },
      { ...validRequest(), sheetSelector: 1.5 },
      { ...validRequest(), sheetSelector: null },
    ];
    for (const value of invalid) {
      expect(parseReadSheetProcessRequest(value), JSON.stringify(value)).toBeNull();
    }
  });

  it('accepts only valid result and failure responses', () => {
    expect(
      parseReadSheetProcessResponse({
        id: 2,
        ok: true,
        result: {
          rows: [['a', 1, true, null]],
          totalRows: 1,
          totalColumns: 4,
          startColumn: 1,
          endColumn: 4,
          sheetName: 'S',
          sheetNames: ['S'],
          unavailableFormulaCells: 0,
        },
      }),
    ).not.toBeNull();
    expect(
      parseReadSheetProcessResponse({
        id: 2,
        ok: true,
        result: { rows: [], totalRows: 0, totalColumns: 0, startColumn: 1, endColumn: 0 },
      }),
    ).not.toBeNull();
    expect(
      parseReadSheetProcessResponse({
        id: 2,
        ok: false,
        error: { code: 'SHEET_NOT_FOUND', message: 'missing', available: ['S'] },
      }),
    ).not.toBeNull();

    const invalid: unknown[] = [
      null,
      { id: 1.5, ok: false, error: { message: 'x' } },
      { id: 1, ok: false, error: { message: 3 } },
      { id: 1, ok: false, error: { message: 'x', available: [1] } },
      { id: 1, ok: false, error: { message: 'x', code: 7 } },
      { id: 1, ok: true, result: 'nope' },
      { id: 1, ok: true, result: { rows: 'not-rows', totalRows: 0, totalColumns: 0, startColumn: 1, endColumn: 0 } },
      { id: 1, ok: true, result: { rows: [[{}]], totalRows: 0, totalColumns: 0, startColumn: 1, endColumn: 0 } },
      { id: 1, ok: true, result: { rows: [], totalRows: -1, totalColumns: 0, startColumn: 1, endColumn: 0 } },
      { id: 1, ok: true, result: { rows: [], totalRows: 0, totalColumns: 0, startColumn: 0, endColumn: 0 } },
      { id: 1, ok: true, result: { rows: [], totalRows: 0, totalColumns: 0, startColumn: 1, endColumn: -1 } },
      { id: 1, ok: true, result: { rows: [], totalRows: 0, totalColumns: 0, startColumn: 1, endColumn: 0, sheetName: 4 } },
      { id: 1, ok: true, result: { rows: [], totalRows: 0, totalColumns: 0, startColumn: 1, endColumn: 0, sheetNames: [1] } },
      { id: 1, ok: true, result: { rows: [], totalRows: 0, totalColumns: 0, startColumn: 1, endColumn: 0, unavailableFormulaCells: -1 } },
    ];
    for (const value of invalid) {
      expect(parseReadSheetProcessResponse(value), JSON.stringify(value)).toBeNull();
    }
  });

  it('child entry answers parsed requests and reports load failures', async () => {
    expect(await respondToReadSheetProcessRequest({ id: 1 })).toEqual({
      id: 1,
      ok: false,
      error: { code: 'INTERNAL', message: '读取工作簿请求不合法' },
    });
    expect(await respondToReadSheetProcessRequest({ id: 7, archive: new Uint8Array() })).toEqual({
      id: 7,
      ok: false,
      error: { code: 'INTERNAL', message: '读取工作簿请求不合法' },
    });
    expect(await respondToReadSheetProcessRequest({ id: -1 })).toBeNull();
    expect(await respondToReadSheetProcessRequest(null)).toBeNull();

    const failed = await respondToReadSheetProcessRequest({
      ...validRequest(),
      jszipPath: '/nonexistent/jszip.js',
      exceljsPath: '/nonexistent/exceljs.js',
    });
    expect(failed).toMatchObject({
      id: 1,
      ok: false,
      error: { message: expect.stringContaining('Cannot find module') },
    });
  });
});

describe('read_sheet process executor', () => {
  it('rejects an invalid request with its request id instead of waiting for the timeout', async () => {
    const child = new FakeChild();
    const error = await expectRejection(
      createReadXlsxSheetExecutor(() => asChild(child))(input(new Uint8Array())),
    );
    expect(error).toMatchObject({ message: '读取工作簿请求不合法', code: 'INTERNAL' });
    expect(child.killCalls).toBe(1);
  });

  it('sends the archive window with resolved runtime package paths and kills the one-shot child', async () => {
    const buffer = await buildSampleWorkbook();
    const children: FakeChild[] = [];
    const executor = createReadXlsxSheetExecutor(() => {
      const child = new FakeChild();
      children.push(child);
      return asChild(child);
    });

    const result = await executor(
      input(new Uint8Array(buffer), {
        sheetSelector: '二月',
        startRow: 2,
        maxRows: 1,
        startColumn: 1,
        maxColumns: 2,
      }),
    );

    expect(result).toMatchObject({
      rows: [['A001', '键盘']],
      totalRows: 2,
      totalColumns: 3,
      startColumn: 1,
      endColumn: 2,
      sheetName: '二月',
      sheetNames: ['一月', '二月'],
    });
    expect(children).toHaveLength(1);
    expect(children[0].killCalls).toBe(1);
    expect(children[0].posted).toHaveLength(1);
    const posted = children[0].posted[0] as Record<string, unknown>;
    expect(posted.archive).toBeInstanceOf(Uint8Array);
    expect((posted.archive as Uint8Array).byteLength).toBe(buffer.byteLength);
    expect(String(posted.jszipPath)).toMatch(/jszip/);
    expect(String(posted.exceljsPath)).toMatch(/exceljs/);
    expect(posted).toMatchObject({
      sheetSelector: '二月',
      startRow: 2,
      maxRows: 1,
      startColumn: 1,
      maxColumns: 2,
    });
  });

  it('maps child parse failures to user-facing errors and ignores foreign response ids', async () => {
    const buffer = await buildSampleWorkbook();
    const notFound = new FakeChild('silent');
    notFound.respond = (message) => {
      const { id } = message as { id: number };
      notFound.emit('message', { id: id + 1, ok: false, error: { message: 'stale' } });
      notFound.emit('message', {
        id,
        ok: false,
        error: { code: 'SHEET_NOT_FOUND', message: 'SHEET_NOT_FOUND', available: ['一月', '二月'] },
      });
    };
    const notFoundError = await expectRejection(
      createReadXlsxSheetExecutor(() => asChild(notFound))(
        input(new Uint8Array(buffer), { sheetSelector: 3 }),
      ),
    );
    expect(notFoundError).toMatchObject({
      code: 'SHEET_NOT_FOUND',
      message: '找不到工作表: 3',
      hint: '这个文件里的工作表是:一月 / 二月。请换一个名称或序号。',
    });
    expect(notFound.killCalls).toBe(1);

    const tooLarge = new FakeChild('silent');
    tooLarge.respond = (message) => {
      const { id } = message as { id: number };
      const error: ReadSheetProcessFailure = {
        code: 'FILE_TOO_LARGE',
        message: '工作簿解压后过大',
        hint: '这个工作簿的解压体积超过 128 MB',
      };
      tooLarge.emit('message', { id, ok: false, error });
    };
    const tooLargeError = await expectRejection(
      createReadXlsxSheetExecutor(() => asChild(tooLarge))(input(new Uint8Array(buffer))),
    );
    expect(tooLargeError).toMatchObject({
      code: 'FILE_TOO_LARGE',
      message: '工作簿解压后过大',
      hint: '这个工作簿的解压体积超过 128 MB',
    });

    const generic = new FakeChild('silent');
    generic.respond = (message) => {
      const { id } = message as { id: number };
      generic.emit('message', { id, ok: false, error: { message: 'Corrupt zip' } });
    };
    const genericError = await expectRejection(
      createReadXlsxSheetExecutor(() => asChild(generic))(input(new Uint8Array(buffer))),
    );
    expect(genericError).toMatchObject({ message: 'Corrupt zip', code: undefined });
  });

  it('fails with FILE_TOO_LARGE when the child reports heap exhaustion and recovers on the next read', async () => {
    const buffer = await buildSampleWorkbook();
    const children: FakeChild[] = [];
    const executor = createReadXlsxSheetExecutor(() => {
      const child = new FakeChild(children.length === 0 ? 'silent' : 'respond');
      children.push(child);
      return asChild(child);
    });

    const pending = expectRejection(executor(input(new Uint8Array(buffer))));
    await vi.waitFor(() => expect(children[0].posted).toHaveLength(1));
    children[0].crash(
      134,
      'FATAL ERROR: Reached heap limit Allocation failed - JavaScript heap out of memory\n',
    );
    const error = await pending;
    expect(error).toMatchObject({
      code: 'FILE_TOO_LARGE',
      message: '工作簿解析超出内存上限(128 MB)',
    });
    expect((error as { hint?: string }).hint).toContain('请先拆分工作簿');
    expect(children[0].killCalls).toBe(1);

    const next = await executor(input(new Uint8Array(buffer)));
    expect(next.sheetNames).toEqual(['一月', '二月']);
    expect(children).toHaveLength(2);
    expect(children[1].killCalls).toBe(1);
  });

  it('reports child exit and error events with stderr context', async () => {
    const buffer = await buildSampleWorkbook();
    const crashed = new FakeChild('silent');
    const exitError = expectRejection(
      createReadXlsxSheetExecutor(() => asChild(crashed))(input(new Uint8Array(buffer))),
    );
    await vi.waitFor(() => expect(crashed.posted).toHaveLength(1));
    crashed.crash(1, 'child stderr detail');
    expect(await exitError).toMatchObject({ message: 'child stderr detail' });
    expect(crashed.killCalls).toBe(1);

    const bare = new FakeChild('silent', false);
    const bareError = expectRejection(
      createReadXlsxSheetExecutor(() => asChild(bare))(input(new Uint8Array(buffer))),
    );
    await vi.waitFor(() => expect(bare.posted).toHaveLength(1));
    bare.emit('exit', 2);
    expect(await bareError).toMatchObject({ message: '工作簿解析进程退出(2)' });

    const broken = new FakeChild('silent');
    const brokenError = expectRejection(
      createReadXlsxSheetExecutor(() => asChild(broken))(input(new Uint8Array(buffer))),
    );
    await vi.waitFor(() => expect(broken.posted).toHaveLength(1));
    broken.emit('error', new Error('ipc broken'));
    expect(await brokenError).toMatchObject({ message: 'ipc broken' });
    expect(broken.killCalls).toBe(1);
  });

  it('rejects fork and postMessage failures and still serves the next read', async () => {
    const buffer = await buildSampleWorkbook();
    let calls = 0;
    const executor = createReadXlsxSheetExecutor(() => {
      calls += 1;
      if (calls === 1) throw new Error('fork failed');
      if (calls === 2) {
        const child = new FakeChild();
        child.postMessage = () => {
          throw new Error('channel closed');
        };
        return asChild(child);
      }
      return asChild(new FakeChild());
    });

    expect(await expectRejection(executor(input(new Uint8Array(buffer))))).toMatchObject({
      message: 'fork failed',
    });
    expect(await expectRejection(executor(input(new Uint8Array(buffer))))).toMatchObject({
      message: 'channel closed',
    });
    const next = await executor(input(new Uint8Array(buffer), { sheetSelector: 2 }));
    expect(next.rows).toEqual([
      ['二月', '产品', '单价'],
      ['A001', '键盘', 299.5],
    ]);
    expect(calls).toBe(3);
  });

  it('times out on a stuck child, kills it, and serves the next read', async () => {
    const buffer = await buildSampleWorkbook();
    vi.useFakeTimers();
    const child = new FakeChild('silent');
    const executor = createReadXlsxSheetExecutor(() => asChild(child));
    const pending = expectRejection(executor(input(new Uint8Array(buffer), { timeoutMs: 15_000 })));
    await vi.advanceTimersByTimeAsync(0);
    expect(child.posted).toHaveLength(1);
    expect(child.killCalls).toBe(0);
    await vi.advanceTimersByTimeAsync(15_000);
    const error = await pending;
    expect(error).toMatchObject({
      code: 'READ_TIMEOUT',
      message: '读取工作簿超时(15000ms)',
    });
    expect(child.killCalls).toBe(1);

    vi.useRealTimers();
    const recovered = await createReadXlsxSheetExecutor(() => asChild(new FakeChild()))(
      input(new Uint8Array(buffer), { sheetSelector: 2 }),
    );
    expect(recovered.rows[0]).toEqual(['二月', '产品', '单价']);
  });
});

describe('read_sheet desktop process adapter', () => {
  it('forks the packaged utility entry with restricted env, heap limit, and piped stderr', async () => {
    const buffer = await buildSampleWorkbook();
    const calls: Array<{
      entry: string;
      args: string[] | undefined;
      options: Record<string, unknown> | undefined;
    }> = [];
    const forkSpy = vi
      .spyOn(utilityProcess, 'fork')
      .mockImplementation(((entry: string, args?: string[], options?: Record<string, unknown>) => {
        calls.push({ entry, args, options });
        return asChild(new FakeChild()) as never;
      }) as typeof utilityProcess.fork);
    const previous = process.env.CINDY_READ_SHEET_TEST_TOKEN;
    process.env.CINDY_READ_SHEET_TEST_TOKEN = 'secret';
    try {
      const result = await readXlsxSheet(
        input(new Uint8Array(buffer), { sheetSelector: '二月', maxRows: 1, maxColumns: 2, timeoutMs: 5_000 }),
      );
      expect(result.rows).toEqual([['二月', '产品']]);
    } finally {
      if (previous === undefined) delete process.env.CINDY_READ_SHEET_TEST_TOKEN;
      else process.env.CINDY_READ_SHEET_TEST_TOKEN = previous;
      forkSpy.mockRestore();
    }

    expect(calls).toHaveLength(1);
    expect(path.basename(calls[0].entry)).toBe('readSheetUtilityProcess.js');
    expect(calls[0].args).toEqual([]);
    const options = calls[0].options as {
      env: Record<string, string | undefined>;
      cwd: string;
      execArgv: string[];
      stdio: string[];
      serviceName: string;
    };
    expect(options.cwd).toBe(os.tmpdir());
    expect(options.execArgv).toEqual(['--max-old-space-size=128', '--max-semi-space-size=8']);
    expect(options.stdio).toEqual(['ignore', 'ignore', 'pipe']);
    expect(options.serviceName).toBe('cindy-read-sheet');
    expect(options.env.CINDY_READ_SHEET_TEST_TOKEN).toBeUndefined();
    for (const key of Object.keys(options.env)) {
      expect(['PATH', 'SystemRoot', 'WINDIR', 'TMPDIR', 'TEMP', 'TMP', 'LANG', 'LC_ALL']).toContain(key);
    }
  });
});

describe('read_sheet isolated child process', () => {
  it('times out a real child process and serves the next workbook', async () => {
    const buffer = await buildSampleWorkbook();
    const executor = createReadXlsxSheetExecutor(
      realChildFork(['--max-old-space-size=128', '--max-semi-space-size=8']),
    );
    const timedOut = await expectRejection(
      executor(input(new Uint8Array(buffer), { timeoutMs: 1 })),
    );
    expect(timedOut).toMatchObject({ code: 'READ_TIMEOUT' });

    const result = await executor(input(new Uint8Array(buffer), { timeoutMs: 15_000 }));
    expect(result.rows).toEqual([
      ['一月', '区域', '数量'],
      ['华东', '上海', 12],
    ]);
  }, 60_000);

  it('contains a real 128 MB heap OOM in the child and keeps serving later workbooks', async () => {
    const large = await buildLargeWorkbook(40_000, 20);
    const executor = createReadXlsxSheetExecutor(
      realChildFork(['--max-old-space-size=128', '--max-semi-space-size=8']),
    );
    const error = await expectRejection(
      executor(input(new Uint8Array(large), { timeoutMs: 60_000 })),
    );
    expect(error).toMatchObject({
      code: 'FILE_TOO_LARGE',
      message: '工作簿解析超出内存上限(128 MB)',
    });

    const normal = await buildSampleWorkbook();
    const result = await executor(
      input(new Uint8Array(normal), { sheetSelector: 2, timeoutMs: 15_000 }),
    );
    expect(result.sheetNames).toEqual(['一月', '二月']);
    expect(result.rows).toEqual([
      ['二月', '产品', '单价'],
      ['A001', '键盘', 299.5],
    ]);
  }, 120_000);
});

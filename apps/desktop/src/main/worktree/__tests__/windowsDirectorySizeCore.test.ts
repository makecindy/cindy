import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { measureWindowsDirectory, parseRobocopySummary, robocopyListArgs } from '../windowsDirectorySizeCore';

const summary = (labels: [string, string, string], bytes = 91_283_141_448) => [
  '------------------------------------------------------------------------------',
  '                 Total      Copied   Skipped  Mismatch    FAILED    Extras',
  `    ${labels[0]} :     71155     71150         5         0         0         0`,
  `   ${labels[1]} :    309254    309254         0         0         0         0`,
  `   ${labels[2]} : ${bytes} ${bytes}         0         0         0         0`,
  '   Times :     0:00:03     0:00:00                       0:00:00   0:00:02',
].join('\r\n');

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

describe('Windows directory size', () => {
  it.each([[['Dirs', 'Files', 'Bytes']], [['Verzeich.', 'Dateien', 'Bytes']], [['目录', '文件', '字节']]] as const)(
    'reads the byte total by position in any display language (%s)', labels => {
      expect(parseRobocopySummary(summary([...labels]), 1)).toEqual({ bytes: 91_283_141_448, approximate: false });
    });

  it('marks totals with unreadable folders as partial and rejects fatal or malformed output', () => {
    const output = summary(['Dirs', 'Files', 'Bytes'], 42);
    expect(parseRobocopySummary(output, 9)).toEqual({ bytes: 42, approximate: true });
    expect(parseRobocopySummary(output, 16)).toBeNull();
    expect(parseRobocopySummary(output.split('\r\n').slice(0, 4).join('\r\n'), 1)).toBeNull();
    expect(parseRobocopySummary('', 0)).toBeNull();
  });

  it('only ever lists and never asks for a copy, move or purge', () => {
    const args = robocopyListArgs('V:\\project\\');
    expect(args[0]).toBe('V:\\project');
    expect(args).toContain('/L');
    expect(args).toContain('/XJ');
    expect(args.filter(arg => /^\/(?:MIR|PURGE|MOV|MOVE)$/i.test(arg))).toEqual([]);
    expect(fs.existsSync(args[1])).toBe(false);
  });

  it.runIf(process.platform === 'win32')('measures nested files without following junctions or creating a destination', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-size-'));
    const linked = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-size-linked-'));
    roots.push(root, linked);
    fs.mkdirSync(path.join(root, 'nested 目录'));
    fs.writeFileSync(path.join(root, 'a'), Buffer.alloc(1_000));
    fs.writeFileSync(path.join(root, 'nested 目录', 'b'), Buffer.alloc(2_345));
    fs.writeFileSync(path.join(linked, 'outside'), Buffer.alloc(50_000));
    fs.symlinkSync(linked, path.join(root, 'junction'), 'junction');
    await expect(measureWindowsDirectory(root, { timeoutMs: 60_000 })).resolves.toEqual({ bytes: 3_345, approximate: false });
    await expect(measureWindowsDirectory(root, { timeoutMs: 60_000, signal: AbortSignal.abort() })).resolves.toBeNull();
  }, 90_000);
});
